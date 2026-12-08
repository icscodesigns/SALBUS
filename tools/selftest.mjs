/**
 * Comprobaciones automaticas de la logica pura (parser, red oficial, horario).
 * No necesita navegador ni dispositivo.
 *
 * Uso:  node tools/selftest.mjs           (usa fixtures locales)
 *       node tools/selftest.mjs --live    (ademas consulta la fuente oficial)
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// Los fuentes se leen con saltos de línea normalizados: con core.autocrlf=true
// en Windows llegan con CRLF y las comprobaciones por texto buscan '\n'.
async function readSource(file) {
  return (await fs.readFile(file, 'utf8')).replace(/\r\n/g, '\n')
}

const projectRoot = path.resolve(__dirname, '..')

let passed = 0
let failed = 0

function check(label, condition, detail = '') {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

function section(title) {
  console.log(`\n${title}`)
}

/* ------------------------------------------------------------------ *
 * Fixtures sinteticos                                                  *
 * ------------------------------------------------------------------ */

/**
 * Instante de referencia de los fixtures.
 *
 * La fuente ya no da un contador de minutos sino la HORA de paso, asi que los
 * minutos dependen de cuando se consulte. Se fija aqui y se le pasa al parser
 * como `observedAt` para que las pruebas no dependan del reloj.
 */
const NOW = Date.parse('2026-09-19T12:00:00+02:00')

/** Una fila del JSON oficial, con la forma real medida el 2026-09-19. */
function siriRow(lineCode, minutesFromNow, extra = {}) {
  return {
    lineCode,
    lineName: `Línea ${lineCode}`,
    distance: extra.distance ?? `${1000 + minutesFromNow * 100} m`,
    expectedArrival: new Date(NOW + minutesFromNow * 60_000).toISOString(),
    aimedArrival: '2026-09-19T12:00:00',
    vehicleId: extra.vehicleId ?? `bus-${lineCode}-${minutesFromNow}`,
    bearing: '0',
    speed: '0',
    longitude: '-5.6544',
    latitude: '40.9776',
    directionName: extra.directionName ?? 'Origen (1) > Destino (2)',
    delay: extra.delay ?? 'PT0S',
    ...extra,
  }
}

function buildPayload(rows) {
  return JSON.stringify({ data: rows })
}

async function main() {
  // Se compilan los modulos reales de la app: las pruebas se hacen contra el
  // codigo que se ejecuta, no contra una copia paralela.
  const build = await compileSources([
    'arrival-parser.ts',
    'punctuality.ts',
    'network.ts',
    'schedule.ts',
    'release-parser.ts',
    'routing.ts',
    'streets.ts',
    'bus-position.ts',
    'bus-geo.ts',
    'tracking-feed.ts',
    'tracking-sweep.ts',
    'traffic-cuts.ts',
    'gtfs-feed.ts',
    'map-layers.ts',
    'operator-live-parse.ts',
    'holidays.ts',
  ])

  const { parseStopFeed } = await import(pathToUrl(path.join(build, 'arrival-parser.js')))

  section('1 · Parser de llegadas')

  {
    const body = buildPayload([siriRow('4', 4), siriRow('13', 12), siriRow('92', 28)])
    const feed = parseStopFeed('103', body, NOW)
    check('lee una parada normal', feed.status === 'ok' && feed.arrivals.length === 3)
    check(
      'asigna cada tiempo a su línea',
      feed.arrivals[0].lineId === '4' && feed.arrivals[0].minutesUntil === 4,
      JSON.stringify(feed.arrivals[0]),
    )
    check(
      'la hora de paso sale de la fuente, no de sumar minutos',
      feed.arrivals[0].estimatedClock === '12:04',
      feed.arrivals[0].estimatedClock,
    )
    check(
      'ordena por tiempo restante',
      feed.arrivals.map((item) => item.minutesUntil).join() === '4,12,28',
    )
  }

  {
    // Caso real medido el 2026-12-03 (parada 41, línea 11): la fuente da la hora
    // con milisegundos y faltan 7,505 min. Sin la fracción quedaban 7,49 → 7.
    const expectedArrival = '2026-12-03T08:55:37.808Z'
    const observedAt = Date.parse(expectedArrival) - 7.505 * 60_000
    const feedFor = (value) => parseStopFeed('41', buildPayload([{ ...siriRow('11', 0), expectedArrival: value }]), observedAt)
    const feed = feedFor(expectedArrival)
    check('la fracción de segundo cuenta: a 7,505 min se muestran 8',
      feed.arrivals[0]?.minutesUntil === 8 && feed.arrivals[0]?.estimatedClock === '09:55',
      JSON.stringify(feed.arrivals[0]))
    check('la fracción se lee como milisegundos: «.8» son 800 ms y más de 3 dígitos se ignoran',
      feedFor('2026-12-03T08:55:37.8Z').arrivals[0]?.minutesUntil === 8
        && feedFor('2026-12-03T08:55:37.80899Z').arrivals[0]?.minutesUntil === 8
        && feedFor('2026-12-03T08:55:37,808Z').arrivals[0]?.minutesUntil === 8
        && feedFor('2026-12-03T08:55:37Z').arrivals[0]?.minutesUntil === 7)
  }

  {
    // Un autobus encima de la parada: 0 minutos y a 0 metros.
    const body = buildPayload([
      siriRow('9', 0, { distance: '0 m' }),
      siriRow('1', 1, { distance: '35 m' }),
      siriRow('4', 6),
    ])
    const feed = parseStopFeed('222', body, NOW)
    check(
      'marca los inminentes con estado "arriving"',
      feed.arrivals.filter((item) => item.status === 'arriving').length === 2,
      JSON.stringify(feed.arrivals.map((item) => [item.lineId, item.minutesUntil, item.status])),
    )
    check(
      'no marca "arriving" lo que aún tarda',
      feed.arrivals.find((item) => item.lineId === '4').status === 'scheduled',
    )
  }

  {
    /*
     * Regresion de cabecera. La fuente publica el mismo vehiculo una vez por
     * sentido: en una cabecera aparece como el que llega Y como el que sale.
     * Si las dos filas caen en el mismo minuto son la misma expedicion contada
     * dos veces y en pantalla serian dos renglones identicos; si caen en
     * minutos distintos son dos pasos de verdad y los dos interesan.
     */
    const body = buildPayload([
      siriRow('11', 0, { vehicleId: '158', distance: '0 m', directionName: 'Los Cipreses (268) > Buenos Aires (16)' }),
      siriRow('11', 0, { vehicleId: '158', distance: '0 m', directionName: 'Buenos Aires (16) > Los Cipreses (268)' }),
      siriRow('1', 1, { vehicleId: '151', distance: '0 m', directionName: 'Buenos Aires (16) > Chinchibarra (351)' }),
      siriRow('1', 9, { vehicleId: '151', distance: '20 m', directionName: 'Chinchibarra (351) > Buenos Aires (16)' }),
    ])
    const feed = parseStopFeed('16', body, NOW)
    check(
      'no repite el mismo autobús por venir en los dos sentidos',
      feed.arrivals.filter((item) => item.lineId === '11').length === 1,
      `${feed.arrivals.filter((item) => item.lineId === '11').length} filas de la línea 11`,
    )
    check(
      'conserva los dos pasos reales por una cabecera',
      feed.arrivals.filter((item) => item.lineId === '1').length === 2,
    )
    check(
      'el autobús parado en cabecera no es "llegando" si aún tarda',
      feed.arrivals.find((item) => item.lineId === '1' && item.minutesUntil === 9).status === 'scheduled',
    )
  }

  {
    const feed = parseStopFeed('212', buildPayload([]), NOW)
    check('distingue "sin servicio" de un error', feed.status === 'empty' && feed.arrivals.length === 0)
  }

  {
    const feed = parseStopFeed('1', '<html><body>Error 500</body></html>', NOW)
    check('marca como error una respuesta que no es JSON', feed.status === 'error')
  }

  {
    const feed = parseStopFeed('1', JSON.stringify({ error: "El parámetro 'stop' es obligatorio" }), NOW)
    check(
      'traslada el error que declara la API',
      feed.status === 'error' && feed.message.includes('obligatorio'),
      feed.message ?? 'null',
    )
  }

  {
    // El muro de Cloudflare es un limite de ritmo, no una avería: si se tratara
    // como error la parada quedaria en "Sin conexión" y perderia el último dato.
    const challenge =
      '<!DOCTYPE html><html><head><title>Just a moment...</title></head>'
      + '<body><script>window._cf_chl_opt = {};</script></body></html>'
    const feed = parseStopFeed('103', challenge, NOW)
    check('el muro de verificación se trata como saturación, no como error',
      feed.status === 'throttled', feed.status)
  }

  {
    // Sin hora prevista no se puede situar el paso: la fila se descarta sin
    // romper las demas.
    const body = buildPayload([
      { lineCode: '4', expectedArrival: 'no es una fecha' },
      { lineCode: '', expectedArrival: new Date(NOW).toISOString() },
      siriRow('8', 3),
    ])
    const feed = parseStopFeed('103', body, NOW)
    check('descarta filas ilegibles sin perder el resto',
      feed.status === 'ok' && feed.arrivals.length === 1 && feed.arrivals[0].lineId === '8',
      JSON.stringify(feed.arrivals))
  }

  {
    // `aimedArrival` llega SIN huso y es hora local de Salamanca. Debe leerse
    // como Europe/Madrid pase lo que pase con la zona del proceso: el mismo
    // resultado con TZ=UTC, Europe/Madrid o America/New_York.
    const aimedOnly = (lineCode, aimed) => ({ lineCode, aimedArrival: aimed, vehicleId: `v-${lineCode}` })

    const summer = parseStopFeed('103', buildPayload([aimedOnly('4', '2026-09-19T12:04:00')]), NOW)
    check('aimedArrival sin huso se lee como hora de Madrid (verano)',
      summer.status === 'ok' && summer.arrivals[0].minutesUntil === 4 && summer.arrivals[0].estimatedClock === '12:04',
      JSON.stringify(summer.arrivals))

    const winterNow = Date.parse('2026-01-15T12:00:00+01:00')
    const winter = parseStopFeed('103', buildPayload([aimedOnly('4', '2026-01-15T12:07:00')]), winterNow)
    check('aimedArrival sin huso se lee como hora de Madrid (invierno)',
      winter.status === 'ok' && winter.arrivals[0].minutesUntil === 7 && winter.arrivals[0].estimatedClock === '12:07',
      JSON.stringify(winter.arrivals))

    // Cambio de hora de primavera: a las 02:00 CET se pasa a las 03:00 CEST.
    const springNow = Date.parse('2026-03-29T01:50:00+01:00')
    const spring = parseStopFeed('103', buildPayload([aimedOnly('4', '2026-03-29T03:05:00')]), springNow)
    check('aimedArrival cruza bien el cambio de hora de primavera',
      spring.status === 'ok' && spring.arrivals[0].minutesUntil === 15 && spring.arrivals[0].estimatedClock === '03:05',
      JSON.stringify(spring.arrivals))

    // Cambio de hora de otoño: a las 03:00 CEST se vuelve a las 02:00 CET.
    const autumnNow = Date.parse('2026-10-25T01:50:00+02:00')
    const autumn = parseStopFeed('103', buildPayload([aimedOnly('4', '2026-10-25T02:05:00')]), autumnNow)
    check('aimedArrival cruza bien el cambio de hora de otoño',
      autumn.status === 'ok' && autumn.arrivals[0].estimatedClock === '02:05'
        && autumn.arrivals[0].minutesUntil >= 0 && autumn.arrivals[0].minutesUntil <= 75,
      JSON.stringify(autumn.arrivals))

    // Con huso explicito manda el huso, no la zona de Madrid.
    const explicit = parseStopFeed('103', buildPayload([
      { lineCode: '4', expectedArrival: '2026-09-19T10:04:00Z', vehicleId: 'v' },
    ]), NOW)
    check('una hora con huso explícito se respeta',
      explicit.arrivals[0].minutesUntil === 4, JSON.stringify(explicit.arrivals))

    // La hora que se pinta es la de Madrid aunque el proceso este en otra zona.
    const utcRow = parseStopFeed('103', buildPayload([
      { lineCode: '4', expectedArrival: '2026-01-15T11:07:00Z', vehicleId: 'v' },
    ]), winterNow)
    check('formatClock pinta la hora de Madrid, no la del dispositivo',
      utcRow.arrivals[0].estimatedClock === '12:07', utcRow.arrivals[0]?.estimatedClock)
  }

  {
    // Filas absurdas: a mas de 6 h por delante o a mas de 30 min por detras no
    // son un paso real. Y un codigo de linea que no es un texto corto, tampoco.
    const body = buildPayload([
      siriRow('1', 300),
      siriRow('2', 361),
      siriRow('3', -10),
      siriRow('5', -45),
      siriRow('ABCDEFGHIJKL', 5),
      siriRow('<script>', 5),
      siriRow('N1', 6),
    ])
    const feed = parseStopFeed('103', body, NOW)
    const lines = feed.arrivals.map((item) => item.lineId).sort().join()
    check('descarta horas absurdas y códigos de línea disparatados',
      feed.status === 'ok' && lines === '1,3,N1', lines)
    check('un paso reciente (hace minutos) se conserva como "llegando"',
      feed.arrivals.find((item) => item.lineId === '3')?.status === 'arriving')
  }

  {
    const body = buildPayload([siriRow('2', 400)])
    const feed = parseStopFeed('103', body, NOW)
    check('si todas las filas son absurdas la parada queda sin servicio, no en error',
      feed.status === 'empty', feed.status)
  }

  {
    // Reintento y conservacion del ultimo dato ante un fallo transitorio: se
    // comprueba sobre el codigo fuente, igual que el cupo de la seccion 6 bis.
    const arrivalsSource = await readSource(
      path.join(projectRoot, 'src', 'services', 'arrivals.ts'))

    check('se reintenta UNA vez ante red, timeout o 5xx',
      /const TRANSIENT_HTTP_STATUS = new Set\(\[500, 502, 503, 504\]\)/.test(arrivalsSource)
        && /const TRANSIENT_RETRY_DELAY_MS = 1_?500/.test(arrivalsSource)
        && /if \(attempt\.transient && !signal\?\.aborted\) \{\s*await delay\(TRANSIENT_RETRY_DELAY_MS\)/
          .test(arrivalsSource)
        && (arrivalsSource.match(/attemptStopFeed\(stopId, signal\)/g) ?? []).length === 2)
    check('el reintento gasta una ficha del cupo y respeta la penalización',
      /Date\.now\(\) >= penaltyUntil[\s\S]{0,200}tokens = Math\.max\(0, tokens - 1\)/.test(arrivalsSource))
    check('no se reintenta un 429, un 403, un 400 ni el muro de verificación',
      /status === 429[\s\S]{0,300}transient: false/.test(arrivalsSource)
        && /looksLikeChallenge\(body\)[\s\S]{0,400}transient: false/.test(arrivalsSource)
        && /status === 403[\s\S]{0,300}transient: false/.test(arrivalsSource)
        && /status === 400[\s\S]{0,200}transient: false/.test(arrivalsSource))
    check('el navegador pide con timeout de 12 s combinado con la señal del llamante, sin AbortSignal.any',
      /const HTTP_TIMEOUT_MS = 12_?000/.test(arrivalsSource)
        && arrivalsSource.includes('new AbortController()')
        && arrivalsSource.includes("signal?.addEventListener('abort', onCallerAbort")
        && !/AbortSignal\.any\(/.test(arrivalsSource))
    check('un corte transitorio conserva el último dato bueno de hace menos de 3 minutos',
      /const STALE_ON_ERROR_MAX_AGE_MS = 180_?000/.test(arrivalsSource)
        && /feed\.status === 'error' &&\s*transientErrors\.has\(feed\)/.test(arrivalsSource)
        && arrivalsSource.includes("staleCause: 'network'")
        && arrivalsSource.includes('Sin conexion momentanea con la fuente; se muestra el ultimo dato.'))
    check('un error 400 de la API no conserva la caché',
      /status === 400[\s\S]{0,200}transient: false/.test(arrivalsSource)
        && !/transientErrors\.add\(feed\)/.test(arrivalsSource))

    // La interfaz no puede decir "limitando" cuando fue un corte de red.
    const uiSource = await readSource(path.join(projectRoot, 'src', 'ui.ts'))
    const mainSource = await readSource(path.join(projectRoot, 'src', 'main.ts'))
    check('la interfaz distingue el corte de red de la saturación de la fuente',
      (uiSource.match(/staleCause === 'network'/g) ?? []).length >= 2
        && /staleCause === 'network'\s*\?\s*'Sin conexión momentánea con la fuente/.test(mainSource))
  }

  section('2 · Red oficial')

  const network = JSON.parse(await fs.readFile(path.join(projectRoot, 'public', 'data', 'network.json'), 'utf8'))

  check('se han descargado las 27 líneas', network.lines.length === 27, `${network.lines.length}`)
  check('todas las líneas tienen al menos un sentido', network.lines.every((line) => line.directions.length > 0))

  const bidirectional = network.lines.filter((line) => {
    const ways = new Set(line.directions.map((direction) => direction.way))
    return ways.has('ida') && ways.has('vuelta')
  })
  // 91 y 92 son circulares nocturnas y solo tienen un sentido por definición.
  check(
    'todas las líneas no circulares tienen ida y vuelta',
    bidirectional.length === network.lines.length - 2,
    `${bidirectional.length} de ${network.lines.length}`,
  )

  check(
    'ningún sentido está vacío',
    network.lines.every((line) => line.directions.every((direction) => direction.stops.length >= 2)),
  )

  check(
    'todas las paradas tienen coordenadas válidas',
    Object.values(network.stopsById).every(
      (stop) => Number.isFinite(stop.lat) && Number.isFinite(stop.lon) && Math.abs(stop.lat - 40.96) < 0.3,
    ),
  )

  check(
    'origen y destino declarados en cada sentido',
    network.lines.every((line) =>
      line.directions.every((direction) => direction.origin.length > 0 && direction.destination.length > 0),
    ),
  )

  // La ida y la vuelta deben ser recorridos distintos, no el mismo repetido.
  const mirrored = network.lines.filter((line) => {
    const forward = line.directions.find((direction) => direction.way === 'ida' && !direction.partial)
    const backward = line.directions.find((direction) => direction.way === 'vuelta' && !direction.partial)
    if (!forward || !backward) {
      return true
    }
    return forward.stops[0].stopId !== backward.stops[backward.stops.length - 1].stopId
      ? false
      : true
  })
  check(
    'la vuelta termina donde empieza la ida en la mayoría de líneas',
    mirrored.length >= network.lines.length - 6,
    `${mirrored.length} de ${network.lines.length}`,
  )

  section('3 · Cobertura parada ↔ línea')

  const stopIds = Object.keys(network.stopsById)
  check('la red cubre las 349 paradas del GTFS', stopIds.length === 349, `${stopIds.length}`)
  check(
    'toda parada pertenece al menos a una línea',
    stopIds.every((stopId) => (network.linesByStopId[stopId] ?? []).length > 0),
  )

  const ambiguous = stopIds.filter((stopId) => {
    const lines = network.linesByStopId[stopId] ?? []
    return lines.some((lineId) => {
      const line = network.lines.find((item) => item.lineId === lineId)
      const through = line.directions.filter(
        (direction) => !direction.partial && direction.stops.some((stop) => stop.stopId === stopId),
      )
      return through.length > 1
    })
  })
  console.log(
    `  info paradas donde una línea pasa en ambos sentidos: ${ambiguous.length} (se muestra el nombre de la línea, no un destino inventado)`,
  )

  section('4 · Iconografía')

  const mono = await fs.readFile(path.join(projectRoot, 'public', 'icon-mono.svg'), 'utf8')
  check('el icono de notificación no tiene fondo', !/<rect[^>]*width="24"[^>]*height="24"[^>]*fill="(?!none)/.test(mono))

  const drawable = await readSource(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'res', 'drawable', 'ic_stat_salbus.xml'),
  )
  check('existe el drawable monocromo de Android', drawable.includes('<vector') && drawable.includes('pathData'))

  const css = await readSource(path.join(projectRoot, 'src', 'style.css'))
  const splashDuration = css.match(/animation:\s*splash-out[^;]*?([\d.]+)s\s+forwards/)
  check(
    'la animación de carga se ve completa y se retira a 1,45 s',
    /animation: splash-out 0\.32s ease 1\.45s forwards/.test(css),
    splashDuration?.[0] ?? 'no encontrada',
  )
  // Un `animation:` sin nombre lo minifica Vite a `animation: none`: la linea
  // de la carga salia entera en la APK. Cada una lleva su nombre en el shorthand.
  check(
    'la línea de la carga se descubre a la vez que los puntos (animación con nombre)',
    /animation: splash-reveal 0\.82s/.test(css) && /animation: splash-reveal-counter 0\.82s/.test(css),
  )

  section('5 · Puntualidad')

  const { observe, matchSlot, ARM_MINUTES } = await import(pathToUrl(path.join(build, 'punctuality.js')))

  // Un recorrido tipico: el autobus se acerca, entra y aparece el siguiente.
  const minute = 60_000
  const t0 = new Date('2026-08-18T07:30:00').getTime()

  function feedSequence(values, options = {}) {
    const step = options.stepMs ?? 30_000
    let runtime
    const passes = []

    values.forEach((minutes, index) => {
      const at = t0 + index * step
      const detection = observe(runtime, { minutes, at })
      runtime = detection.runtime
      if (detection.passAt !== null) {
        passes.push({ at: detection.passAt, reason: detection.reason })
      }
    })

    return { runtime, passes }
  }

  check(
    'se detecta el paso cuando el contador salta a la siguiente expedicion',
    feedSequence([6, 5, 3, 2, 1, 8, 7]).passes.length === 1,
  )

  check(
    'se detecta el paso en una linea frecuente (el siguiente bus ya viene a 4 min)',
    feedSequence([5, 3, 1, 4, 4, 3]).passes.length === 1,
    'la regla anterior exigia un salto hasta 6 min y no registraba nada',
  )

  check(
    'se detecta el paso cuando la linea desaparece del panel',
    feedSequence([4, 2, 1, null, null]).passes.length === 1,
  )

  check(
    'no se inventa un paso si el autobus nunca llego a acercarse',
    feedSequence([12, 10, 9, null, null]).passes.length === 0,
  )

  check(
    'el ruido de un minuto arriba o abajo no cuenta como paso',
    feedSequence([3, 2, 3, 2, 3, 2]).passes.length === 0,
  )

  check(
    'un mismo autobus no se cuenta dos veces',
    feedSequence([2, 1, null, null, null, null]).passes.length === 1,
  )

  check(
    `se arma con ${ARM_MINUTES} minutos o menos`,
    feedSequence([ARM_MINUTES]).runtime.armed === true && feedSequence([ARM_MINUTES + 1]).runtime.armed === false,
  )

  // La hora del paso sale del contador, no del instante en que se nota: si la
  // última consulta vio "1 min" y la siguiente llega dos minutos después, el
  // autobús pasó al principio de ese hueco, no al final.
  const estimated = feedSequence([5, 1, null], { stepMs: 2 * minute }).passes[0]
  check(
    'la hora del paso se estima con el contador, no con el momento de detectarlo',
    estimated.at === t0 + 3 * minute,
    `estimado ${new Date(estimated.at).toISOString()} · detectado ${new Date(t0 + 4 * minute).toISOString()}`,
  )

  check('un paso se asocia a la salida programada mas cercana', matchSlot(7 * 60 + 34, ['07:30', '07:45']).slot === '07:30')
  check('el desvio sale con signo', matchSlot(7 * 60 + 34, ['07:30']).delta === 4)
  check('un paso adelantado da desvio negativo', matchSlot(7 * 60 + 28, ['07:30']).delta === -2)
  check('sin ninguna salida cerca no se inventa emparejamiento', matchSlot(7 * 60 + 34, ['09:00']).slot === null)
  check('sin salidas programadas devuelve null', matchSlot(450, []).slot === null)

  section('6 · Horario programado por sentido')

  const { buildNetwork } = await import(pathToUrl(path.join(build, 'network.js')))
  const { loadSchedule, currentDayType, estimateArrivalsFromSchedule } = await import(
    pathToUrl(path.join(build, 'schedule.js')),
  )

  const server = await serveDirectory(path.join(projectRoot, 'public'))
  try {
    const net = buildNetwork(
      JSON.parse(await fs.readFile(path.join(projectRoot, 'public', 'data', 'network.json'), 'utf8')),
    )
    const schedule = await loadSchedule(net, `${server.origin}/data/gtfs.zip`)

    check('el horario declara su rango de validez', Boolean(schedule.validFrom && schedule.validTo),
      `${schedule.validFrom} → ${schedule.validTo}`)
    check('se detecta que el GTFS incluido esta caducado', schedule.stale === true, `caduca ${schedule.validTo}`)

    // Parada con los dos sentidos de una misma linea: es donde el horario sin
    // filtrar mezclaba idas y vueltas y el desvio salia siempre "en hora".
    let sample = null
    for (const line of net.lines) {
      for (const stop of line.directions[0]?.stops ?? []) {
        const through = net.getDirectionsThroughStop(stop.stopId, line.lineId).filter((item) => !item.partial)
        if (through.length < 2) continue
        const all = schedule.getScheduledTimes(stop.stopId, line.lineId, 'weekday')
        const one = schedule.getScheduledTimes(stop.stopId, line.lineId, 'weekday', through[0].key)
        if (all.length > 0 && one.length > 0 && one.length < all.length) {
          sample = { stopId: stop.stopId, lineId: line.lineId, all, one, key: through[0].key }
          break
        }
      }
      if (sample) break
    }

    check('el horario se puede acotar a un solo sentido', sample !== null,
      sample ? `parada ${sample.stopId} L${sample.lineId}: ${sample.all.length} → ${sample.one.length} salidas` : 'sin caso')

    if (sample) {
      check(
        'el sentido filtrado es un subconjunto del total',
        sample.one.every((clock) => sample.all.includes(clock)),
      )
    }

    const times = schedule.getScheduledTimes('222', '4', 'weekday')
    check('hay horario programado de la linea 4 en la parada 222', times.length > 0, `${times.length} salidas`)
    check('las horas vienen en formato HH:MM ordenadas', times.every((clock) => /^\d{2}:\d{2}$/.test(clock))
      && times.join() === [...times].sort().join())
    check('el tipo de dia actual es uno de los tres', ['weekday', 'saturday', 'sunday'].includes(currentDayType()))

    // Estimacion por horario cuando no hay tiempos reales. Un martes a las 10:00
    // la linea 4 pasa por la 222 varias veces en hora y media.
    const tuesday = new Date(2026, 8, 22, 10, 0)
    const estimates = estimateArrivalsFromSchedule(schedule, '222', ['4'], tuesday)
    check('el horario da pasos estimados de la linea 4 en la 222', estimates.length > 0, `${estimates.length} pasos`)
    check('como mucho tres pasos por linea', estimates.length <= 3)
    check(
      'los pasos estimados estan dentro de la hora y media y ordenados',
      estimates.every((item, index) => item.minutesUntil >= 0 && item.minutesUntil <= 90
        && (index === 0 || estimates[index - 1].minutesUntil <= item.minutesUntil)),
    )
    check(
      'la hora estimada cuadra con los minutos que faltan',
      estimates.every((item) => {
        const [h, m] = item.estimatedClock.split(':').map(Number)
        return h * 60 + m === 600 + item.minutesUntil
      }),
    )
    check(
      'cada paso estimado existe en el horario programado',
      estimates.every((item) => times.includes(item.estimatedClock)),
    )
    check(
      'una linea que no pasa por la parada no da estimaciones',
      estimateArrivalsFromSchedule(schedule, '222', ['no-existe'], tuesday).length === 0,
    )

    // Cerca de medianoche se cuentan los pasos del dia siguiente.
    const lastWeekday = times[times.length - 1]
    const [lastH, lastM] = lastWeekday.split(':').map(Number)
    const beforeLast = new Date(2026, 8, 22, lastH, lastM - 10)
    const lateEstimates = estimateArrivalsFromSchedule(schedule, '222', ['4'], beforeLast)
    check('el ultimo paso del dia sale diez minutos antes', lateEstimates.some((item) => item.minutesUntil === 10),
      `ultimo ${lastWeekday}: ${lateEstimates.map((item) => item.estimatedClock).join(', ')}`)

    section('6 ter · Horario oficial descargado (GTFS vigente)')

    const feedApi = await import(pathToUrl(path.join(build, 'gtfs-feed.js')))
    const scheduleApi = await import(pathToUrl(path.join(build, 'schedule.js')))
    const { default: JSZip } = await import('jszip')

    check('el incluido cubre del 16 al 31 de marzo', schedule.validFrom === '2026-03-16' && schedule.validTo === '2026-03-31',
      `${schedule.validFrom} → ${schedule.validTo}`)
    check('el incluido trae pasos por parada', schedule.passCount > 100_000, String(schedule.passCount))

    // Rango de fechas: calendar.txt y calendar_dates.txt juntos.
    const range = scheduleApi.serviceDateRange(
      [
        { service_id: 'L', monday: '1', tuesday: '1', wednesday: '1', thursday: '1', friday: '1', saturday: '0', sunday: '0', start_date: '20261115', end_date: '20261130' },
        { service_id: 'X', monday: '0', tuesday: '0', wednesday: '0', thursday: '0', friday: '0', saturday: '0', sunday: '0', start_date: '20260101', end_date: '20271231' },
      ],
      [
        { service_id: 'F', date: '20261208', exception_type: '1' },
        { service_id: 'L', date: '20261101', exception_type: '2' },
      ],
    )
    check('rango: une calendar y calendar_dates, ignora quitas y servicios sin días',
      range?.from === '20261115' && range?.to === '20261208', JSON.stringify(range))
    check('rango: sin calendario no hay rango', scheduleApi.serviceDateRange([], []) === null)
    check('rango: solo calendar_dates (como el incluido)',
      JSON.stringify(scheduleApi.serviceDateRange([], [
        { service_id: 'a', date: '20260316', exception_type: '1' },
        { service_id: 'b', date: '20260331', exception_type: '1' },
      ])) === JSON.stringify({ from: '20260316', to: '20260331' }))

    const dayTypes = scheduleApi.serviceDayTypes(
      [{ service_id: 'T', monday: '1', tuesday: '1', wednesday: '1', thursday: '1', friday: '1', saturday: '1', sunday: '0', start_date: '20261115', end_date: '20261130' }],
      [{ service_id: 'D', date: '20261122', exception_type: '1' }],
    )
    check('tipos de día: un servicio de lunes a sábado vale para laborable y sábado',
      dayTypes.get('T')?.has('weekday') && dayTypes.get('T')?.has('saturday') && !dayTypes.get('T')?.has('sunday'))
    check('tipos de día: el 22-11-2026 es domingo', dayTypes.get('D')?.has('sunday') === true)

    // Un feed con calendar.txt (como puede venir el descargado) separa los tipos de día.
    {
      const zip = new JSZip()
      zip.file('routes.txt', 'route_id,route_short_name,route_long_name\nR1,4,A > B\n')
      zip.file('trips.txt', 'route_id,service_id,trip_id\nR1,LAB,t1\nR1,DOM,t2\n')
      zip.file('stop_times.txt', 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nt1,07:00:00,07:00:00,222,0\nt2,09:30:00,09:30:00,222,0\n')
      zip.file('calendar.txt', 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nLAB,1,1,1,1,1,0,0,20261115,20261130\nDOM,0,0,0,0,0,0,1,20261115,20261130\n')
      const tiny = await scheduleApi.loadSchedule(null, await zip.generateAsync({ type: 'uint8array' }))
      check('calendar.txt: horario laborable y de domingo por separado',
        tiny.getScheduledTimes('222', '4', 'weekday').join() === '07:00'
          && tiny.getScheduledTimes('222', '4', 'sunday').join() === '09:30'
          && tiny.getScheduledTimes('222', '4', 'saturday').length === 0)
      check('calendar.txt: fechas de validez', tiny.validFrom === '2026-11-15' && tiny.validTo === '2026-11-30')
    }

    // El horario se puede cargar desde los bytes del zip, no solo desde la URL.
    const bundledBytes = await fs.readFile(path.join(projectRoot, 'public', 'data', 'gtfs.zip'))
    const fromBytes = await scheduleApi.loadSchedule(net, new Uint8Array(bundledBytes))
    check('cargar desde bytes da el mismo horario que desde la URL',
      fromBytes.passCount === schedule.passCount
        && fromBytes.getScheduledTimes('222', '4', 'weekday').join() === times.join())

    // Validación contra la red.
    const bundledZip = await JSZip.loadAsync(bundledBytes)
    const validBundled = await feedApi.inspectFeedZip(bundledZip, net)
    check('validación: el incluido encaja con la red', validBundled.ok,
      `${validBundled.reason} paradas ${validBundled.stopMatch} líneas ${validBundled.lineMatch}`)
    check('validación: su rango sale de calendar_dates',
      validBundled.range?.validFrom === '2026-03-16' && validBundled.range?.validTo === '2026-03-31')

    const fullFiles = ['routes.txt', 'trips.txt', 'stop_times.txt', 'stops.txt', 'calendar.txt']
    const okRange = { validFrom: '2026-11-15', validTo: '2026-11-30' }
    check('validación: faltan ficheros',
      !feedApi.validateFeed({ files: ['routes.txt', 'stops.txt'], stopIds: [], lineIds: [], range: okRange }, ['1'], ['1']).ok)
    check('validación: sin calendario no vale',
      !feedApi.validateFeed({ files: ['routes.txt', 'trips.txt', 'stop_times.txt', 'stops.txt'], stopIds: ['1'], lineIds: ['1'], range: okRange }, ['1'], ['1']).ok)
    check('validación: sin fechas no vale',
      !feedApi.validateFeed({ files: fullFiles, stopIds: ['1'], lineIds: ['1'], range: null }, ['1'], ['1']).ok)
    check('validación: un feed de otra red se rechaza',
      !feedApi.validateFeed({ files: fullFiles, stopIds: ['900', '901', '1'], lineIds: ['A', 'B'], range: okRange },
        ['1', '2', '3', '4'], ['1', '2']).ok)
    check('validación: con el 75 % de paradas y líneas vale',
      feedApi.validateFeed({ files: fullFiles.map((name) => `gtfs/${name}`), stopIds: ['1', '2', '3', '99'], lineIds: ['1', '2', '3'], range: okRange },
        ['1', '2', '3', '4'], ['1', '2', '3', '4']).ok)

    // Cuándo descargar.
    const at = (iso) => new Date(`${iso}T10:00:00`)
    const day = 86_400_000
    const now = at('2026-11-17')
    const meta = (validFrom, validTo, ageMs) => ({ validFrom, validTo, downloadedAt: now.getTime() - ageMs })
    check('descarga: sin feed guardado toca', feedApi.downloadDue(null, null, now).reason === 'no-feed')
    check('descarga: si no cubre hoy toca', feedApi.downloadDue(meta('2026-11-01', '2026-11-14', day), null, now).reason === 'not-today')
    check('descarga: con menos de 5 días por delante toca',
      feedApi.downloadDue(meta('2026-11-15', '2026-11-20', 3_600_000), null, now).reason === 'few-days-left')
    check('descarga: más de 3 días desde la última toca',
      feedApi.downloadDue(meta('2026-11-15', '2026-11-30', 3 * day + 1), null, now).reason === 'old')
    check('descarga: reciente y con margen no toca',
      feedApi.downloadDue(meta('2026-11-15', '2026-11-30', 2 * day), null, now).due === false)
    check('descarga: tras un fallo se espera aunque no haya feed',
      feedApi.downloadDue(null, now.getTime() - 60 * 60_000, now).reason === 'waiting-retry')
    check('descarga: pasada la espera tras el fallo vuelve a tocar',
      feedApi.downloadDue(null, now.getTime() - feedApi.RETRY_AFTER_FAILURE_MS - 1, now).due === true)
    check('descarga: una fecha de descarga en el futuro cuenta como antigua',
      feedApi.downloadDue(meta('2026-11-15', '2026-11-30', -2 * day), null, now).reason === 'old')

    // Cuál usar.
    const bundledRange = { validFrom: '2026-03-16', validTo: '2026-03-31' }
    const nov = { validFrom: '2026-11-15', validTo: '2026-11-30' }
    const oct = { validFrom: '2026-10-01', validTo: '2026-10-15' }
    check('elección: el descargado si cubre hoy', feedApi.pickFeed(nov, bundledRange, '2026-11-17').use === 'downloaded')
    check('elección: el incluido si es el único que cubre hoy',
      feedApi.pickFeed(oct, bundledRange, '2026-03-20').use === 'bundled'
        && feedApi.pickFeed(oct, bundledRange, '2026-03-20').stale === false)
    check('elección: ninguno cubre hoy → el más reciente, caducado',
      feedApi.pickFeed(oct, bundledRange, '2026-11-17').use === 'downloaded'
        && feedApi.pickFeed(oct, bundledRange, '2026-11-17').stale === true)
    check('elección: sin descargado, el incluido caducado',
      JSON.stringify(feedApi.pickFeed(null, bundledRange, '2026-11-17')) === JSON.stringify({ use: 'bundled', stale: true }))
    check('elección: sin ninguno, nada', feedApi.pickFeed(null, null, '2026-11-17').use === null)

    // Cuándo adoptar uno nuevo.
    check('adopción: cubre hoy', feedApi.isMoreUseful(nov, oct, '2026-11-17'))
    check('adopción: no cubre hoy pero termina más tarde', feedApi.isMoreUseful(oct, bundledRange, '2026-11-17'))
    check('adopción: no cubre hoy y es más viejo → se descarta', !feedApi.isMoreUseful(oct, nov, '2026-12-05'))

    // Textos.
    const today = new Date(2026, 10, 17, 12, 0)
    check('texto: rango en el mismo mes', feedApi.formatFeedRange(nov, today) === 'del 15 al 30 de noviembre',
      feedApi.formatFeedRange(nov, today))
    check('texto: rango entre meses',
      feedApi.formatFeedRange({ validFrom: '2026-11-28', validTo: '2026-12-12' }, today) === 'del 28 de noviembre al 12 de diciembre')
    check('texto: origen descargado',
      feedApi.describeScheduleOrigin({ kind: 'downloaded', ...nov, downloadedAt: today.getTime() - 2 * 3_600_000, lastModified: null }, today)
        === 'Horario publicado por el operador del 15 al 30 de noviembre · actualizado hace 2 h')
    check('texto: el incluido caducado avisa',
      /^Caducó el 31 de marzo/.test(feedApi.scheduleOriginWarning({ kind: 'bundled', ...bundledRange, downloadedAt: null, lastModified: null }, today) ?? ''))
    check('texto: en vigor no avisa',
      feedApi.scheduleOriginWarning({ kind: 'downloaded', ...nov, downloadedAt: null, lastModified: null }, today) === null)
    check('la URL del feed es una constante https', /^https:\/\//.test(feedApi.GTFS_FEED_URL))

    // Fallos: un corte de red se reintenta a los 30 min; un feed rechazado, a las 6 h.
    {
      const failAt = (ageMs, kind) => ({ at: now.getTime() - ageMs, kind })
      const min = 60_000
      check('fallo transitorio: espera 30 min y 6 h son constantes distintas',
        feedApi.RETRY_AFTER_TRANSIENT_MS === 30 * min && feedApi.RETRY_AFTER_FAILURE_MS === 6 * 60 * min)
      check('fallo transitorio de hace 10 min: se espera',
        feedApi.downloadDue(null, failAt(10 * min, 'transient'), now).reason === 'waiting-retry')
      check('fallo transitorio de hace 31 min: ya toca',
        feedApi.downloadDue(null, failAt(31 * min, 'transient'), now).due === true)
      check('feed rechazado de hace 31 min: se sigue esperando',
        feedApi.downloadDue(null, failAt(31 * min, 'rejected'), now).reason === 'waiting-retry')
      check('feed rechazado de hace 5 h 59 min: se sigue esperando',
        feedApi.downloadDue(null, failAt(359 * min, 'rejected'), now).due === false)
      check('feed rechazado de hace más de 6 h: ya toca',
        feedApi.downloadDue(null, failAt(361 * min, 'rejected'), now).due === true)
      check('compatibilidad: el número de versiones anteriores cuenta como rechazo (6 h)',
        feedApi.downloadDue(null, now.getTime() - 60 * min, now).reason === 'waiting-retry'
          && feedApi.downloadDue(null, now.getTime() - 7 * 60 * min, now).due === true)
      check('un fallo con la hora en el futuro no bloquea',
        feedApi.downloadDue(null, { at: now.getTime() + 3_600_000, kind: 'rejected' }, now).due === true)
      check('lo guardado: el número viejo se lee como rechazo',
        JSON.stringify(feedApi.parseStoredFailure('1731837600000')) === JSON.stringify({ at: 1731837600000, kind: 'rejected' }))
      check('lo guardado: el JSON nuevo conserva el tipo',
        JSON.stringify(feedApi.parseStoredFailure('{"at":1731837600000,"kind":"transient"}'))
          === JSON.stringify({ at: 1731837600000, kind: 'transient' }))
      check('lo guardado: basura, tipo desconocido o vacío se ignoran',
        feedApi.parseStoredFailure(null) === null
          && feedApi.parseStoredFailure('') === null
          && feedApi.parseStoredFailure('0') === null
          && feedApi.parseStoredFailure('{esto no es json') === null
          && feedApi.parseStoredFailure('{"at":5,"kind":"raro"}') === null
          && feedApi.parseStoredFailure('{"at":"ayer","kind":"transient"}') === null)
      check('reintento inmediato a los pocos segundos y tiempo máximo del fetch',
        feedApi.IMMEDIATE_RETRY_DELAY_MS >= 2_000 && feedApi.IMMEDIATE_RETRY_DELAY_MS <= 5_000
          && feedApi.FETCH_TIMEOUT_MS === 60_000)

      // Firma de zip: HTML con un 200 no llega a JSZip.
      const enc = (text) => new TextEncoder().encode(text)
      check('firma zip: un zip de verdad la tiene',
        feedApi.hasZipSignature(new Uint8Array(await new JSZip().file('a.txt', 'hola').generateAsync({ type: 'uint8array' }))))
      check('firma zip: HTML, vacío o corto no valen',
        !feedApi.hasZipSignature(enc('<!doctype html><html>'))
          && !feedApi.hasZipSignature(new Uint8Array(0))
          && !feedApi.hasZipSignature(new Uint8Array([0x50, 0x4b, 0x03])))

      const feedSource = await readSource(path.join(projectRoot, 'src', 'services', 'gtfs-feed.ts'))
      check('gtfs-feed: la descarga comprueba la firma antes de JSZip y reintenta una vez',
        /hasZipSignature\(bytes\)/.test(feedSource) && /IMMEDIATE_RETRY_DELAY_MS/.test(feedSource)
          && /AbortController/.test(feedSource))
    }
  } finally {
    await server.close()
  }

  if (process.argv.includes('--live')) {
    section('7 · Fuente oficial en vivo')

    const userAgent =
      'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'

    const endpoint = 'https://salamancadetransportes.com/api/siri/arrivals?stop=103'

    const withUa = await fetch(endpoint, { headers: { 'User-Agent': userAgent } })
    check('la fuente responde 200 con User-Agent de navegador', withUa.status === 200, `HTTP ${withUa.status}`)

    const feed = parseStopFeed('103', await withUa.text())
    check('la respuesta real se parsea', feed.status === 'ok' || feed.status === 'empty', feed.status)
    console.log(`  info parada 103 → ${feed.arrivals.map((item) => `L${item.lineId}:${item.minutesUntil}`).join(' ')}`)

    // Las líneas que devuelve la API tienen que ser líneas que la app conozca:
    // si la fuente renumerara, los tiempos no se podrían atribuir a nada.
    const knownLines = new Set(network.lines.map((line) => line.lineId))
    check(
      'las líneas que devuelve la fuente existen en la red descargada',
      feed.arrivals.every((item) => knownLines.has(item.lineId)),
      feed.arrivals.map((item) => item.lineId).join(','),
    )

    await new Promise((resolve) => setTimeout(resolve, 2500))

    const withoutUa = await fetch(endpoint, { headers: { 'User-Agent': '' } })
    check('sin User-Agent de navegador la fuente rechaza', withoutUa.status === 403, `HTTP ${withoutUa.status}`)
  }

  section('6 bis · Cupo de consultas a la fuente')

  {
    const arrivalsSource = await readSource(
      path.join(projectRoot, 'src', 'services', 'arrivals.ts'))

    const constant = (name) => {
      const match = new RegExp('const ' + name + ' = ([0-9_]+)').exec(arrivalsSource)
      return match ? Number(match[1].replace(/_/g, '')) : null
    }

    // La fuente limita con un cubo de fichas, no con un cronometro: medido el
    // 2026-08-17 daba 6-8 de rafaga y ~1 ficha cada 1,2 s. Lo que se use aqui
    // tiene que quedarse POR DEBAJO, porque pasarse cuesta un bloqueo de 6-10 s
    // y quedarse corto solo cuesta esperar un poco mas.
    check('la ráfaga se queda por debajo de la medida',
      constant('BURST_CAPACITY') > 0 && constant('BURST_CAPACITY') <= 6,
      String(constant('BURST_CAPACITY')))
    check('la reposición es más lenta que la medida',
      constant('REFILL_MS') >= 1_200, String(constant('REFILL_MS')))
    check('el ritmo sostenido no baja del medido como seguro',
      constant('REFILL_MS') <= 2_000)

    // Lo que garantiza que la parada MIRADA no haga cola: el trafico de fondo
    // no puede vaciar el cubo ni ocupar todos los huecos en vuelo.
    check('queda una consulta reservada para lo que se está mirando',
      constant('RESERVED_FOR_FOCUS') >= 1
        && /const floor = priority === 0 \? 0 : RESERVED_FOR_FOCUS/.test(arrivalsSource))
    check('y también un hueco en vuelo reservado',
      constant('MAX_IN_FLIGHT_BACKGROUND') >= 1
        && arrivalsSource.includes('const MAX_IN_FLIGHT = MAX_IN_FLIGHT_BACKGROUND + 1')
        && /const slots = next\.priority === 0 \? MAX_IN_FLIGHT : MAX_IN_FLIGHT_BACKGROUND/
          .test(arrivalsSource))

    // Nunca se vuelve al ataque despues de un 429: el cubo se vacia y la
    // reposicion se frena al mismo ritmo degradado que el espaciado.
    check('un bloqueo vacía el cupo en vez de encadenar otro',
      /function registerThrottle\(\)[\s\S]{0,400}tokens = 0/.test(arrivalsSource))
    check('tras un bloqueo el cupo se repone más despacio',
      /const rate = spacingMs > spacingFloor\(\) \? spacingMs : REFILL_MS/
        .test(arrivalsSource))

    // El aviso de "~N s" tiene que contar la rafaga, o promete el doble de
    // espera de la que hay.
    check('la espera anunciada cuenta la ráfaga',
      /export function estimateBatchDurationMs[\s\S]{0,400}Math\.floor\(tokens\)/
        .test(arrivalsSource))
  }

  section('7 · Canal de actualización')

  const {
    parseTag, readRelease, isNewer, isReleaseMature, shouldOffer, RELEASE_GRACE_MS,
    pendingSince, isUpdateMandatory, MANDATORY_AFTER_MS,
  } = await import(
    pathToUrl(path.join(build, 'release-parser.js'))
  )
  const { resolveVersion, VERSION_CODE_BASE, versionFromSubject, commitVersionName, bumpVersion } = await import(
    pathToUrl(path.join(projectRoot, 'tools', 'version.mjs'))
  )

  const version = resolveVersion()

  // La formula del versionCode vive por duplicado (tools/version.mjs y
  // android/app/build.gradle) porque Gradle no puede importar JavaScript. Si
  // las dos se separan, la app compara su versionCode contra otro numero y el
  // canal falla EN SILENCIO: o se ofrece una actualizacion ya instalada, o no
  // se ofrece ninguna nunca.
  const gradle = await readSource(
    path.join(projectRoot, 'android', 'app', 'build.gradle'),
  )

  check('Gradle declara la misma base de versionCode que tools/version.mjs',
    gradle.includes('ext.VERSION_CODE_BASE = ' + VERSION_CODE_BASE),
    String(VERSION_CODE_BASE))
  check('Gradle cuenta los commits para el versionCode',
    gradle.includes("'rev-list', '--count', 'HEAD'"))
  // El nombre de la version es el del commit que la marca ("v5.1"). Escribirlo
  // ademas en package.json era escribir lo mismo dos veces, y las dos copias
  // acabaron diciendo cosas distintas.
  check('Gradle toma el versionName del commit, con package.json de reserva',
    gradle.includes('gitVersionName(providers) ?: readPackageVersion(rootProject.projectDir)')
      && gradle.includes("'log', '-200', '--pretty=%s'"))

  check('un commit con nombre de version da el nombre',
    versionFromSubject('v5.1') === '5.1'
      && versionFromSubject('v5') === '5'
      && versionFromSubject(' 4.9 ') === '4.9')
  check('un commit normal no renombra la version',
    versionFromSubject('arreglar el mapa') === null
      && versionFromSubject('v5.1 y algo mas') === null
      && versionFromSubject('') === null)
  check('version X.Y.Z: cada commit suma 1 a Z',
    bumpVersion('7.9', 0) === '7.9.0' && bumpVersion('7.9', 3) === '7.9.3' && bumpVersion('7.9.4', 1) === '7.9.5')
  check('version X.Y.Z: Z pasa de 10 a 0 y suma 1 a Y',
    bumpVersion('7.9.10', 1) === '7.10.0' && bumpVersion('7.9.9', 2) === '7.10.0')
  check('version X.Y.Z: con Y y Z en 10, la siguiente suma 1 a X',
    bumpVersion('7.10.10', 1) === '8.0.0' && bumpVersion('7.10.9', 1) === '7.10.10')
  check('Gradle avanza la version con la misma cuenta (base 11)',
    gradle.includes('def radix = 11') && gradle.includes('bumpVersion(matcher.group(1), index)'))
  check('el nombre sale de la historia real del repositorio',
    commitVersionName() === version.versionName, String(commitVersionName()))

  // Las versiones anteriores a este sistema llegaron a mano hasta la 430: por
  // debajo de ese numero el movil no reconoceria la release como actualizacion.
  check('el versionCode calculado supera al ultimo publicado a mano',
    version.versionCode > 430, String(version.versionCode))

  check('la etiqueta combina version y compilacion',
    version.tag === `v${version.versionName}-b${version.versionCode}`, version.tag)
  check('la etiqueta se lee de vuelta sin perder nada',
    parseTag(version.tag)?.versionCode === version.versionCode
      && parseTag(version.tag)?.versionName === version.versionName)
  check('una etiqueta sin compilacion se descarta', parseTag('v4.3.0') === null)
  check('una etiqueta vacia se descarta', parseTag('') === null)

  const release = {
    tag_name: 'v4.4.0-b1010',
    published_at: '2026-08-20T10:00:00Z',
    assets: [
      { name: 'notas.txt', browser_download_url: 'https://x/notas.txt' },
      { name: 'SALBUS-v4.4.0-b1010.apk', browser_download_url: 'https://x/app.apk' },
    ],
  }

  check('se elige el asset .apk y no otro adjunto',
    readRelease(release)?.apkUrl === 'https://x/app.apk')
  check('la release publicada aporta su versionCode',
    readRelease(release)?.versionCode === 1010)
  check('un borrador no se ofrece', readRelease({ ...release, draft: true }) === null)
  check('una release sin APK no se ofrece',
    readRelease({ ...release, assets: [{ name: 'n.txt', browser_download_url: 'https://x/n' }] }) === null)

  const parsed = readRelease(release)
  check('solo se ofrece un versionCode estrictamente mayor', isNewer(parsed, 1009) === true)
  check('un versionCode igual no se ofrece', isNewer(parsed, 1010) === false)
  check('un versionCode menor no se ofrece', isNewer(parsed, 1011) === false)

  // Lo que hace que CUALQUIER version instalada salte directamente a la ultima:
  // no hay cadena de actualizaciones que seguir. Se consulta SIEMPRE la ultima
  // release publicada y se compara con el versionCode que dice el sistema, sea
  // el que sea. Una version de hace veinte publicaciones se actualiza en un
  // paso, igual que la de ayer.
  check('desde cualquier version se salta directamente a la ultima',
    isNewer(parsed, 1) === true && isNewer(parsed, 431) === true)

  // Seis horas de espera desde la publicacion: antes de eso la release se
  // trata como si no existiera (no se ofrece ni se descarga).
  const publishedMs = Date.parse(release.published_at)
  const HOUR = 60 * 60 * 1000
  check('la espera es de seis horas', RELEASE_GRACE_MS === 6 * HOUR)
  check('recien publicada no se ofrece',
    isReleaseMature(parsed, publishedMs + 5 * 60_000) === false
      && shouldOffer(parsed, 1009, publishedMs + 5 * 60_000) === false)
  check('a las 5 h 59 min todavia no se ofrece',
    shouldOffer(parsed, 1009, publishedMs + 6 * HOUR - 60_000) === false)
  check('a las seis horas justas ya se ofrece',
    shouldOffer(parsed, 1009, publishedMs + 6 * HOUR) === true)
  check('pasadas las seis horas se ofrece',
    shouldOffer(parsed, 1009, publishedMs + 30 * HOUR) === true)
  check('madura pero no mas nueva sigue sin ofrecerse',
    shouldOffer(parsed, 1010, publishedMs + 30 * HOUR) === false)
  check('una fecha en el futuro (reloj atrasado) cuenta como recien publicada',
    isReleaseMature(parsed, publishedMs - HOUR) === false)
  check('sin fecha de publicacion no se retiene para siempre',
    isReleaseMature({ publishedAt: null }, 0) === true
      && isReleaseMature({ publishedAt: 'no-es-fecha' }, 0) === true)

  // Actualizacion obligatoria a los diez dias de la primera version pendiente.
  {
    const DAY = 24 * HOUR
    const list = [
      { tag_name: 'v7.2-b1050', published_at: '2026-11-20T10:00:00Z' },
      { tag_name: 'v7.1-b1047', published_at: '2026-11-10T10:00:00Z' },
      { tag_name: 'v7.1-b1048', published_at: '2026-11-01T10:00:00Z', draft: true },
      { tag_name: 'v7.0-b1046', published_at: '2026-11-01T10:00:00Z' },
      { tag_name: 'raro', published_at: '2026-10-01T10:00:00Z' },
    ]
    const since = pendingSince(list, 1046)
    check('el plazo cuenta desde la primera version pendiente, no desde la ultima',
      since === Date.parse('2026-11-10T10:00:00Z'))
    check('borradores y etiquetas raras no cuentan; al dia no hay nada pendiente',
      pendingSince(list, 1050) === null && pendingSince([list[2]], 1000) === null)
    check('son diez dias exactos', MANDATORY_AFTER_MS === 10 * DAY)
    check('a los nueve dias aun se puede posponer',
      isUpdateMandatory(since, since + 9 * DAY) === false)
    check('a los diez dias es obligatoria',
      isUpdateMandatory(since, since + 10 * DAY) === true)
    check('sin fecha, o con el reloj atrasado, nunca obliga',
      isUpdateMandatory(null, Date.now()) === false && isUpdateMandatory(since, since - DAY) === false)
    const viewsSrc = await readSource(path.join(projectRoot, 'src', 'views.ts'))
    const mainSrc = await readSource(path.join(projectRoot, 'src', 'main.ts'))
    check('obligatoria: sin X ni «Ahora no», y la accion de posponer no hace nada',
      viewsSrc.includes('const closable = !busy && !mandatory')
        && viewsSrc.includes("(update.dismissed && !mandatory)")
        && /case 'dismiss-update':\s*\/\/[^\n]*\n\s*if \(state\.update\.mandatory\) \{\s*return/.test(mainSrc))
  }

  const latestOnly = await readSource(
    path.join(projectRoot, 'src', 'services', 'updates.ts'))
  check('siempre se consulta la ultima release, no la siguiente',
    latestOnly.includes('/releases/latest') && !latestOnly.includes('releases?page'))
  // Tour: una sola vez por persona, con una clave que no depende de la version.
  {
    const stateSrc = await readSource(path.join(projectRoot, 'src', 'state.ts'))
    const viewsSrc = await readSource(path.join(projectRoot, 'src', 'views.ts'))
    const igSrc = await readSource(path.join(projectRoot, 'src', 'infographics.ts'))
    check('el tour se abre solo si no se ha visto nunca, sin mirar la version',
      stateSrc.includes("tourSeen: 'salbus.tourSeen'")
        && stateSrc.includes('tour: { open: !readTourSeen(), step: 0 }')
        && !/tour: \{ open: [^}]*APP_VERSION/.test(stateSrc))
    {
      const tourSrc = viewsSrc.slice(viewsSrc.indexOf('const TOUR: TourStep[]'), viewsSrc.indexOf('export const TOUR_STEPS'))
      check('el tour es el de antes, sin animaciones: un paso por pestaña y nada de Puntualidad ni Cómo llegar',
        ['Inicio', 'Buscar', 'Seguir', 'Tráfico', 'Horarios'].every((title) => tourSrc.includes(`title: '${title}'`))
          && !/Puntualidad|Cómo llegar/.test(tourSrc)
          && !/renderInfographic/.test(viewsSrc.slice(viewsSrc.indexOf('function renderTour('), viewsSrc.indexOf('function renderHelpDialog(')))
          && viewsSrc.includes('export const TOUR_STEPS = TOUR.length'))
      check('las infografías se abren desde el botón de información del banner, una por pestaña',
        ['inicio', 'buscar', 'seguimiento', 'trafico', 'info'].every((tab) => igSrc.includes(`tab: '${tab}'`))
          && /isIgTab\(state\.tab\)[\s\S]{0,200}data-action="help-open"/.test(viewsSrc))
    }
    check('los paneles de Ajustes son botones con aria-expanded y región inerte al plegarse',
      viewsSrc.includes('aria-expanded="${open}"')
        && viewsSrc.includes('role="region"')
        && viewsSrc.includes("${open ? '' : ' inert'}"))
    check('cada infografía se describe en español para lectores de pantalla',
      /role="img" aria-label="\$\{ARIA\[tab\]\}"/.test(igSrc))
  }

  check('la comprobacion retiene las releases de menos de seis horas',
    /isNewer\(release, installed\.versionCode\)[\s\S]{0,400}if \(!options\.manual && !isReleaseMature\(release\)\) \{\s*return \{ status: 'current'/.test(latestOnly))
  {
    const mainSrc = await readSource(path.join(projectRoot, 'src', 'main.ts'))
    check('la busqueda manual de Ajustes se salta las seis horas; la automatica no',
      /async function checkUpdateManually[\s\S]{0,300}checkForUpdate\(\{ manual: true \}\)/.test(mainSrc)
        && (mainSrc.match(/checkForUpdate\(\)/g) ?? []).length === 2)
  }
  check('la comparacion usa el versionCode que dice el sistema',
    latestOnly.includes('const installed = await readInstalledVersion()')
      && latestOnly.includes('isNewer(release, installed.versionCode)'))

  // Con nombres de version libres ("5.1", "5") la etiqueta tiene que seguir
  // leyendose: es de donde sale el versionCode publicado.
  check('una etiqueta con nombre corto se lee igual',
    parseTag('v5-b1020')?.versionName === '5' && parseTag('v5-b1020')?.versionCode === 1020)
  check('una etiqueta con nombre de dos cifras se lee igual',
    parseTag('v5.1-b1021')?.versionName === '5.1')

  const mainSourceForUpdates = await readSource(
    path.join(projectRoot, 'src', 'main.ts'))

  // El plugin nativo y el permiso son la otra mitad: sin ellos la app
  // detectaria la actualizacion pero no podria instalarla.
  const manifest = await readSource(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
  )
  check('el manifiesto pide REQUEST_INSTALL_PACKAGES',
    manifest.includes('android.permission.REQUEST_INSTALL_PACKAGES'))
  check('el manifiesto declara el FileProvider que expone la APK',
    manifest.includes('.fileprovider'))

  const filePaths = await readSource(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'res', 'xml', 'file_paths.xml'),
  )
  check('el FileProvider cubre la cache, que es donde se descarga la APK',
    filePaths.includes('cache-path'))

  const mainActivity = await readSource(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
      'salbus', 'MainActivity.java'),
  )
  check('UpdaterPlugin esta registrado en MainActivity',
    mainActivity.includes('registerPlugin(UpdaterPlugin.class)'))

  // La version instalada la dice el SISTEMA, no el numero incrustado en el
  // bundle: ese numero se congela si la WebView sirve una copia vieja de la
  // pagina, y con el la app se ofrecia a si misma lo que acababa de instalar.
  const updater = await readSource(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
      'salbus', 'UpdaterPlugin.java'),
  )
  const updatesSource = await readSource(
    path.join(projectRoot, 'src', 'services', 'updates.ts'))

  check('la version instalada se lee del sistema, no del bundle',
    updater.includes('public void currentVersion(PluginCall call)')
      && updatesSource.includes('await Updater.currentVersion()')
      && /const installed = await readInstalledVersion\(\)/.test(updatesSource))

  // Una descarga guardada solo vale para SU version: reutilizarla para otra
  // reinstalaba la anterior, y al abrir la app volvia a ofrecerse lo mismo.
  check('la descarga guardada dice a que compilacion pertenece',
    updater.includes('getPackageArchiveInfo')
      && updatesSource.includes('pendingUpdate(): Promise<{ ready: boolean, path: string | null } & VersionInfo>'))
  check('una descarga que no corresponde se tira en vez de instalarse',
    updater.includes('public void clearPending(PluginCall call)')
      && mainSourceForUpdates.includes('pending.versionCode === versionCode')
      && mainSourceForUpdates.includes('await Updater.clearPending()'))

  // Android no dice si una instalacion salio bien: la app se va al instalador y,
  // al volver, solo puede mirar que version hay. Sin dejar anotado que se
  // intento, una instalacion que no cuaja vuelve a ofrecerse en silencio, una y
  // otra vez: es asi como se llega a un bucle sin explicacion.
  const stateSourceForUpdates = await readSource(
    path.join(projectRoot, 'src', 'state.ts'))

  check('queda anotado que compilacion se mando instalar',
    stateSourceForUpdates.includes('export function writeInstallAttempt(')
      && mainSourceForUpdates.includes('writeInstallAttempt(update.release.versionCode)'))
  check('una instalacion que no se completa se avisa, no se repite en silencio',
    mainSourceForUpdates.includes('function reviewInstallAttempt()')
      && mainSourceForUpdates.includes('La instalación anterior no llegó a completarse'))
  check('tras un intento fallido la descarga se rehace desde cero',
    /reviewInstallAttempt\(\)[\s\S]*?Updater\.clearPending\(\)/.test(mainSourceForUpdates))

  // El runner tiene que cumplir el requisito de Node del CLI de Capacitor. Con
  // una version por debajo, `cap sync` aborta antes de copiar nada y el build
  // falla sin haber llegado a Gradle.
  const workflow = await fs.readFile(
    path.join(projectRoot, '.github', 'workflows', 'release.yml'),
    'utf8',
  )
  const capacitorCli = JSON.parse(await fs.readFile(
    path.join(projectRoot, 'node_modules', '@capacitor', 'cli', 'package.json'),
    'utf8',
  ))

  const requiredNode = Number(/(\d+)/.exec(capacitorCli.engines?.node ?? "")?.[1] ?? 0)
  const workflowNode = Number(/node-version:\s*(\d+)/.exec(workflow)?.[1] ?? 0)

  check('el workflow usa una version de Node valida para el CLI de Capacitor',
    workflowNode >= requiredNode && requiredNode > 0,
    `workflow ${workflowNode} · Capacitor exige ${capacitorCli.engines?.node}`)
  check('el workflow clona la historia entera para poder contar los commits',
    workflow.includes('fetch-depth: 0'))

  /* ---------------------------------------------------------------- *
   * El nombre                                                          *
   * ---------------------------------------------------------------- */

  // build.gradle ya se leyo arriba, para las comprobaciones del versionCode.
  const capacitorConfig = await fs.readFile(
    path.join(projectRoot, 'capacitor.config.ts'), 'utf8')
  const pkg = JSON.parse(await fs.readFile(path.join(projectRoot, 'package.json'), 'utf8'))

  // El applicationId ES la identidad de la app instalada. Cambiarlo por
  // com.icuas.salbus dejaria a quien ya la tiene sin ruta de actualizacion y sin
  // sus paradas guardadas: se veria como una app distinta.
  check('el applicationId sigue siendo el de la app ya instalada',
    /applicationId "com\.icuas\.bussalamanca"/.test(gradle)
      && capacitorConfig.includes("appId: 'com.icuas.bussalamanca'"),
    'cambiarlo rompe la actualizacion de todo el mundo')

  // El resto del proyecto si se llama SALBUS.
  check('el codigo nativo vive en el paquete com.icuas.salbus',
    /namespace = "com\.icuas\.salbus"/.test(gradle)
      && mainActivity.includes('package com.icuas.salbus;'))
  check('el nombre de la app es SALBUS en todas partes',
    pkg.name === 'salbus'
      && capacitorConfig.includes("appName: 'SALBUS'")
      && (await readSource(path.join(projectRoot, 'android', 'app', 'src', 'main', 'res',
        'values', 'strings.xml'))).includes('<string name="app_name">SALBUS</string>'))

  // Perder la clave de firma rompe el canal para siempre; publicarla es peor.
  const ignored = await fs.readFile(path.join(projectRoot, '.gitignore'), 'utf8')
  check('la clave de firma esta excluida de git',
    ignored.includes('*.jks') && ignored.includes('android/keystore.properties'))

  /* ---------------------------------------------------------------- *
   * 8 · Segundo plano y notificaciones                                 *
   * ---------------------------------------------------------------- */

  section('8 · Segundo plano y notificaciones')

  const style = await readSource(path.join(projectRoot, 'src', 'style.css'))
  const zIndexOf = (selector) => {
    const block = new RegExp(`\\${selector}\\s*\\{[^}]*\\}`).exec(style)?.[0] ?? ''
    return Number(/z-index:\s*(\d+)/.exec(block)?.[1] ?? 0)
  }

  // La hoja de "Avisos" se abre DESDE la ficha de la parada (la que sale al
  // tocar una parada en el mapa): por debajo de ella no se ve.
  check('la hoja de avisos se dibuja por encima de la ficha de parada',
    zIndexOf('.sheet') > zIndexOf('.modal') && zIndexOf('.sheet-backdrop') > zIndexOf('.modal-backdrop'),
    `hoja ${zIndexOf('.sheet')} · ficha ${zIndexOf('.modal')}`)

  const service = await readSource(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
      'salbus', 'BusTrackingService.java'),
  )

  // El aviso se queda en linea + tiempo (titulo) y direccion + hora (cuerpo).
  // Repetir la parada o el contador "Autobús 1 de 1" solo alargaba el texto.
  check('el aviso de proximo bus no repite datos en el cuerpo',
    !service.includes('private String progress(Job job)')
      && service.includes('private String body(Job job, String status)'))
  check('el aviso lleva la hora de actualizacion en hh:mm',
    service.includes('new SimpleDateFormat("HH:mm"'))

  // Distancia y velocidad del autobus que se sigue, bajo el tiempo de llegada.
  const arrivalsClient = await readSource(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
      'salbus', 'ArrivalsClient.java'),
  )
  check('el aviso de seguimiento muestra distancia y velocidad del autobus',
    arrivalsClient.includes('speedToKmh(row.opt("speed"))')
      && arrivalsClient.includes('final int distanceMeters;')
      && service.includes('motionText(job.skip > 0 ? next : arrival)')
      && service.includes('static String formatDistance(int meters)'))

  const mainSource = await readSource(path.join(projectRoot, 'src', 'main.ts'))

  // El servicio ya publica su aviso de "completado": publicar otro desde la web
  // dejaba dos notificaciones identicas cada vez que pasaba el autobus.
  check('el cierre de un aviso no duplica la notificacion del servicio',
    /async function finishTracking\(id: string, alreadyNotified = false\)/.test(mainSource)
      && mainSource.includes('finishTracking(update.jobId, true)'))

  // El evento `finished` se pierde si el WebView estaba congelado: al reabrir o
  // volver a primer plano se leen los cierres guardados por el servicio, antes
  // de los renovados y de sincronizar, y sin tocar un aviso mas nuevo.
  check('los avisos cerrados en segundo plano se retiran al reabrir y al volver',
    mainSource.includes('takeFinished(): Promise<')
      && /async function applyFinishedTrackings\(\)[\s\S]*?job\.startedAt > at/.test(mainSource)
      && /async function collectNativeTrackingChanges\(\)[\s\S]*?applyFinishedTrackings\(\)[\s\S]*?BusTracking\.takeRenewed\(\)/.test(mainSource)
      && /async function restoreTrackingService\(\)[\s\S]*?collectNativeTrackingChanges\(\)[\s\S]*?await syncTrackingService\(\)/.test(mainSource)
      && /visibilitychange[\s\S]*?reconcileNativeTrackings\(\)/.test(mainSource))
  const notificationsSource = await readSource(
    path.join(projectRoot, 'src', 'services', 'notifications.ts'))
  check('la notificacion de aviso completado de la web caduca a los 30 minutos',
    /COMPLETED_ALERT_TTL_MS = 30 \* 60 \* 1000/.test(notificationsSource)
      && notificationsSource.includes('rememberCompletedAlert(id)')
      && notificationsSource.includes('export async function purgeCompletedAlerts()')
      && mainSource.includes('void purgeCompletedAlerts()'))

  // Puntualidad en segundo plano: sin esto, medir exigia dejar la app delante
  // durante toda la franja.
  check('el servicio recibe tambien los controles de puntualidad',
    service.includes('EXTRA_MONITORS') && service.includes('private void applyMonitors('))
  check('la app manda los controles al servicio',
    /monitors: monitors\.map\(/.test(mainSource))
  check('el servicio mantiene el movil despierto dentro de la franja',
    service.includes('PowerManager.PARTIAL_WAKE_LOCK') && service.includes('acquireWakeLock()'))
  check('el servicio despierta solo al empezar la siguiente franja',
    service.includes('setAndAllowWhileIdle') && service.includes('ACTION_TICK'))
  check('el manifiesto concede el permiso de WakeLock',
    manifest.includes('android.permission.WAKE_LOCK'))

  // La deteccion nativa es un porte a mano de src/services/punctuality.ts: si
  // los numeros dejan de coincidir, la misma parada mediria distinto segun
  // quien la estuviera observando.
  const punctuality = await readSource(
    path.join(projectRoot, 'src', 'services', 'punctuality.ts'))
  const constantOf = (source, name, pattern) => Number(pattern.exec(source)?.[1] ?? -1)

  check('el servicio se arma con los mismos minutos que la web',
    constantOf(service, 'ARM', /ARM_MINUTES = (\d+)/)
      === constantOf(punctuality, 'ARM', /ARM_MINUTES = (\d+)/))
  check('el salto que delata el paso es el mismo en las dos partes',
    constantOf(service, 'JUMP', /JUMP_MINUTES = (\d+)/)
      === constantOf(punctuality, 'JUMP', /JUMP_MINUTES = (\d+)/))
  check('las consultas seguidas sin ver la linea son las mismas',
    constantOf(service, 'MISS', /MISSING_STREAK_TO_PASS = (\d+)/)
      === constantOf(punctuality, 'MISS', /MISSING_STREAK = (\d+)/))

  // Los pasos se entregan y se borran de una vez: leerlos sin borrarlos los
  // contaria otra vez en el siguiente arranque.
  check('los pasos medidos se recogen una sola vez',
    service.includes('static JSONArray takePasses(Context context)')
      && mainSource.includes('await BusTracking.takePasses()'))
  check('con el servicio midiendo, la web no detecta pasos por su cuenta',
    mainSource.includes('if (nativeMonitorIds.has(monitor.id)) {'))

  // Entre franja y franja el servicio se apaga: un servicio dataSync tiene un
  // tope diario de horas en Android 15, y esperar despierto lo agotaria.
  const receiver = await readSource(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
      'salbus', 'BusTrackingReceiver.java'),
  )
  check('el servicio se apaga entre franjas en lugar de esperar despierto',
    service.includes('stopForeground(Service.STOP_FOREGROUND_REMOVE)')
      && service.includes('private void goIdle()'))
  check('el despertador esta declarado en el manifiesto',
    manifest.includes('.BusTrackingReceiver')
      && manifest.includes('com.icuas.salbus.TRACKING_WAKE'))
  check('el despertador vuelve a programarse tras reiniciar el movil',
    receiver.includes('Intent.ACTION_BOOT_COMPLETED')
      && manifest.includes('android.intent.action.BOOT_COMPLETED'))
  check('las franjas sobreviven a que la app se cierre',
    service.includes('static String[] readStoredMonitors(Context context)')
      && service.includes('storeMonitors(this, incoming)'))

  // "Siguiente bus": el aviso completado se borra para no ocupar hueco, y solo
  // sigue si se pulsa el boton de su notificacion final.
  {
    const plugin = await readSource(
      path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
        'salbus', 'BusTrackingPlugin.java'),
    )
    const finishBody = /private void finish\(Job job, int slot\) \{[\s\S]*?\n    \}/.exec(service)?.[0] ?? ''

    check('el aviso completado ofrece "Siguiente bus"',
      finishBody.includes('"Siguiente bus"') && finishBody.includes('renewIntent(job, summaryId)'))
    check('sin pulsarlo, el aviso completado se retira del servicio',
      finishBody.includes('jobs.remove(job);'))
    // El cierre se apunta en disco SIEMPRE, no solo sin nadie escuchando: con
    // el plugin enganchado pero el WebView congelado (o el proceso muerto
    // enseguida) el evento `finished` se pierde y la app lo revivia al abrirse.
    check('con la app cerrada o congelada, el aviso completado no se revive al abrirla',
      finishBody.includes('rememberFinished(this, job.id, System.currentTimeMillis());')
        && !/if \(\w+ == null\) \{[\s\S]*?rememberFinished\(/.test(finishBody)
        && !/listener[\s\S]*?rememberFinished\(/.test(finishBody)
        && plugin.includes('public void takeFinished(PluginCall call)')
        && service.includes('forgetFinished(this, job.id);')
        && mainSource.includes('await BusTracking.takeFinished()'))
    // Un "Siguiente bus" pulsado con la app cerrada y luego terminado o
    // detenido no debe crearse otra vez al recoger los renovados.
    check('un renovado que termina o se detiene no se recoge al abrir',
      finishBody.includes('forgetRenewed(this, job.id);')
        && /private void stopJob\(String jobId\) \{[\s\S]*?forgetRenewed\(this, jobId\);/.test(service))
    check('el boton arranca el servicio aunque este apagado',
      service.includes('PendingIntent.getForegroundService(this, requestCode, intent, flags)')
        && service.includes('return renewJob(intent);'))
    check('el aviso renovado empieza con la cuenta a cero',
      /job\.lineId, job\.destination, "0",/.test(service))
    check('el renovado deja de contar como detenido',
      service.includes('forgetStopped(job.id);'))
    check('la app recoge los renovados con la app abierta y con ella cerrada',
      plugin.includes('notifyListeners("jobRenewed", job)')
        && plugin.includes('public void takeRenewed(PluginCall call)')
        && mainSource.includes("BusTracking.addListener('jobRenewed'")
        && mainSource.includes('await BusTracking.takeRenewed()'))
    // Antes de sincronizar: la primera sincronizacion con la lista antigua lo
    // quitaria del servicio justo despues de renovarlo.
    check('los renovados se recogen antes de la primera sincronizacion',
      /await BusTracking\.takeRenewed\(\)[\s\S]*?await syncTrackingService\(\)/.test(mainSource))
    check('el sentido elegido viaja con el aviso para no perderlo al renovar',
      plugin.includes('clean(job.optString("directionKey", ""))')
        && mainSource.includes("directionKey: job.directionKey ?? '',"))
    check('sin servicio nativo, la notificacion de la web tambien lleva el boton',
      /showArrivalAlert\([\s\S]{0,200}\{ stopId: job\.stopId, lineId: job\.lineId, directionKey: job\.directionKey \}/.test(mainSource))
  }

  /* ---------------------------------------------------------------- *
   * 9 · Mapas: cercanas y rutas (experimental)                         *
   * ---------------------------------------------------------------- */

  section('9 · Mapas: paradas cercanas y rutas')

  const routing = await import(pathToUrl(path.join(build, 'routing.js')))

  // Distancia conocida: la Plaza Mayor de Salamanca y la Catedral Nueva estan a
  // unos 400 m. Un error en la formula se ve enseguida con un caso real.
  {
    const plaza = { lat: 40.9650, lon: -5.6640 }
    const catedral = { lat: 40.9613, lon: -5.6647 }
    const meters = routing.distanceMeters(plaza, catedral)
    check('la distancia entre dos puntos conocidos es la real',
      meters > 380 && meters < 460, Math.round(meters) + ' m')
    check('la distancia de un punto a si mismo es cero',
      routing.distanceMeters(plaza, plaza) < 0.001)
  }

  // Red de juguete: una linea recta de cinco paradas separadas ~500 m, y una
  // segunda linea que la cruza. Con datos inventados el resultado esperado se
  // puede calcular a mano, que es lo que hace util la prueba.
  const stopAt = (id, index) => ({
    stopId: id,
    stopName: 'Parada ' + id,
    lat: 40.96 + index * 0.0045,
    lon: -5.66,
  })

  const lineA = {
    key: 'A|uno',
    slot: 'uno',
    way: 'ida',
    partial: false,
    circular: false,
    label: 'A1 > A5',
    origin: 'A1',
    destination: 'Norte',
    stopCount: 5,
    stops: ['A1', 'A2', 'A3', 'A4', 'A5'].map(stopAt),
  }

  // Cruza en A3 y se aleja hacia el este.
  const lineB = {
    key: 'B|uno',
    slot: 'uno',
    way: 'ida',
    partial: false,
    circular: false,
    label: 'A3 > B3',
    origin: 'A3',
    destination: 'Este',
    stopCount: 3,
    stops: [
      lineA.stops[2],
      { stopId: 'B2', stopName: 'Parada B2', lat: 40.969, lon: -5.6535 },
      { stopId: 'B3', stopName: 'Parada B3', lat: 40.969, lon: -5.647 },
    ],
  }

  const fixedWait = () => 5

  {
    // De la primera parada a la ultima de la misma linea: sin transbordos.
    const plan = routing.planRoute({
      origin: lineA.stops[0],
      destination: lineA.stops[4],
      originName: 'Origen',
      destinationName: 'Destino',
      directions: [lineA, lineB],
      waitMinutes: fixedWait,
    })

    check('encuentra la ruta directa de una sola linea',
      plan.status === 'ok' && plan.best.transfers === 0
        && plan.best.legs.filter((leg) => leg.kind === 'bus').length === 1,
      plan.status)

    const bus = plan.status === 'ok' ? plan.best.legs.find((leg) => leg.kind === 'bus') : null
    check('el tramo en autobus va de la parada de subida a la de bajada',
      bus?.from.stopId === 'A1' && bus?.to.stopId === 'A5' && bus?.stops.length === 5)

    // Origen y destino SON paradas: no debe colarse ningun paseo de cero metros.
    check('no aparecen paseos de cero metros',
      plan.status === 'ok'
        && plan.best.legs.every((leg) => leg.kind !== 'walk' || leg.meters >= 30))
  }

  {
    // Cruzando de la linea A a la B: obliga a un transbordo en A3.
    const plan = routing.planRoute({
      origin: lineA.stops[0],
      destination: lineB.stops[2],
      originName: 'Origen',
      destinationName: 'Destino',
      directions: [lineA, lineB],
      waitMinutes: fixedWait,
    })

    check('resuelve una ruta con transbordo',
      plan.status === 'ok' && plan.best.transfers === 1, plan.status)

    const lines = plan.status === 'ok'
      ? plan.best.legs.filter((leg) => leg.kind === 'bus').map((leg) => leg.lineId)
      : []
    check('usa las dos lineas en el orden correcto',
      lines.join('-') === 'A-B', lines.join('-'))
  }

  {
    // Dos puntos pegados: proponer un autobus para cruzar la calle es absurdo.
    const plan = routing.planRoute({
      origin: { lat: 40.96, lon: -5.66 },
      destination: { lat: 40.9615, lon: -5.66 },
      originName: 'Origen',
      destinationName: 'Destino',
      directions: [lineA, lineB],
      waitMinutes: fixedWait,
    })
    check('para dos manzanas propone ir andando', plan.status === 'walk', plan.status)
  }

  {
    // Un destino en mitad del campo, sin ninguna parada cerca.
    const plan = routing.planRoute({
      origin: lineA.stops[0],
      destination: { lat: 41.5, lon: -5.0 },
      originName: 'Origen',
      destinationName: 'Destino',
      directions: [lineA, lineB],
      waitMinutes: fixedWait,
    })
    check('dice claramente que no se puede llegar', plan.status === 'unreachable', plan.status)
  }

  {
    // La espera se inyecta: el modulo no puede inventarsela.
    const conWait = (minutes) => routing.planRoute({
      origin: lineA.stops[0],
      destination: lineA.stops[4],
      originName: 'Origen',
      destinationName: 'Destino',
      directions: [lineA, lineB],
      waitMinutes: () => minutes,
    })

    const corta = conWait(2)
    const larga = conWait(20)
    check('la espera en parada cuenta en el total',
      corta.status === 'ok' && larga.status === 'ok'
        && Math.round(larga.best.totalMinutes - corta.best.totalMinutes) === 18,
      corta.status === 'ok' && larga.status === 'ok'
        ? Math.round(larga.best.totalMinutes - corta.best.totalMinutes) + ' min'
        : 'sin ruta')
  }

  // Paradas cercanas: orden y corte por distancia.
  {
    const here = { lat: 40.96, lon: -5.66 }
    const nearby = routing.nearestStops(here, lineA.stops, 3, 900)
    check('las paradas cercanas salen de menor a mayor distancia',
      nearby.length === 2 && nearby[0].stop.stopId === 'A1' && nearby[1].stop.stopId === 'A2',
      nearby.map((n) => n.stop.stopId).join(','))
    check('una parada lejana no se cuela entre las cercanas',
      nearby.every((entry) => entry.meters <= 900))
    check('cada parada cercana trae su tiempo andando',
      nearby[0].minutes >= 0 && nearby[1].minutes > nearby[0].minutes)
  }

  // La red REAL: es la prueba que de verdad protege, porque el calculo corre
  // sobre 80 sentidos y 349 paradas, no sobre el juguete de arriba.
  {
    const payload = JSON.parse(
      await fs.readFile(path.join(projectRoot, 'public', 'data', 'network.json'), 'utf8'),
    )
    const realDirections = payload.lines.flatMap((line) => line.directions)
    const from = payload.stopsById['309']
    const to = payload.stopsById['326']

    const started = Date.now()
    const plan = routing.planRoute({
      origin: from,
      destination: to,
      originName: from.stopName,
      destinationName: to.stopName,
      directions: realDirections,
    })
    const elapsed = Date.now() - started

    check('cruza la ciudad real de punta a punta',
      plan.status === 'ok' && plan.best.legs.some((leg) => leg.kind === 'bus'), plan.status)
    check('el calculo sobre la red real es instantaneo',
      elapsed < 1500, elapsed + ' ms')

    if (plan.status === 'ok') {
      const signature = (itinerary) => itinerary.legs
        .filter((leg) => leg.kind === 'bus')
        .map((leg) => leg.lineId)
        .join('-')

      check('las alternativas no repiten la ruta recomendada',
        plan.alternatives.every((alt) => signature(alt) !== signature(plan.best)))
      check('no hay dos tramos a pie seguidos',
        plan.best.legs.every((leg, index) =>
          !(leg.kind === 'walk' && plan.best.legs[index + 1]?.kind === 'walk')))
      check('el total es la suma de sus partes',
        Math.abs(plan.best.totalMinutes
          - (plan.best.walkMinutes + plan.best.rideMinutes + plan.best.waitMinutes)) < 0.001)
    }
  }

  // La pestana es experimental: apagada no puede existir ni dejar rastro.
  {
    const stateSource = await readSource(path.join(projectRoot, 'src', 'state.ts'))
    const viewsSource = await readSource(path.join(projectRoot, 'src', 'views.ts'))
    const mainSource = await readSource(path.join(projectRoot, 'src', 'main.ts'))

    check('la pestana Mapas viene apagada de fabrica',
      /experimentalMaps: false/.test(stateSource))
    // Lo experimental es AHORA el apartado "Como llegar", no la pestana entera:
    // los horarios de linea salen del GTFS que ya viaja dentro de la app.
    check('apagado, "Como llegar" no dibuja mapa ni pide ubicacion',
      viewsSource.includes('function renderComoLlegar()')
        && viewsSource.includes('if (!state.settings.experimentalMaps)')
        && viewsSource.includes("'Cómo llegar está apagado'"))
    check('la pestana Info existe siempre, sin depender del experimento',
      viewsSource.includes("{ id: 'info', label: 'Horarios', iconName: 'timetable' }")
        && /function visibleTabs\(\): TabDefinition\[\] \{\s*\n\s*return TABS/.test(viewsSource))
    check('una pestana Mapas guardada aterriza en Info',
      /\['inicio', 'buscar', 'seguimiento', 'trafico', 'info', 'ajustes'\]/.test(stateSource)
        && stateSource.includes("raw === 'mapas' ? 'info'"))

    // Puntualidad y "Como llegar" estan deshabilitadas: sin pestana, sin menu y
    // sin trabajo de fondo. La barra queda en Inicio, Buscar, Seguir, Trafico e Info.
    check('Puntualidad y Como llegar vienen deshabilitadas',
      /export const PUNCTUALITY_ENABLED: boolean = false/.test(stateSource)
        && /export const ROUTE_PLANNER_ENABLED: boolean = false/.test(stateSource))
    check('la barra es Inicio, Buscar, Seguir, Trafico e Info',
      /\{ id: 'seguimiento', label: 'Seguir'[^\n]*\n\s*\{ id: 'monitor'[^\n]*\n\s*\{ id: 'trafico', label: 'Tráfico'[^\n]*\n\s*\{ id: 'info', label: 'Horarios'/
        .test(viewsSource)
        && viewsSource.includes("TABS.filter((tab) => tab.id !== 'monitor' || PUNCTUALITY_ENABLED)"))
    check('con la puntualidad apagada no se carga ni se manda ningun control',
      /monitors: PUNCTUALITY_ENABLED\s*\?/.test(stateSource))
    check('la campana abre directamente "Avisarme del proximo bus"',
      /case 'stop-actions':[\s\S]{0,400}if \(!PUNCTUALITY_ENABLED\) \{\s*openPickLine\(stopId, 'tracking'\)/
        .test(mainSource))
    check('Trafico lleva el informe de cortes e Info solo los horarios',
      /function renderTrafico\(\)[\s\S]{0,600}renderTrafficCutsSection\(DESIGN\.traffic\)/.test(viewsSource)
        && /if \(!ROUTE_PLANNER_ENABLED\) \{\s*return `\$\{header\}\$\{renderLineInfo\(\)\}\$\{renderScheduleFoot\(\)\}`/.test(viewsSource))
    check('"Ver detalles" de los cortes en Inicio lleva a la pestana Trafico',
      /class="hero-cuts-btn"[^>]*data-action="tab" data-tab="trafico"/.test(viewsSource))
    check('al salir de la pestana se suelta el mapa y la ubicacion',
      mainSource.includes('function closeMaps()')
        && mainSource.includes("if (previous === 'info' && tab !== 'info')")
        && mainSource.includes('function stopWatchingLocation()'))
    check('el manifiesto pide los permisos de ubicacion',
      manifest.includes('android.permission.ACCESS_COARSE_LOCATION')
        && manifest.includes('android.permission.ACCESS_FINE_LOCATION'))

    // La ubicacion se pide por partida doble: una lectura suelta que llega
    // enseguida y un seguimiento que la afina. Solo con el seguimiento, la
    // primera posicion puede no llegar nunca y la pantalla se queda "buscando".
    check('la ubicacion se pide con lectura rapida Y seguimiento',
      mainSource.includes('navigator.geolocation.getCurrentPosition(acceptPosition')
        && mainSource.includes('navigator.geolocation.watchPosition(acceptPosition'))
    check('una posicion peor no pisa a una mejor',
      mainSource.includes('accuracy <= known.accuracy'))
    // Tocar "Mi ubicacion" antes de que el sistema sepa donde estas dejaba el
    // buscador abierto sin hacer nada: habia que volver a tocarlo a ciegas.
    check('"Mi ubicacion" rellena el campo en cuanto llega la posicion',
      mainSource.includes('let pendingLocationField')
        && mainSource.includes('pendingLocationField && state.maps.picking === pendingLocationField'))
    // La ubicacion la usan dos pantallas (Buscar y Mapas), asi que no puede
    // vivir dentro del estado de una de ellas: salir de Mapas lo vacia entero.
    check('la ubicacion vive fuera de la pestana experimental',
      mainSource.includes('state.geo.location')
        && !mainSource.includes('state.maps.location'))
  }

  // Al abrir Inicio se ponen al dia TODAS las guardadas: la que se despliegue
  // tiene que abrirse con algo puesto, no en blanco esperando su turno.
  check('al abrir Inicio se actualizan todas las paradas guardadas',
    /for \(const favourite of state\.favourites\) \{\s*\n\s*add\(favourite\.stopId/
      .test(mainSourceForUpdates))
  // Pero con una desplegada manda ella sola: esperar turno detras de nueve
  // paradas que nadie mira son veinte segundos mirando un hueco vacio.
  check('la parada desplegada aparta el repaso de las demas',
    /if \(state\.expandedStopId\) \{\s*\n\s*add\(state\.expandedStopId, FRESHNESS\.focused, 'high'\)/
      .test(mainSourceForUpdates)
      && mainSourceForUpdates.includes('cancelRefreshCycle()')
      && mainSourceForUpdates.includes('shouldStop: () => refreshCycle !== cycle'))

  section('10 · Callejero peatonal')

  {
    const { buildStreetGraph, nearestNode, walkPath } = await import(
      pathToUrl(path.join(build, 'streets.js'))
    )
    const { refineWalking } = routing

    // Un grafo minusculo con una forma que la linea recta no puede resolver:
    // dos aceras paralelas unidas solo por un extremo. En recta son 20 m; a pie
    // hay que rodear.
    //
    //   A ── B ── C        (acera norte)
    //   |
    //   D ── E ── F        (acera sur, sin union con C)
    const grid = (() => {
      const points = [
        [40.9700, -5.6700], // 0  D
        [40.9700, -5.6690], // 1  E
        [40.9700, -5.6680], // 2  F
        [40.9710, -5.6700], // 3  A
        [40.9710, -5.6690], // 4  B
        [40.9710, -5.6680], // 5  C
      ]

      // El formato en disco guarda diferencias sucesivas en millonesimas.
      const lat = []
      const lon = []
      let previousLat = 0
      let previousLon = 0
      for (const [pointLat, pointLon] of points) {
        const currentLat = Math.round(pointLat * 1e6)
        const currentLon = Math.round(pointLon * 1e6)
        lat.push(currentLat - previousLat)
        lon.push(currentLon - previousLon)
        previousLat = currentLat
        previousLon = currentLon
      }

      return buildStreetGraph({
        lat,
        lon,
        edges: [0, 1, 1, 2, 3, 4, 4, 5, 0, 3],
        nodeCount: points.length,
        edgeCount: 5,
      })
    })()

    check('las coordenadas diferenciales se reconstruyen enteras',
      Math.abs(grid.lat[0] - 40.97) < 1e-9 && Math.abs(grid.lon[5] + 5.668) < 1e-9)

    check('cada nodo conoce a sus vecinos',
      grid.offsets[1] - grid.offsets[0] === 2 && grid.offsets[3] - grid.offsets[2] === 1)

    check('un punto se engancha a la calle que tiene al lado',
      nearestNode(grid, { lat: 40.97002, lon: -5.66898 }) === 1)

    check('un punto lejos de cualquier calle no se engancha',
      nearestNode(grid, { lat: 41.05, lon: -5.60 }) === null)

    // De F (esquina sureste) a C (esquina noreste) hay ~111 m en linea recta,
    // pero por la calle hay que ir hasta el otro extremo y volver: ~390 m.
    {
      const direct = walkPath(grid, { lat: 40.9700, lon: -5.6680 }, { lat: 40.9710, lon: -5.6680 })
      check('el camino rodea cuando no se puede cruzar', direct !== null && direct.meters > 300,
        direct ? `${Math.round(direct.meters)} m` : 'sin camino')
      check('el camino sale con todos sus puntos para poder dibujarlo',
        direct !== null && direct.points.length >= 6)
    }

    check('dos puntos de la misma calle van en linea',
      (() => {
        const along = walkPath(grid, { lat: 40.9700, lon: -5.6700 }, { lat: 40.9700, lon: -5.6680 })
        return along !== null && Math.abs(along.meters - 168) < 30
      })())

    // El afinado sustituye los metros del tramo a pie y rehace el total.
    {
      // El itinerario de partida es coherente consigo mismo: 111 m en linea
      // recta y los minutos que corresponden a esos metros. Con un total
      // inventado, la comprobacion de que el afinado rehace el total no diria
      // nada.
      const straightMinutes = routing.walkMinutes(111)
      const straight = {
        totalMinutes: straightMinutes,
        walkMinutes: straightMinutes,
        rideMinutes: 0,
        waitMinutes: 0,
        transfers: 0,
        legs: [
          {
            kind: 'walk',
            from: { lat: 40.9700, lon: -5.6680 },
            to: { lat: 40.9710, lon: -5.6680 },
            fromName: 'Aquí',
            toName: 'Allí',
            meters: 111,
            minutes: straightMinutes,
          },
        ],
      }

      const refined = refineWalking(straight, (from, to) => walkPath(grid, from, to))

      check('el afinado alarga el paseo hasta lo que se anda de verdad',
        refined.legs[0].meters > straight.legs[0].meters)
      check('el afinado deja marcado que el tramo va por las calles',
        refined.legs[0].onStreets === true && Array.isArray(refined.legs[0].path))
      check('el afinado rehace el total del itinerario',
        Math.abs(refined.totalMinutes - refined.walkMinutes) < 0.001
          && refined.totalMinutes > straight.totalMinutes)

      // Sin callejero disponible, la ruta tiene que salir igual que antes.
      const untouched = refineWalking(straight, () => null)
      check('sin callejero la ruta no cambia', untouched === straight)
    }

    // El fichero real: si esta, tiene que servir para cruzar Salamanca andando.
    {
      const file = path.join(projectRoot, 'public', 'data', 'streets.json')
      const exists = await fs.stat(file).then(() => true, () => false)

      check('el callejero generado esta en el proyecto', exists)

      if (exists) {
        const payload = JSON.parse(await fs.readFile(file, 'utf8'))
        const city = buildStreetGraph(payload)

        check('el callejero real trae toda la ciudad', city.nodeCount > 20_000,
          `${city.nodeCount} nodos`)

        // Plaza Mayor → Estación de tren. Son unos 1.400 m andando; en linea
        // recta salen ~1.150. La ruta a pie NUNCA puede ser mas corta que la
        // recta, que es la comprobacion que delata un grafo mal montado.
        const started = Date.now()
        const path14 = walkPath(
          city,
          { lat: 40.9653, lon: -5.6642 },
          { lat: 40.9741, lon: -5.6535 },
        )
        const elapsed = Date.now() - started

        check('cruza la ciudad andando por calles reales',
          path14 !== null && path14.meters > 1_100 && path14.meters < 3_000,
          path14 ? `${Math.round(path14.meters)} m` : 'sin camino')
        check('el camino a pie nunca es mas corto que la linea recta',
          path14 !== null && path14.meters >= 1_100)
        check('el calculo a pie no congela la interfaz', elapsed < 1_500, `${elapsed} ms`)
      }
    }

    // No puede cargarse al arrancar: son cien mil nodos por una funcion en
    // pruebas. Se pide al entrar en "Rutas".
    {
      const mainSource = await readSource(path.join(projectRoot, 'src', 'main.ts'))
      check('el callejero se carga solo al abrir "Como llegar"',
        mainSource.includes("if (tab === 'info' && state.info.section === 'llegar' && state.settings.experimentalMaps) {")
          && mainSource.includes('void loadStreetGraph()')
          && !mainSource.includes('await loadStreetGraph()'))
    }
  }

  section('11 · Ritmo, límites y puntualidad')

  {
    const stateSource = await readSource(path.join(projectRoot, 'src', 'state.ts'))
    const mainSource = await readSource(path.join(projectRoot, 'src', 'main.ts'))
    const viewsSource = await readSource(path.join(projectRoot, 'src', 'views.ts'))
    const uiSource = await readSource(path.join(projectRoot, 'src', 'ui.ts'))

    // Un solo aviso: dos se quitaban el turno en una cola que solo admite una
    // peticion cada dos segundos. Crear otro sustituye al que hubiera.
    check('solo puede haber un aviso de proximo bus',
      /export const MAX_TRACKING_JOBS = 1/.test(stateSource))
    check('crear un aviso sustituye al que hubiera',
      /async function createTracking\([\s\S]{0,900}?await removeTracking\(old\.id, false\)/.test(mainSource)
        && mainSource.includes('state.trackings = [job]'))

    // "Al dia" son 40 s: el doble del ciclo del recorrido de un aviso mirado.
    check('un dato esta al dia durante 40 segundos',
      /const SYNC_FRESH_MS = 40_000/.test(uiSource))
    check('el recorrido que se esta mirando se refresca cada 20 segundos',
      /routeVisible: 20_000/.test(stateSource))
    check('de fondo, el rastreo va mas espaciado',
      /routeBackground: 30_000/.test(stateSource))

    // Las frecuencias viven en un solo sitio porque Ajustes las enseña.
    check('las frecuencias se cuentan en un solo sitio',
      /export const FRESHNESS = \{/.test(stateSource)
        && !/const FRESHNESS = \{/.test(mainSource))
    check('Ajustes deja cambiar las frecuencias con confirmación',
      viewsSource.includes('Frecuencias de actualización')
        && viewsSource.includes('function renderRefreshSettings()')
        && viewsSource.includes('function renderRefreshDialog()'))

    // Ya no hay pausa: en su lugar, saltar al siguiente autobus.
    check('el aviso ya no tiene pausa ni reanudar',
      !viewsSource.includes('renderJobToggle(')
        && !mainSource.includes("case 'toggle-job'")
        && !mainSource.includes('function toggleJobActive('))
    check('el aviso tiene botón para saltar al siguiente autobús',
      viewsSource.includes('renderSkipButton(tracking)')
        && viewsSource.includes('data-action="skip-tracking"')
        && mainSource.includes("case 'skip-tracking'"))

    // Midiendo puntualidad NO se pausa el aviso: es una notificacion que
    // alguien espera. Lo que se apaga es su rastreo, que es la parte cara.
    check('midiendo puntualidad el aviso sigue dando la hora',
      !mainSource.includes('pauseFollows')
        && mainSource.includes('const measuring = anyMonitorWindowOpen()'))
    check('ya no se rastrean las paradas anteriores (seguimiento por posición)',
      mainSource.includes('void measuring')
        && !mainSource.includes('watchingRoute ? FRESHNESS.routeVisible'))

    // El registro de puntualidad: la respuesta a "por que no se apunta nada".
    check('cada control deja registro de lo que ve',
      stateSource.includes('export function addMonitorTrace')
        && mainSource.includes('addMonitorTrace(monitor.id, {')
        && viewsSource.includes('function renderMonitorTrace('))
    check('se avisa cuando una franja lleva minutos sin consultas',
      mainSource.includes('MONITOR_SILENCE_MS')
        && mainSource.includes('function superviseMonitors()'))
    check('mientras se mide hay notificacion persistente',
      mainSource.includes('function syncMonitorNotification(')
        && mainSource.includes('showOngoingNotification('))

    // Repaso de arranque: una pasada por todas las guardadas, a la vez.
    check('al arrancar se precargan todas las paradas guardadas',
      mainSource.includes('async function primeFavourites()')
        && mainSource.includes('await primeFavourites()'))

    // La cola reparte el ritmo; el llamador ya no lo hace de una en una. Medido
    // contra la fuente real: ocho paradas pasaban de 29,5 s a 7,1 s.
    check('los lotes sin dependencias se piden a la vez',
      mainSource.includes('await fetchStopsInParallel(stopIds, {')
        && /const direct = plan\.filter\(\(entry\) => !entry\.scan\)/.test(mainSource)
        && /fetchStopsInParallel\(\s*\n\s*direct\.map/.test(mainSource))
    // La busqueda del autobus hacia atras SI depende de la respuesta anterior:
    // para en la primera parada que lo tenga encima. Esa sigue en serie.
    check('la búsqueda hacia atrás sigue yendo una a una',
      /const scanned = plan\.filter\(\(entry\) => entry\.scan\)/.test(mainSource)
        && /fetchStopsSequentially\(\s*\n\s*scanned\.map/.test(mainSource))
    check('el repaso de arranque se hace una sola vez',
      mainSource.includes('let bootPrimeDone = false')
        && mainSource.includes('bootPrimeDone = true'))

    // El mapa del buscador sin linea elegida, y el adelanto de la consulta.
    check('sin linea elegida el mapa enseña todas las paradas',
      mainSource.includes('const showingAll = !direction')
        && mainSource.includes('direction?.stops ?? state.network.stops'))
    check('tocar una parada del mapa adelanta su consulta',
      mainSource.includes("marker.on('popupopen', () => prefetchStop(stop.stopId))")
        && mainSource.includes('function prefetchStop('))
    check('"Ver tiempos" aprovecha lo ya adelantado',
      mainSource.includes('async function ensureStopFresh(')
        && mainSource.includes('await ensureStopFresh(stopId)'))

    // El cartel de la parada se cerraba solo nada mas abrirse: el globo
    // desplaza el mapa para caber, el desplazamiento repintaba con
    // clearLayers() y quitar el marcador cierra su globo. Ahora se reconcilia.
    {
      const { reconcileLayers, sweepOrphanLayers } = await import(
        pathToUrl(path.join(build, 'map-layers.js')))
      const onMap = new Set()
      const open = new Set()
      let created = 0
      const ops = {
        add: (layer) => onMap.add(layer),
        remove: (layer) => { onMap.delete(layer); open.delete(layer) },
        isOpen: (layer) => open.has(layer),
        restyle: (current, next) => { current.look = next.look; return true },
      }
      const want = (ids, look = () => 'normal') => ids.map((id) => ({
        id, sig: look(id), create: () => { created += 1; return { id, look: look(id) } },
      }))
      const drawn = new Map()

      reconcileLayers(drawn, want(['a', 'b', 'c']), ops)
      const markerB = drawn.get('b').layer
      open.add(markerB)
      created = 0
      // El mismo encuadre otra vez (el repintado que provocaba el globo).
      reconcileLayers(drawn, want(['a', 'b', 'c']), ops)
      check('repintar lo mismo no quita ni recrea marcadores',
        created === 0 && onMap.has(markerB) && open.has(markerB) && onMap.size === 3)

      // Se arrastra el mapa: entra "d", sale "a"; "b" sigue y con su globo.
      reconcileLayers(drawn, want(['b', 'c', 'd']), ops)
      check('al mover el mapa la parada del globo abierto sigue siendo la misma',
        drawn.get('b').layer === markerB && open.has(markerB) && !drawn.has('a') && created === 1)

      // Se elige la parada: cambia de aspecto en su sitio, sin recrearla.
      reconcileLayers(drawn, want(['b', 'c', 'd'], (id) => (id === 'b' ? 'elegida' : 'normal')), ops)
      check('elegir la parada retoca su icono sin quitar el marcador',
        drawn.get('b').layer === markerB && markerB.look === 'elegida' && open.has(markerB))

      // La del globo abierto se queda aunque el encuadre la deje fuera...
      reconcileLayers(drawn, want(['c', 'd']), ops)
      check('el marcador con el globo abierto no se quita aunque salga del dibujo',
        onMap.has(markerB) && drawn.get('b').orphan === true)
      // ...y se va en cuanto se cierra el globo.
      open.delete(markerB)
      sweepOrphanLayers(drawn, ops)
      check('al cerrar el globo se quita el marcador que ya no tocaba',
        !onMap.has(markerB) && !drawn.has('b') && onMap.size === 2)

      check('el mapa del buscador se reconcilia en vez de borrarse entero',
        mainSource.includes('reconcileLayers(mapItems, items, mapLayerOps)')
          && !/mapLayer\.clearLayers\(\)\s*\n\s*paintYouAreHere/.test(mainSource)
          && mainSource.includes("map.on('popupclose'"))
      check('"estás aquí" va en su capa y el GPS no repinta las paradas',
        mainSource.includes('paintYouAreHere(mapMeLayer, [])')
          && !/here \? `\$\{here\.lat\.toFixed\(5\)\}/.test(mainSource))
      check('el GPS no borra el trazado de "Cómo llegar" con origen o destino puestos',
        mainSource.includes('location && !maps.origin && !maps.destination'))
    }

    // La animacion de bienvenida dura 1 s exacto, y el numero vive en UN sitio:
    // la hoja de estilo y main.ts tienen que decir lo mismo o la pantalla se
    // retira a media animacion.
    {
      const css = await readSource(path.join(projectRoot, 'src', 'style.css'))
      check('la animacion de inicio se retira a la vez en CSS y en main.ts (1,45 s)',
        /animation: splash-out 0\.32s ease 1\.45s forwards/.test(css)
          && mainSource.includes('const SPLASH_MS = 1_450')
          && mainSource.includes('Math.max(0, SPLASH_MS - (performance.now() - go))'))
      const html = await readSource(path.join(projectRoot, 'index.html'))
      check('la animacion de inicio arranca cuando la WebView ya pinta fotogramas (y a los 1,5 s si no)',
        html.includes("document.documentElement.classList.add('splash-go')")
          && html.includes('requestAnimationFrame(function () { requestAnimationFrame(go) })')
          && html.includes('setTimeout(go, 1500)')
          && /html:not\(\.splash-go\) \.splash:not\(\.is-done\),[\s\S]{0,120}animation-play-state: paused/.test(css))
      check('la app no se pinta detras de la pantalla de carga hasta que esta empieza a irse',
        /#app \{\s*animation: app-reveal 0\.01s step-end 1\.45s both;/.test(css)
          && /@keyframes app-reveal \{\s*from \{ visibility: hidden; \}/.test(css)
          && css.includes('body:has(> .splash.is-done) #app'))
      {
        const pickerSource = await readSource(path.join(projectRoot, 'src', 'picker.ts'))
        check('«Avisarme del próximo bus»: el campo Autobús enseña también el tiempo de ahora',
          pickerSource.includes('spec.hintInValue && selected.hint')
            && pickerSource.includes('class="picker-value-hint" data-key="hint-')
            && /label: `\$\{skip \+ 1\}º autobús disponible`/.test(viewsSource)
            && viewsSource.includes('hintInValue: true')
            && /\.picker-value-hint \{[\s\S]{0,400}white-space: nowrap/.test(css))
        check('con la hoja abierta, su parada se mantiene al día',
          mainSource.includes("state.sheet?.kind === 'pick-line' && state.sheet.purpose === 'tracking'")
            && mainSource.includes('add(state.sheet.stopId, FRESHNESS.focused'))
      }
      check('la pantalla de carga no es una capa a pantalla completa durante la animacion',
        !/\.splash \{[^}]*will-change: opacity/.test(css))
    }

    // Ubicacion: se lleva a quien mira hasta donde se activa.
    check('se ofrece activar la ubicacion del sistema',
      mainSource.includes('DeviceSettings.openLocationSettings()')
        && viewsSource.includes("data-action=\"open-location-settings\""))
    check('el mapa de "Como llegar" se puede ampliar',
      viewsSource.includes("data-action=\"maps-expand\"")
        && mainSource.includes("case 'maps-expand':"))
  }

  section('12 · Por dónde viene el autobús')

  {
    const stateSource = await readSource(path.join(projectRoot, 'src', 'state.ts'))
    const mainSource = await readSource(path.join(projectRoot, 'src', 'main.ts'))
    const viewsSource = await readSource(path.join(projectRoot, 'src', 'views.ts'))

    // "Ver por donde viene" ya no es una funcion aparte: el aviso hace las dos
    // cosas. Lo que queda de la modalidad antigua tiene que ser SOLO el codigo
    // que retira sus datos guardados.
    check('la modalidad "ver por dónde viene" ya no existe',
      !stateSource.includes('interface FollowJob')
        && !stateSource.includes('MAX_FOLLOW_JOBS')
        && !/state\.follows/.test(mainSource)
        && !/state\.follows/.test(viewsSource))
    check('no queda ni una tarjeta ni una hoja de la modalidad retirada',
      !viewsSource.includes('renderFollowCard')
        && !viewsSource.includes("data-purpose=\"follow\"")
        && !mainSource.includes("purpose === 'follow'"))
    check('lo guardado de la modalidad retirada se tira al arrancar',
      stateSource.includes('function dropLegacyFollows()')
        && stateSource.includes('dropLegacyFollows()')
        && stateSource.includes("window.localStorage.removeItem(KEYS.follows)"))

    // Un solo aviso, y sin hoja de "cual se sustituye".
    check('ya no se pregunta qué aviso sustituir',
      !viewsSource.includes('renderReplaceJobSheet')
        && !mainSource.includes("'replace-job'"))
    check('de lo guardado con dos avisos se queda el activo',
      /function readTrackings\(\)[\s\S]{0,1200}?\.slice\(0, MAX_TRACKING_JOBS\)/.test(stateSource))

    // La tarjeta del aviso lleva dentro el recorrido; la de Inicio no, que es
    // un vistazo y no la pantalla donde se va a mirar por donde viene.
    check('la tarjeta del aviso dibuja el panel de seguimiento',
      viewsSource.includes('function renderTrackingCard(')
        && viewsSource.includes('renderTrackingA(tracking, arrival, live)')
        && viewsSource.includes('renderTrackingB(tracking, arrival, live)')
        && viewsSource.includes('renderTrackingCard(job)'))
    check('Inicio sigue siendo un vistazo, sin recorrido',
      viewsSource.includes('renderTrackingBanner(job)')
        && !/renderTrackingBanner[\s\S]{0,400}renderTrackingRoute/.test(viewsSource))
    check('la cabecera es la misma en las dos',
      viewsSource.includes('function renderTrackingHead('))

    // El servicio no puede saber que pestana hay delante, y la diferencia le
    // cambia el trabajo: mirandolo hay ocho paradas que dibujar.
    check('se avisa al servicio de si el recorrido se está mirando',
      mainSource.includes('function isWatchingRoute()')
        && mainSource.includes('BusTracking.setRouteWatch({ watching })')
        // La ventana es holgada a proposito: lo que se comprueba es que goToTab
        // avise al servicio, no cuantas lineas mida la funcion.
        && /async function goToTab[\s\S]{0,3000}void syncRouteWatch\(\)/.test(mainSource)
        && /visibilitychange[\s\S]{0,400}void syncRouteWatch\(\)/.test(mainSource))

    // Fuera de la pestana se degrada: sigue avisando, deja de dibujar.
    check('la posición del autobús solo se pide con Inicio o Seguir delante',
      mainSource.includes("state.tab !== 'seguimiento' && state.tab !== 'inicio'")
        && mainSource.includes("refreshIntervalMs('trackingBuses')"))
    // La ventana es la misma mire quien mire: lo que cambia es hasta donde se
    // llega dentro de ella. Fuera de la pestana se corta al encontrarlo.
    check('el servicio recibe las 6 paradas anteriores (con nombre) y la siguiente',
      mainSource.includes('direction.stops.slice(Math.max(0, targetIndex - TRACKING_STOPS_BEFORE), targetIndex).reverse()')
        && mainSource.includes('...trackingRouteStops(job),')
        && mainSource.includes("nextStopId: next?.stopId ?? ''"))
    check('salir de la pestaña Seguir ya no pausa nada',
      !mainSource.includes('pauseFollows'))
  }

  {
    const {
      locateBus,
      stopsAwayFrom,
      shouldScanRoute,
      describeStopsAway,
      AT_STOP_MINUTES,
      ROUTE_WINDOW_STOPS,
      ROUTE_SCAN_MAX_MINUTES,
      ROUTE_FIX_MAX_AGE_MS,
    } = await import(pathToUrl(path.join(build, 'bus-position.js')))

    // La ventana va de la parada mas lejana a la propia, que es la ultima.
    // Un contador de 0 o 1 es lo unico que delata al autobus.
    check('sitúa el autobús donde el contador está a cero',
      locateBus([9, 7, 5, 0, 3]) === 3)
    check('un contador de un minuto también cuenta como "aquí"',
      locateBus([9, 7, 1]) === 2)
    check('sin ningún contador bajo, el autobús no consta',
      locateBus([9, 7, 5, 4]) === -1)
    check('una parada que no publica esa línea no es un cero',
      locateBus([null, null, 6]) === -1)

    // La regla que sostiene todo: los datos de la ventana NO son del mismo
    // instante, asi que puede haber dos "llegando" a la vez. Gana el mas
    // avanzado, porque un autobus solo avanza.
    check('con dos "llegando" gana el más avanzado del recorrido',
      locateBus([0, 5, 6, 1, 8]) === 3)

    // Paradas seguidas y cercanas: el mismo autobus sale "llegando" en dos o
    // tres a la vez. Esta en la mas lejana de ese tramo, no en la mas avanzada.
    check('con dos "llegando" seguidos, el autobús está en el más lejano',
      locateBus([9, 7, 1, 0, 3]) === 2)
    check('con tres "llegando" seguidos, también en el más lejano',
      locateBus([9, 1, 0, 1, 4]) === 1)
    check('el tramo puede acabar en tu propia parada',
      locateBus([9, 7, 5, 1, 0]) === 3)
    check('un tramo rezagado más atrás no cuenta',
      locateBus([1, 0, 6, 1, 0, 8]) === 3)
    check('un hueco sin dato corta el tramo',
      locateBus([9, 1, null, 0, 5]) === 3)

    check('el autobús en tu propia parada son cero paradas',
      stopsAwayFrom(5, 4) === 0)
    check('una parada antes es una parada',
      stopsAwayFrom(5, 3) === 1)
    check('cuatro paradas antes son cuatro paradas',
      stopsAwayFrom(5, 0) === 4)
    check('sin localización no hay número que dar',
      stopsAwayFrom(5, -1) === null)

    check('"en tu parada" no se cuenta como cero paradas',
      describeStopsAway(0) === 'en tu parada')
    check('una parada va en singular', describeStopsAway(1) === 'a 1 parada')
    check('varias van en plural', describeStopsAway(4) === 'a 4 paradas')
    check('sin dato no se escribe nada', describeStopsAway(null) === '')

    // Ya no se recorta la ventana por los minutos que faltan: eso suponia un
    // ritmo fijo y dejaba de encontrar al autobus en cuanto llevaba retraso.
    // Lo unico que decide el tiempo de espera es SI se busca.
    check('con el autobús encima se busca', shouldScanRoute(0) === true)
    check('a cinco minutos se busca', shouldScanRoute(5) === true)
    check('en el límite todavía se busca',
      shouldScanRoute(ROUTE_SCAN_MAX_MINUTES) === true)
    check('lejos no se busca: costaría la ventana entera cuando menos sirve',
      shouldScanRoute(ROUTE_SCAN_MAX_MINUTES + 1) === false)
    check('sin dato de llegada no se busca', shouldScanRoute(-1) === false)

    // Buscar es caro: cada parada es una peticion contra una fuente que admite
    // una cada dos segundos, y salen del turno que necesita TU parada. Por eso
    // la busqueda para en cuanto encuentra: la ventana entera solo se recorre
    // con la pestana Seguir delante, que es cuando se dibuja.
    check('la ventana entera cabe en un ciclo de refresco',
      ROUTE_WINDOW_STOPS * 2 <= 20,
      `${ROUTE_WINDOW_STOPS} paradas = ${ROUTE_WINDOW_STOPS * 2} s`)

    // La copia portada a Java tiene que decir lo mismo: si se separan, la misma
    // parada cuenta distinto segun si la app esta abierta o cerrada.
    {
      const service = await readSource(
        path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas', 'salbus',
          'BusTrackingService.java'))
      const plugin = await readSource(
        path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas', 'salbus',
          'BusTrackingPlugin.java'))

      const constant = (name) => {
        const match = new RegExp(name + '\\s*=\\s*([0-9_.]+)').exec(service)
        return match ? Number(match[1].replace(/_/g, '')) : null
      }

      const sweepModule = await import(pathToUrl(path.join(build, 'tracking-sweep.js')))
      check('el servicio mira las mismas 6 paradas que la web',
        constant('ROUTE_WINDOW_STOPS') === sweepModule.TRACKING_STOPS_BEFORE,
        `java ${constant('ROUTE_WINDOW_STOPS')} vs web ${sweepModule.TRACKING_STOPS_BEFORE}`)
      check('misma pausa entre peticiones del barrido (1 s) y mismo margen por tiempos',
        constant('SWEEP_GAP_MS') === sweepModule.SWEEP_GAP_MS && sweepModule.SWEEP_GAP_MS === 1000
          && constant('TIME_MATCH_TOLERANCE') === sweepModule.TIME_MATCH_TOLERANCE)
      check('el servicio barre la siguiente, luego la tuya y luego hacia atrás',
        /after = cycle\.get\(job\.nextStop\);[\s\S]{0,600}cycle\.get\(job\.stopId, SWEEP_GAP_MS\)/.test(service)
          && service.includes('cycle.get(job.route[index], SWEEP_GAP_MS)'))
      void ROUTE_WINDOW_STOPS
      void ROUTE_SCAN_MAX_MINUTES
      check('olvida la localización a la vez que la web',
        constant('ROUTE_FIX_MAX_AGE_MS') === ROUTE_FIX_MAX_AGE_MS)
      check('usa el mismo umbral de "el autobús está aquí": llegando según la fuente',
        service.includes('if (previous.arriving) {')
          && sweepModule.isAtStop({ arriving: true, minutes: 3 }) && !sweepModule.isAtStop({ arriving: false, minutes: 0 }))
      void AT_STOP_MINUTES

      // La busqueda va de la parada mas cercana hacia atras y se queda con la
      // primera que lo tenga: siendo la mas cercana de las que lo tienen, es la
      // mas avanzada. Ese orden es lo que la hace barata.
      check('el servicio busca desde la parada más cercana hacia atrás',
        service.includes('for (int index = 0; index < job.route.length; index += 1)')
          && service.includes('offset = index + 1;')
          && service.includes('job.stopsAway = Math.max(0, offset);'))
      // Y sale en cuanto lo encuentra... salvo con la pantalla Seguir delante,
      // que dibuja las ocho paradas y por tanto las necesita todas.
      check('la búsqueda para al detectar al autobús y una parada más',
        /kind = "between";\s*\n\s*offset = index \+ 1;\s*\n\s*\}\s*\n\s*break;/.test(service))
      check('mirando el recorrido se barre la ventana entera',
        service.includes('boolean watching = routeWatch;')
          && service.includes('static void setRouteWatch(boolean watching)'))
      // Lo consultado se comparte con la web en vez de tirarse: es lo que le
      // permite dibujar el recorrido sin pedir una sola consulta mas.
      // Parada a parada, en cuanto se sabe: agrupado al final del barrido, el
      // recorrido dibujado se quedaba quince segundos inmovil.
      check('el servicio comparte lo que ve en cada parada y dónde sitúa al autobús',
        service.includes('emitSweepStop(job, false, index + 1, job.route[index], result);')
          && service.includes('plugin.emitRouteDone(job.id, job.lineId, kind,')
          && plugin.includes('notifyListeners("routeUpdate", payload)'))
      // Y ademas cuenta por donde VA, que es lo unico que puede encender el
      // punto de estado de cada parada mientras el servicio tiene la cola.
      check('el servicio cuenta por que parada va el barrido',
        service.includes('emitRouteProgress(job, queuedFrom(job, index + 1), job.route[index])')
          && service.includes('emitRouteProgress(job, new JSONArray(), null)')
          && plugin.includes('notifyListeners("routeProgress", payload)'))
      check('la web pinta ese estado parada a parada',
        mainSourceForUpdates.includes("BusTracking.addListener('routeProgress'")
          && /routeProgress[\s\S]{0,700}state\.stopSync\[stopId\] = 'queued'/.test(mainSourceForUpdates)
          && /routeProgress[\s\S]{0,900}state\.stopSync\[update\.loading\] = 'loading'/.test(mainSourceForUpdates))
      check('la web guarda ese barrido y usa la colocación del servicio',
        mainSourceForUpdates.includes("BusTracking.addListener('routeUpdate'")
          && mainSourceForUpdates.includes('sweep.progress[index] = {')
          && mainSourceForUpdates.includes('placementFrom(sweep.progress, direction.stops.length, targetIndex, job.skip, update.placement)'))
      check('un bloqueo de la fuente corta el barrido',
        /STATUS_THROTTLED[\s\S]{0,700}?break;/.test(
          service.slice(service.indexOf('private void sweepRoute'))))

      check('al pasar un autobús se olvida dónde estaba',
        /job\.warnedAt3 = false;\s*\n\s*\/\/[\s\S]{0,180}?job\.stopsAway = -1;/.test(service))
      check('el recuento va detrás del tiempo en el estado',
        service.includes('status = status + " · " + where;'))
    }

    // Sobre la red real: la pregunta tiene que ser la excepcion, no la norma.
    {
      const lineById = new Map(network.lines.map((line) => [line.lineId, line]))
      let asked = 0
      let total = 0

      for (const [stopId, lineIds] of Object.entries(network.linesByStopId)) {
        for (const lineId of lineIds) {
          const line = lineById.get(lineId)
          if (!line) {
            continue
          }

          const through = line.directions.filter(
            (direction) => direction.stops.some((stop) => stop.stopId === stopId),
          )
          const complete = through.filter((direction) => !direction.partial)
          const options = through.length <= 1
            ? through
            : (complete.length > 0 ? complete : through)

          total += 1
          if (options.length > 1) {
            asked += 1
          }
        }
      }

      check('crear un aviso no pregunta el sentido casi nunca',
        asked / total < 0.1,
        `${asked} de ${total} pares parada-línea (${Math.round((100 * asked) / total)} %)`)
      check('y cuando no pregunta, el sentido queda resuelto',
        total - asked > 700, `${total - asked} resueltos solos`)
    }

    // El sentido: sin el no hay paradas anteriores que mirar, y adivinarlo
    // mandaria a la acera de enfrente.
    {
      const mainSource = await readSource(path.join(projectRoot, 'src', 'main.ts'))
      const viewsSource = await readSource(path.join(projectRoot, 'src', 'views.ts'))

      check('el aviso resuelve su sentido al crearse',
        mainSource.includes('function resolveTrackingDirection(')
          && mainSource.includes('directionKey: resolveTrackingDirection(stopId, lineId, directionKey)'))

      // Con un solo sentido posible no se pregunta nada; con varios se pregunta,
      // porque quien espera SABE cual es su autobus y la fuente oficial no lo
      // dice nunca. Lo que no se hace en ningun caso es adivinar.
      check('con un solo sentido posible no se pregunta',
        viewsSource.includes("purpose === 'tracking' && trackingDirectionOptions(stopId, selectedLineId).length < 2"))
      check('con varios sentidos se pregunta al crear el aviso',
        viewsSource.includes('export function trackingDirectionOptions(')
          && viewsSource.includes("purpose === 'tracking' ? trackingDirectionOptions(stopId, selectedLineId) : directions"))
      check('lo elegido a mano manda sobre la deducción',
        mainSource.includes('if (chosen && options.some((direction) => direction.key === chosen))'))
      check('el sentido elegido llega hasta el aviso',
        mainSource.includes('await createTracking(stopId, lineId, state.draft.directionKey, state.draft.skip)'))
      check('el desplegable abre con una opción que sí está en la lista',
        mainSource.includes('function defaultDirectionKey(')
          && !mainSource.includes("state.network?.getDirectionsThroughStop(stopId, state.draft.lineId)[0]?.key ?? ''"))

      // Los parciales son variantes del mismo sentido: no cuentan como duda.
      check('un trayecto parcial no cuenta como otro sentido',
        viewsSource.includes('const complete = through.filter((direction) => !direction.partial)')
          && viewsSource.includes('return complete.length > 0 ? complete : through'))

      // Seguir al segundo autobus: se elige al crear el aviso, los pasos se
      // siguen detectando con el primero y el que pasa primero solo descuenta.
      {
        const serviceSource = await readSource(path.join(projectRoot, 'android', 'app', 'src', 'main', 'java',
          'com', 'icuas', 'salbus', 'BusTrackingService.java'))
        const pluginSource = await readSource(path.join(projectRoot, 'android', 'app', 'src', 'main', 'java',
          'com', 'icuas', 'salbus', 'BusTrackingPlugin.java'))
        check('al crear el aviso se puede elegir el segundo autobús',
          viewsSource.includes("action: 'draft-skip'") && mainSource.includes("if (action === 'draft-skip')"))
        check('la tarjeta enseña el autobús que se sigue, no el primero',
          viewsSource.includes('return line[job.skip] ?? null')
            && !viewsSource.includes('feed?.arrivals.find((item) => item.lineId === tracking.lineId)'))
        check('el primero que pasa solo descuenta, en la web y en el servicio',
          mainSource.includes('if (job.skip > 0) {\n    job.skip -= 1')
            && serviceSource.includes('if (job.skip > 0) {\n            job.skip -= 1;'))
        check('el servicio recibe y devuelve cuántos autobuses dejar pasar',
          pluginSource.includes('String.valueOf(job.optInt("skip", 0))')
            && serviceSource.includes('job.skip = Math.min(MAX_SKIP, Math.max(0, parseInt(parts, 8)));')
            && pluginSource.includes('payload.put("skip", skip);'))
        check('«Saltar» también desde la notificación, y el servicio manda en la cuenta',
          serviceSource.includes('ACTION_SKIP_JOB.equals(intent.getAction())')
            && serviceSource.includes('"Saltar", skipPending')
            && serviceSource.includes('job.skip = previous.skip;')
            && pluginSource.includes('public void skip(PluginCall call)')
            && mainSource.includes('await BusTracking.skip({ jobId: id })'))
        check('cada opción de autobús dice cuánto le falta',
          viewsSource.includes('hint: draftBusEta(stopId, selectedLineId, skip)'))
        check('web y servicio admiten el mismo número de saltos',
          /export const MAX_TRACKING_SKIP = (\d+)/.exec(await readSource(path.join(projectRoot, 'src', 'state.ts')))?.[1]
            === /public static final int MAX_SKIP = (\d+);/.exec(serviceSource)?.[1])
        check('«Siguiente bus» vuelve a seguir al próximo',
          serviceSource.includes('String.join(",", job.route), job.directionKey, "0",')
            && mainSource.includes('    job.skip = 0\n'))
      }

      check('los avisos ya guardados reciben su sentido al arrancar',
        mainSource.includes('function backfillTrackingDirections()')
          && mainSource.includes('backfillTrackingDirections()'))

      // Una sola implementacion de la regla: dos situarian el mismo autobus en
      // dos sitios distintos con los mismos datos delante.
      check('el panel y el recuento comparten el barrido',
        viewsSource.includes('return trackingLive(job)?.stopsAway ?? null')
          && viewsSource.includes('stopsAway: placement ? stopsAwayOf(placement, targetIndex) : null'))
      check('el panel ya no proyecta posiciones GPS sobre el recorrido',
        !viewsSource.includes('trackingWindow(') && !viewsSource.includes('lineFix('))

      // Paradas que el seguido ya ha dejado atrás: dicen a cuánto está el
      // siguiente autobús, no a cuánto queda atrás el que ya pasó.
      {
        const geo = await import(pathToUrl(path.join(build, 'bus-geo.js')))
        // Recorrido recto hacia el este, una parada cada ~500 m.
        const line = [0, 1, 2, 3, 4, 5, 6].map((i) => ({ stopId: 'S' + i, lat: 40.96, lon: -5.70 + i * 0.006 }))
        const busA = { lat: 40.96, lon: -5.70 + 4.5 * 0.006 }
        const busB = { lat: 40.96, lon: -5.70 + 1.5 * 0.006, bearing: 90 }
        const contrario = { lat: 40.96, lon: -5.70 + 2.5 * 0.006, bearing: 270 }
        const win = geo.trackingWindow(line, 6, busA, 6, 0, null, [busB, contrario])
        const row = (id) => win.rows.find((item) => item.stopId === id)
        check('parada ya pasada: distancia del siguiente autobús',
          row('S3').nextMeters > 600 && row('S3').nextMeters < 900
            && row('S2').nextMeters > 100 && row('S2').nextMeters < 400
            && row('S1').nextMeters === null && row('S5').nextMeters === null,
          JSON.stringify(win.rows.map((item) => [item.stopId, item.meters, item.nextMeters])))
        const fallback = geo.trackingWindow(line, 6, busA, 6, 0, null, [], 2000)
        check('sin posiciones, el siguiente se sitúa con la distancia de la consulta',
          fallback.rows.find((item) => item.stopId === 'S4').nextMeters > 0)
      }

      // Con el servicio vivo el rastreo es suyo: hacerlo dos veces seria el
      // doble de peticiones y dos recuentos capaces de discrepar.
      check('la web no consulta paradas para rastrear el recorrido',
        !mainSource.includes('!job.directionKey || trackingServiceActive'))
      check('el servicio manda su recuento a la pantalla',
        mainSource.includes("state.trackingStopsAway[update.jobId] = { stopsAway: update.stopsAway"))
      check('un aviso en pausa no arrastra su última localización',
        mainSource.includes('delete state.trackingStopsAway[id]'))
      check('la notificación de la web también dice a cuántas paradas y por dónde viene',
        mainSource.includes('stopsAway: trackingSummary(job),'))
    }
  }

  section('12 ter · Casilla «Horario» de Inicio: Normal o Especial')

  {
    const holidays = await import(pathToUrl(path.join(build, 'holidays.js')))
    const day = (iso) => new Date(`${iso}T12:00:00`)
    const label = (iso) => holidays.scheduleStateLabel(day(iso), holidays.holidayOn(day(iso)) !== null)
    check('lunes laborable: «Normal»', label('2026-12-14') === 'Normal', label('2026-12-14'))
    check('sábado: «Normal» (el rótulo; el GTFS sigue con su servicio de sábado)',
      label('2026-12-12') === 'Normal', label('2026-12-12'))
    check('domingo: «Especial»', label('2026-12-13') === 'Especial', label('2026-12-13'))
    check('festivo entre semana (8 de diciembre, martes): «Especial»',
      holidays.holidayOn(day('2026-12-08')) !== null && label('2026-12-08') === 'Especial', label('2026-12-08'))
    const viewsSource = await readSource(path.join(projectRoot, 'src', 'views.ts'))
    const heroDay = /function renderHeroDay\(now: Date\): string \{[\s\S]*?\n\}/.exec(viewsSource)?.[0] ?? ''
    const markup = heroDay.slice(heroDay.indexOf('return `'))
    check('la casilla se titula «Horario» y solo dice Normal/Especial (sin «Estado» ni otros detalles del día)',
      heroDay.includes('scheduleStateLabel(now, holidayOn(now) !== null)')
        && markup.includes('<em>Horario</em><strong>${esc(label)}</strong>')
        && !/Estado|Laborable|Sábado|Fin de semana|Diario|holiday\.name|<span>/.test(markup),
      markup)
  }

  section('12 bis · Seguimiento por barrido de paradas (solo datos de la fuente)')

  {
    const feedModule = await import(pathToUrl(path.join(build, 'tracking-feed.js')))
    const { mergeServiceArrival } = feedModule
    const at = Date.UTC(2026, 11, 8, 12, 30, 0)
    const existing = {
      stopId: '196', stopName: 'Avda. de los Maristas', status: 'ok', fetchedAt: at - 30_000, message: null,
      arrivals: [
        { stopId: '196', lineId: '14', minutesUntil: 1, status: 'scheduled', estimatedClock: '13:31', observedAt: at - 30_000 },
        { stopId: '196', lineId: '9', minutesUntil: 6, status: 'scheduled', estimatedClock: '13:36', observedAt: at - 30_000 },
      ],
    }
    const base = { stopId: '196', lineId: '14', arriving: false, at }

    const sinPaso = mergeServiceArrival(existing, { ...base, minutes: -1, status: 'ok' })
    check('«Sin paso previsto» del servicio: la línea no sale como llegada (ni «LLEGANDO»)',
      !sinPaso.arrivals.some((item) => item.lineId === '14') && sinPaso.arrivals.some((item) => item.lineId === '9'),
      JSON.stringify(sinPaso.arrivals))
    const vacia = mergeServiceArrival(existing, { ...base, minutes: -1, status: 'empty' })
    check('parada vacía: sin llegada de la línea',
      !vacia.arrivals.some((item) => item.lineId === '14'))
    for (const status of ['throttled', 'error']) {
      const kept = mergeServiceArrival(existing, { ...base, minutes: -1, status })
      check(`${status}: se conservan las llegadas anteriores y su hora`,
        kept.arrivals.some((item) => item.lineId === '14' && item.minutesUntil === 1) && kept.fetchedAt === existing.fetchedAt)
    }
    const conMinutos = mergeServiceArrival(existing, { ...base, minutes: 5, status: 'ok', line: [{ minutes: 5, arriving: false }, { minutes: 14, arriving: false }] })
    const clock = (minutes) => new Date(at + minutes * 60_000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })
    const line14 = conMinutos.arrivals.filter((item) => item.lineId === '14')
    check('con minutos: llegadas en orden y con su hora',
      line14.length === 2 && line14[0].minutesUntil === 5 && line14[1].minutesUntil === 14
        && line14[0].estimatedClock === clock(5) && conMinutos.arrivals.some((item) => item.lineId === '9'),
      JSON.stringify(line14))
    const llegando = mergeServiceArrival(undefined, { ...base, minutes: 0, arriving: true, status: 'ok' })
    check('llegando: estado «arriving»', llegando.arrivals[0]?.status === 'arriving')
    const mainSource = await readSource(path.join(projectRoot, 'src', 'main.ts'))
    check('el listener del servicio usa la misma regla',
      mainSource.includes('state.feeds[update.stopId] = mergeServiceArrival(state.feeds[update.stopId], update)')
        && !mainSource.includes('minutesUntil: Math.max(0, update.minutes)'))
  }

  {
    const sweep = await import(pathToUrl(path.join(build, 'tracking-sweep.js')))
    const row = (vehicleId, minutes, arriving = false, distanceMeters = minutes * 400) => ({ vehicleId, minutes, arriving, distanceMeters })
    const ok = (...rows) => ({ status: 'ok', rows })
    const empty = { status: 'empty', rows: [] }
    // Sentido de 12 paradas (0..11), tu parada la 8: ventana 2..9.
    const run = async (byIndex, options = {}) => {
      const asked = []
      const result = await sweep.runSweep({
        stopCount: options.stopCount ?? 12,
        targetIndex: options.targetIndex ?? 8,
        skip: options.skip ?? 0,
        strategy: options.strategy ?? 'auto',
        sleep: async () => {},
        fetchStop: async (index) => {
          asked.push(index)
          return byIndex[index] ?? empty
        },
      })
      return { ...result, asked }
    }

    check('orden: la siguiente, la tuya y hacia atrás hasta 6',
      sweep.sweepOrder(12, 8).join() === '9,8,7,6,5,4,3,2'
        && sweep.sweepOrder(12, 2).join() === '3,2,1,0'
        && sweep.sweepOrder(12, 11).join() === '11,10,9,8,7,6,5')
    check('ventana: 6 antes y 1 después (si existen)',
      JSON.stringify(sweep.trackingRange(12, 8)) === '{"first":2,"last":9}'
        && JSON.stringify(sweep.trackingRange(12, 11)) === '{"first":5,"last":11}')

    {
      // El bus V viene a tu parada; la 5 ya no lo espera: está entre la 5 y la 6.
      const r = await run({ 9: ok(row('V', 7)), 8: ok(row('V', 5)), 7: ok(row('V', 3)), 6: ok(row('V', 2)), 5: ok(row('W', 12)) })
      check('por vehículo: entre la última parada que ya no lo espera y la siguiente',
        r.located.placement.kind === 'between' && r.located.placement.index === 5 && r.located.placement.method === 'vehicle',
        JSON.stringify(r.located.placement))
      check('se para al detectarlo y una parada más', r.asked.join() === '9,8,7,6,5', r.asked.join())
      check('stopsAway entre paradas cuenta hasta tu parada', sweep.stopsAwayOf(r.located.placement, 8) === 3)
      const rows = sweep.trackingRows(2, 9, 8, r.located.placement, sweep.matchAfter(r.results.get(9), r.located.placement, r.located.placement.matched[8]))
      check('filas: «pasado» sin metros detrás del bus, metros de la fuente delante',
        rows.filter((item) => item.index <= 5).every((item) => item.state === 'passed' && item.meters === null)
          && rows.find((item) => item.index === 6).meters === 800 && rows.find((item) => item.index === 8).meters === 2000
          && rows.find((item) => item.index === 9).meters === 2800,
        JSON.stringify(rows))
      check('filas: minutos de la fuente en cada parada por delante, ninguno en las pasadas',
        rows.filter((item) => item.index <= 5).every((item) => item.minutes === null)
          && rows.find((item) => item.index === 6).minutes === 2 && rows.find((item) => item.index === 7).minutes === 3
          && rows.find((item) => item.index === 8).minutes === 5,
        JSON.stringify(rows.map((item) => [item.index, item.minutes])))
      {
        // Barrido en curso: solo han respondido la siguiente (9), tu parada (8) y la 7.
        const partial = { 9: r.results.get(9), 8: ok(row('V', 6, false, 1900)), 7: ok(row('V', 4, false, 1200)) }
        const base = sweep.trackingRows(2, 9, 8, null, null)
        const first = sweep.progressRows(base, partial, 8, 2, 9, 0, false)
        check('progresivo, primera vez: lo que ha respondido se enseña ya y el resto queda en carga',
          first.find((item) => item.index === 8).minutes === 6 && first.find((item) => item.index === 7).meters === 1200
            && !first.find((item) => item.index === 7).loading
            && first.filter((item) => item.index <= 6).every((item) => item.loading),
          JSON.stringify(first))
        const later = sweep.progressRows(rows, partial, 8, 2, 9, 0, true)
        check('progresivo con barrido anterior: actualiza lo que llega y deja lo demás como estaba',
          later.find((item) => item.index === 8).minutes === 6 && later.find((item) => item.index === 6).meters === 800
            && later.every((item) => !item.loading),
          JSON.stringify(later))
        check('progresivo sin nada aún: todo en carga la primera vez, nada en carga después',
          sweep.progressRows(base, {}, 8, 2, 9, 0, false).every((item) => item.loading)
            && sweep.progressRows(rows, {}, 8, 2, 9, 0, true).every((item) => !item.loading))
      }
      check('filas: sin dato de la fuente no se ponen minutos',
        sweep.trackingRows(2, 9, 8, null, null).every((item) => item.minutes === null))
      check('icono a media altura entre las dos paradas', sweep.busSlot(r.located.placement, 2) === 7)
    }

    {
      const r = await run({ 9: ok(row('V', 4)), 8: ok(row('V', 3)), 7: ok(row('V', 1)), 6: ok(row('V', 0, true, 90)), 5: empty })
      check('llegando a una parada: el icono va EN la parada',
        r.located.placement.kind === 'at' && r.located.placement.index === 6 && sweep.busSlot(r.located.placement, 2) === 8)
      check('texto igual que la notificación',
        sweep.describePlacement(r.located.placement, 8, (index) => `P${index}`) === 'llegando a P6')
    }

    {
      const r = await run({ 9: ok(row('V', 4)), 8: ok(row('V', 1, true, 120)), 7: ok(row('W', 16)) })
      check('en tu parada', r.located.placement.kind === 'at' && r.located.placement.index === 8
        && sweep.describePlacement(r.located.placement, 8, () => '') === 'en tu parada')
    }

    {
      const all = {}
      for (let index = 2; index <= 9; index += 1) all[index] = ok(row('V', 30 - index))
      const r = await run(all)
      check('si las 6 anteriores lo esperan: más lejos de 6 paradas, sin seguir buscando',
        r.located.placement.kind === 'beyond' && r.asked.length === 8
          && sweep.describePlacement(r.located.placement, 8, () => '') === 'más lejos de 6 paradas')
      const head = await run({ 3: ok(row('V', 9)), 2: ok(row('V', 7)), 1: ok(row('V', 5)), 0: ok(row('V', 4, false, 30)) }, { targetIndex: 2 })
      check('cerca de la cabecera: «sin salir de cabecera»',
        head.located.placement.kind === 'beyond'
          && sweep.describePlacement(head.located.placement, 2, () => '') === 'sin salir de cabecera')
    }

    {
      // «A N paradas»: solo lo que sitúa el barrido, nada extrapolado.
      const count = sweep.describeStopsCount
      check('paradas: «a 3 paradas», «a 1 parada», «en tu parada»',
        count('between', 3, 8) === 'a 3 paradas' && count('at', 1, 8) === 'a 1 parada'
          && count('between', 1, 8) === 'a 1 parada' && count('at', 0, 8) === 'en tu parada')
      check('paradas: más lejos de las 6 miradas, y nada cerca de la cabecera',
        count('beyond', null, 8) === 'más lejos de 6 paradas' && count('beyond', null, 2) === '')
      check('paradas: sin colocación, ya pasado o sin índice no se cuenta nada',
        count('unknown', null, 8) === '' && count('at', null, 8) === '' && count('at', -1, 8) === ''
          && count('between', 0, 8) === '')
      const r = await run({ 9: ok(row('V', 7)), 8: ok(row('V', 5)), 7: ok(row('V', 3)), 6: ok(row('V', 2)), 5: ok(row('W', 12)) })
      const p = r.located.placement
      const name = (index) => `P${index}`
      check('paradas del barrido real: entre P5 y P6 está a 3 paradas',
        count(p.kind, 8 - p.index, 8) === 'a 3 paradas'
          && sweep.stopsSummary(count(p.kind, 8 - p.index, 8), sweep.describePlacement(p, 8, name)) === 'a 3 paradas')
      check('resumen: solo el número de paradas, nunca nombres de parada',
        sweep.stopsSummary('en tu parada', 'en tu parada') === 'en tu parada'
          && sweep.stopsSummary('más lejos de 6 paradas', 'más lejos de 6 paradas') === 'más lejos de 6 paradas'
          && sweep.stopsSummary('a 1 parada', 'llegando a P7') === 'a 1 parada'
          && sweep.stopsSummary('', 'sin salir de cabecera') === 'sin salir de cabecera'
          && sweep.stopsSummary('', 'entre P5 y P6') === ''
          && sweep.stopsSummary('', 'llegando a P7') === ''
          && sweep.stopsSummary('a 2 paradas', '') === 'a 2 paradas')

      // Paridad web ↔ Java: se ejecutan las DOS implementaciones con los mismos
      // casos. Las funciones de Java se copian tal cual del servicio a un
      // programa suelto (java 11+ ejecuta un .java sin compilar aparte).
      const cases = [
        ['at', 0, 8], ['at', 1, 8], ['at', 4, 8], ['between', 1, 8], ['between', 3, 8], ['between', 6, 8],
        ['between', 0, 8], ['at', -1, 8], ['beyond', -1, 8], ['beyond', -1, 6], ['beyond', -1, 5], ['unknown', -1, 8],
      ]
      const joins = [['a 3 paradas', 'entre P5 y P6'], ['en tu parada', 'en tu parada'], ['', 'sin salir de cabecera'],
        ['más lejos de 6 paradas', 'más lejos de 6 paradas'], ['a 1 parada', 'llegando a P7'], ['a 2 paradas', ''], ['', 'entre P5 y P6'], ['', 'llegando a P7'], ['', 'ya ha pasado'], ['', '']]
      const web = [
        ...cases.map(([kind, offset, before]) => count(kind, offset < 0 && kind !== 'at' && kind !== 'between' ? null : offset, before)),
        ...joins.map(([c, w]) => sweep.stopsSummary(c, w)),
      ]
      const service = await readSource(path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas', 'salbus', 'BusTrackingService.java'))
      const extract = (signature) => {
        const start = service.indexOf(signature)
        if (start < 0) return ''
        let depth = 0
        for (let i = service.indexOf('{', start); i < service.length; i += 1) {
          if (service[i] === '{') depth += 1
          if (service[i] === '}' && (depth -= 1) === 0) return service.slice(start, i + 1)
        }
        return ''
      }
      const countJava = extract('static String stopsCountText(String kind, int offset, int stopsBefore)')
      const joinJava = extract('static String stopsSummary(String count, String where)')
      const windowJava = /private static final int ROUTE_WINDOW_STOPS = \d+;/.exec(service)?.[0] ?? ''
      check('el servicio nativo escribe las paradas con la misma regla',
        countJava !== '' && joinJava !== '' && windowJava !== ''
          && service.includes('stopsSummary(stopsCountText(placeKind, placeOffset, route.length), whereText(now))')
          && service.includes('String where = job.summaryText(System.currentTimeMillis());'))
      const javaHome = process.env.JAVA_HOME
      const javaBin = javaHome ? path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : 'java'
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'salbus-parity-'))
      const program = [
        'public class Parity {',
        `  ${windowJava}`,
        `  ${countJava}`,
        `  ${joinJava}`,
        '  public static void main(String[] args) throws Exception {',
        '    java.io.PrintStream out = new java.io.PrintStream(System.out, true, "UTF-8");',
        ...cases.map(([kind, offset, before]) => `    out.println(stopsCountText("${kind}", ${offset}, ${before}));`),
        ...joins.map(([c, w]) => `    out.println(stopsSummary("${c}", "${w}"));`),
        '  }',
        '}',
      ].join('\n')
      const file = path.join(dir, 'Parity.java')
      await fs.writeFile(file, program, 'utf8')
      try {
        // `run` aquí es el barrido de prueba: el de procesos se pide aparte.
        const { stdout } = await promisify(execFile)(javaBin, ['-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', file], { encoding: 'utf8', timeout: 60_000 })
        const java = stdout.replace(/\r\n/g, '\n').split('\n').slice(0, web.length)
        check('paridad web ↔ Java: «a N paradas» y la línea completa son idénticas',
          JSON.stringify(java) === JSON.stringify(web),
          `web ${JSON.stringify(web)} · java ${JSON.stringify(java)}`)
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          console.log('  --   paridad web ↔ Java: sin java en este equipo, se omite la ejecución')
        } else {
          check('paridad web ↔ Java: el programa de Java se ejecuta', false, String(error?.message ?? error))
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true })
      }

      // La tarjeta de Inicio pone las paradas delante y entera; lo demás cede.
      const viewsSource = await readSource(path.join(projectRoot, 'src', 'views.ts'))
      const styleSource = await readSource(path.join(projectRoot, 'src', 'style.css'))
      // Diseño A elegido por Iván (2026-12-08): minutos solos arriba a la
      // derecha, pastillas de una línea y acciones en la barra inferior.
      const banner = /function renderTrackingBanner\(tracking: TrackingJob\): string \{[\s\S]*?\n\}/.exec(viewsSource)?.[0] ?? ''
      check('tarjeta de Inicio: «A N paradas» en pastilla delante de la distancia, sin nombres de parada',
        banner.indexOf('trk-pill is-count') >= 0 && banner.indexOf('trk-pill is-count') < banner.indexOf('<span class="trk-pill">')
          && banner.includes("placed ? stopsSummary(live.count, live.where) : ''")
          && !banner.includes('live.where)}') && !/\.trk-pill \{[^}]*text-overflow/.test(styleSource)
          && /\.trk-pill \{[^}]*white-space: nowrap/.test(styleSource)
          && /\.trk-banner-pills \{[^}]*flex-wrap: wrap/.test(styleSource),
        banner)
      check('tarjeta de Inicio: minutos solos en la cabecera y acciones de 44 px en la barra inferior',
        banner.indexOf('trk-banner-eta') < banner.indexOf('trk-banner-bar')
          && banner.indexOf('trk-banner-bar') < banner.indexOf('renderSkipButton(tracking)')
          && banner.indexOf('trk-banner-bar') < banner.indexOf('data-action="stop-tracking"')
          && banner.includes('aria-label="Cerrar el seguimiento"')
          && /\.trk-banner-bar \.mini-btn \{\n  width: 44px;\n  height: 44px;/.test(styleSource)
          && /\.trk-banner-more \{[^}]*min-height: 44px/.test(styleSource)
          && /\.trk-banner-dir \{[^}]*overflow-wrap: anywhere/.test(styleSource)
          && !/\.trk-banner-dir \{[^}]*ellipsis/.test(styleSource))
    }

    {
      // Caso real (línea 5, parada 314, 2026-12-08): la fuente seguía listando
      // el bus en la parada 136 con -106 m; el GPS lo tenía en la 137.
      const r = await run({ 9: ok(row('189', 2, false, 941)), 8: ok(row('189', 1, false, 616)), 7: ok(row('189', 0, true, 251)),
        6: ok(row('189', 0, true, 64)), 5: ok(row('189', 0, true, -106)), 4: empty })
      check('distancia negativa: esa parada ya la ha pasado aunque la fuente lo liste',
        r.located.placement.kind === 'at' && r.located.placement.index === 6 && r.asked.join() === '9,8,7,6,5',
        JSON.stringify(r.located.placement))
      const parado = await run({ 9: ok(row('190', 4, false, 1089)), 8: ok(row('190', 0, true, -19)), 7: empty })
      check('unos metros negativos son el GPS de un bus parado en la parada',
        parado.located.placement.kind === 'at' && parado.located.placement.index === 8)
      const pasado = await run({ 9: ok(row('V', 1, true, 150), row('W', 12)), 8: ok(row('V', 0, true, -80), row('W', 10)), 7: ok(row('W', 8)), 6: ok(row('W', 6)), 5: ok(row('X', 30)) })
      check('el que acaba de pasar tu parada no es el seguido: se sigue al siguiente',
        pasado.located.placement.vehicleId === 'W' && pasado.located.placement.kind === 'between' && pasado.located.placement.index === 5,
        JSON.stringify(pasado.located.placement))
      const parser = await import(pathToUrl(path.join(build, 'arrival-parser.js')))
      const feed = parser.parseStopFeed('136', JSON.stringify({ data: [{ lineCode: '5', distance: '-106', expectedArrival: new Date(Date.now() + 10_000).toISOString(), vehicleId: '189' }] }))
      const rows = sweep.rowsFromArrivals(feed.arrivals, '5')
      check('el parser conserva la distancia negativa solo para el seguimiento',
        feed.arrivals[0]?.distanceMeters === undefined && feed.arrivals[0]?.pastStopMeters === 106 && rows[0]?.distanceMeters === -106,
        JSON.stringify(feed.arrivals[0]))
      const service = await readSource(path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas', 'salbus', 'BusTrackingService.java'))
      const client = await readSource(path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas', 'salbus', 'ArrivalsClient.java'))
      check('el servicio usa el mismo umbral de «ya pasada» y lee el signo',
        new RegExp(`PASSED_METERS = ${sweep.PASSED_METERS};`).test(service)
          && service.includes('for (ArrivalsClient.Arrival row : comingRows(rows))')
          && client.includes('return negative ? -meters : meters;'))
    }

    {
      // Sin número de vehículo: se reconoce por los tiempos.
      const r = await run({ 9: ok(row(null, 7)), 8: ok(row(null, 5)), 7: ok(row(null, 3)), 6: ok(row(null, 1, true, 100)), 5: ok(row(null, 11)) })
      check('sin vehicleId: por tiempos (el salto de minutos delata la parada ya pasada)',
        r.located.placement.method === 'time' && r.located.placement.kind === 'at' && r.located.placement.index === 6,
        JSON.stringify(r.located.placement))
    }

    {
      // Dos buses seguidos de la línea: V (el tuyo) y W detrás.
      const r = await run({ 9: ok(row('V', 7), row('W', 17)), 8: ok(row('V', 5), row('W', 15)), 7: ok(row('V', 3), row('W', 13)), 6: ok(row('W', 11)) })
      check('dos buses seguidos: no confunde al de detrás',
        r.located.placement.kind === 'between' && r.located.placement.index === 6)
      const second = await run({ 9: ok(row('V', 7), row('W', 17)), 8: ok(row('V', 5), row('W', 15)), 7: ok(row('V', 3), row('W', 13)), 6: ok(row('W', 11)), 5: ok(row('W', 9)), 4: ok(row('W', 7)), 3: ok(row('W', 5)), 2: ok(row('W', 3)) }, { skip: 1 })
      check('«Saltar»: sigue al segundo por su vehículo', second.located.placement.kind === 'beyond' && second.located.placement.vehicleId === 'W')
    }

    {
      const r = await run({ 9: ok(row('V', 7)), 8: ok(row('V', 5)), 7: { status: 'throttled', rows: [] }, 6: ok(row('V', 1)) })
      check('un 429 corta el barrido y no se afirma nada', r.located.placement.kind === 'unknown' && r.asked.join() === '9,8,7')
      const first = await run({ 9: { status: 'throttled', rows: [] } })
      check('un 429 en la primera petición corta todo', first.asked.join() === '9' && first.located.placement.reason === 'cut')
      const none = await run({ 9: ok(row('V', 3)), 8: empty })
      check('sin paso previsto en tu parada: dos peticiones y nada que situar',
        none.located.placement.reason === 'no-bus' && none.asked.join() === '9,8')
    }

    {
      const results = { 8: ok(row('V', 5)), 7: ok(row('V', 3)), 6: ok(row('X', 30)) }
      const agree = sweep.placementFrom(results, 12, 8, 0, { kind: 'between', offset: 2 })
      const native = sweep.placementFrom(results, 12, 8, 0, { kind: 'at', offset: 1 })
      check('la pestaña usa la colocación del servicio (la de la notificación)',
        agree.kind === 'between' && agree.index === 6 && native.kind === 'at' && native.index === 7 && native.matched[7]?.minutes === 3)
      const rows = sweep.rowsFromArrivals([
        { lineId: '14', minutesUntil: 4, status: 'scheduled', distanceMeters: 900, vehicleId: '179' },
        { lineId: '9', minutesUntil: 2, status: 'arriving' },
        { lineId: '14', minutesUntil: 1, status: 'arriving' },
      ], '14')
      check('filas a partir de las llegadas de la app',
        rows.length === 2 && rows[0].arriving && rows[0].vehicleId === null && rows[1].vehicleId === '179' && rows[1].distanceMeters === 900)
    }

    const viewsSource = await readSource(path.join(projectRoot, 'src', 'views.ts'))
    const styleSource = await readSource(path.join(projectRoot, 'src', 'style.css'))
    check('un solo icono que se desplaza con transform y respeta movimiento reducido',
      viewsSource.includes('data-key="trk-bus" data-morph="skip"')
        && /\.trk-bus-float \{[\s\S]{0,300}transition: transform/.test(styleSource)
        && /prefers-reduced-motion: reduce\)[\s\S]{0,400}\.trk-bus-float \{ transition: opacity/.test(styleSource))
    check('cada parada pinta los minutos de la fuente bajo la distancia, sin cortarse',
      viewsSource.includes('<span class="trk-eta" data-key="e-') && viewsSource.includes('function trackingRowEta(')
        && /\.trk-eta \{[\s\S]{0,200}font-size/.test(styleSource)
        && /\.trk-dist \{[\s\S]{0,300}white-space: nowrap/.test(styleSource))
    check('cada dato entra con animación de transform/opacity y no se re-anima si no cambia',
      viewsSource.includes('data-key="v-${esc(text)}"')
        && /@keyframes trk-val-in \{\s*from \{ opacity: 0; transform: translateY/.test(styleSource)
        && /prefers-reduced-motion: reduce\)[\s\S]{0,900}\.trk-val, \.trk-eta \{ animation: trk-fade/.test(styleSource))
    check('primera vez: barras de carga en lugar de datos, sin animar propiedades de layout',
      viewsSource.includes('class="trk-skel"') && /\.trk-skel::after \{[\s\S]{0,300}transform: translateX/.test(styleSource))
    check('pie del panel: pastillas breves (estado, antigüedad, autobús) que pueden repartirse en filas',
      viewsSource.includes('trk-foot-pill is-live') && viewsSource.includes('Bus #')
        && /\.trk-foot \{[\s\S]{0,200}flex-wrap: wrap/.test(styleSource)
        && /\.trk-foot-pill \{[\s\S]{0,400}white-space: nowrap/.test(styleSource))
  }

  section('13 · Widget de accesos directos')

  {
    const androidJava = (file) => path.join(
      projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas', 'salbus', file)

    const widgetJava = await readSource(androidJava('ShortcutWidget.java'))
    const storeJava = await readSource(androidJava('ShortcutStore.java'))
    const pluginJava = await readSource(androidJava('WidgetPlugin.java'))
    const widgetInfo = await readSource(
      path.join(projectRoot, 'android', 'app', 'src', 'main', 'res', 'xml',
        'widget_shortcuts_info.xml'),
    )
    const widgetTs = await readSource(
      path.join(projectRoot, 'src', 'services', 'widget.ts'))
    const appManifest = await readSource(
      path.join(projectRoot, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'))
    const main = await readSource(path.join(projectRoot, 'src', 'main.ts'))

    const number = (source, pattern) => Number(pattern.exec(source)?.[1] ?? -1)

    check('el widget de accesos y su selector están declarados en el manifiesto',
      appManifest.includes('android:name=".ShortcutWidget"')
        && appManifest.includes('@xml/widget_shortcuts_info')
        && appManifest.includes('android:name=".ShortcutPickerActivity"')
        && appManifest.includes('android.appwidget.action.APPWIDGET_CONFIGURE'))

    check('el widget de paradas favoritas anterior ya no existe',
      !appManifest.includes('FavouritesWidget'))

    check('el widget se puede redimensionar a lo ancho y a lo alto',
      /resizeMode="horizontal\|vertical"/.test(widgetInfo))

    check('los accesos se añaden desde el propio widget y se pueden editar',
      /widgetFeatures="[^"]*reconfigurable/.test(widgetInfo)
        && /widgetFeatures="[^"]*configuration_optional/.test(widgetInfo))

    check('web y widget cuentan los mismos huecos como máximo',
      number(widgetTs, /WIDGET_MAX_SLOTS = (\d+)/) === number(storeJava, /MAX_SLOTS = (\d+)/)
        && number(storeJava, /MAX_SLOTS = (\d+)/) === 4)

    // Un hueco por celda de ancho: 2 en 2x1, 3 en 3x1 y 4 en 4x1 o 4x2.
    const cell = number(widgetJava, /CELL_DP = (\d+)/)
    const slotsFor = (w) => Math.max(2, Math.min(4, Math.round((w + 30) / cell)))
    check('cada celda de ancho añade un acceso (2 a 4)',
      slotsFor(110) === 2 && slotsFor(180) === 3 && slotsFor(250) === 4 && slotsFor(600) === 4
        && slotsFor(2 * 90) <= 3 && slotsFor(4 * 90) === 4,
      `110dp ${slotsFor(110)} · 180dp ${slotsFor(180)} · 250dp ${slotsFor(250)}`)

    check('cada hueco abre el suyo',
      widgetJava.includes('widgetId * 20 + slot') && widgetJava.includes('widgetId * 20 + 10 + slot'))

    check('el acceso lleva parada, línea y sentido hasta la web',
      pluginJava.includes('shortcut.put("directionKey"') && widgetTs.includes('Widget.pendingShortcut()'))

    check('tocar un acceso empieza a seguir el bus y lleva a Seguir',
      /async function openWidgetShortcut[\s\S]{0,1600}?createTracking\(shortcut\.stopId, shortcut\.lineId/.test(main)
        && /async function openWidgetShortcut[\s\S]{0,1800}?goToTab\('seguimiento'\)/.test(main))

    const favouriteWrites = main.split('persistFavourites()').slice(1)
    check('guardar, quitar, renombrar y reordenar una parada repintan el widget',
      favouriteWrites.filter((tail) => tail.slice(0, 140).includes('refreshWidget()')).length === 4,
      `${favouriteWrites.length} escrituras de favoritas`)

    check('el arranque deja el widget al día',
      /dropStaleFavourites\(\)[\s\S]{0,400}?refreshWidget\(\)/.test(main))

    check('el toque en el widget se recoge al abrir y al volver a la app',
      (main.match(/void checkWidgetTap\(\)/g) ?? []).length >= 2)
    check('el acceso tocado se atiende una sola vez',
      main.includes('pendingWidgetShortcut = null') && pluginJava.includes('pending = null'))
  }

  section('14 · Cortes de tráfico del Ayuntamiento')

  {
    const cutsApi = await import(pathToUrl(path.join(build, 'traffic-cuts.js')))
    const {
      parseCutDate, parseTrafficCuts, datedCut, relevantCuts, lineImpacts, decodeLineShapes,
      formatCutName, readCachedCuts, writeCachedCuts,
      parseHttpDate, headerValue, sourceModifiedFromHeaders, sourceAgeDays, isSourceStale, STALE_SOURCE_DAYS,
      laterCuts, formatLongDay, formatShortDay, describeCutDates, cutStatusLabel, untilLabel, sourceAgeLabel,
      describeSourceUpdate, alertCuts, ALERT_SOON_DAYS,
    } = cutsApi

    const sampleText = await fs.readFile(
      path.join(projectRoot, 'tools', 'fixtures', 'cortes-trafico-muestra.geojson'), 'utf8')
    const sample = parseTrafficCuts(sampleText)

    // Las fechas se construyen con el constructor local: el día civil es el del
    // dispositivo, así que la prueba no puede depender de la zona horaria.
    const day = (y, m, d, h = 12) => new Date(y, m - 1, d, h, 30)

    // --- Fechas dd/MM/yyyy ---------------------------------------------
    check('lee una fecha dd/MM/yyyy', parseCutDate('14/07/2026') === '2026-07-14')
    check('admite día y mes sin cero', parseCutDate('1/9/2026') === '2026-09-01')
    check('rechaza un día que no existe', parseCutDate('31/02/2026') === null && parseCutDate('29/02/2026') === null)
    check('acepta el 29 de febrero bisiesto', parseCutDate('29/02/2028') === '2028-02-29')
    check('rechaza formatos desconocidos y vacíos',
      parseCutDate('14 de julio de 2026') === null && parseCutDate('') === null
        && parseCutDate(undefined) === null && parseCutDate('14/07/26') === null)

    // --- Parseo de la muestra real -------------------------------------
    check('la muestra trae tres cortes', sample.length === 3, String(sample.length))
    check('lee id, nombre y fechas',
      sample[0].id === '1' && sample[0].name === 'VAZQUEZ CORONADO'
        && sample[0].start === '2026-07-14' && sample[0].end === '2026-09-01',
      JSON.stringify(sample[0]))
    check('las coordenadas quedan como [lat, lon]',
      sample[0].parts[0][0][0] === 40.9679111 && sample[0].parts[0][0][1] === -5.6626493
        && sample[0].parts[0].length === 3)
    check('conserva la geometría que va y vuelve sobre sí misma', sample[1].parts[0].length === 9)

    check('salta un elemento sin fechas reales sin tirar los demás', (() => {
      const body = JSON.stringify({
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', properties: { ID: '1', Name: 'A', fecha_inicio: '31/02/2026', fecha_fin: '01/03/2026' },
            geometry: { type: 'LineString', coordinates: [[-5.66, 40.97, 0], [-5.65, 40.97, 0]] } },
          { type: 'Feature', properties: { ID: '2', Name: 'B', fecha_inicio: '10/03/2026', fecha_fin: '01/03/2026' },
            geometry: { type: 'LineString', coordinates: [[-5.66, 40.97, 0], [-5.65, 40.97, 0]] } },
          { type: 'Feature', properties: { ID: '3', Name: 'C', fecha_inicio: '01/03/2026', fecha_fin: '02/03/2026' },
            geometry: null },
          { type: 'Feature', properties: { ID: '4', Name: ' D  E ', fecha_inicio: '01/03/2026', fecha_fin: '02/03/2026' },
            geometry: { type: 'MultiLineString', coordinates: [[[-5.66, 40.97], [-5.65, 40.97]], [[-5.64, 40.97], [-5.63, 40.97]]] } },
        ],
      })
      const parsed = parseTrafficCuts(`﻿${body}`)
      return parsed.length === 1 && parsed[0].id === '4' && parsed[0].name === 'D E' && parsed[0].parts.length === 2
    })())
    check('un documento que no es un FeatureCollection falla y no se toma por «sin cortes»', (() => {
      try {
        parseTrafficCuts('<html>Cloudflare</html>')
        return false
      } catch {
        try {
          parseTrafficCuts('{"type":"Other"}')
          return false
        } catch {
          return true
        }
      }
    })())
    check('un FeatureCollection vacío es un resultado válido', parseTrafficCuts('{"type":"FeatureCollection","features":[]}').length === 0)

    // Formatos de fecha que la fuente podría adoptar; siempre con día real.
    check('fecha: yyyy-MM-dd', parseCutDate('2026-07-14') === '2026-07-14')
    check('fecha: dd-MM-yyyy', parseCutDate('14-07-2026') === '2026-07-14' && parseCutDate('4-7-2026') === '2026-07-04')
    check('fecha: dd/MM/yyyy con hora, que se ignora',
      parseCutDate('14/07/2026 08:30') === '2026-07-14' && parseCutDate('14/07/2026 23:59:59') === '2026-07-14')
    check('fecha: ISO con hora', parseCutDate('2026-07-14T00:00:00') === '2026-07-14')
    check('fecha: sigue valiendo dd/MM/yyyy', parseCutDate(' 01/03/2026 ') === '2026-03-01')
    check('fecha: los días imposibles se rechazan en todos los formatos',
      parseCutDate('2026-02-31') === null && parseCutDate('31-02-2026') === null
        && parseCutDate('31/02/2026 10:00') === null && parseCutDate('2026-13-01') === null)
    check('fecha: basura, hora sola o año de dos cifras no valen',
      parseCutDate('10:30') === null && parseCutDate('14/07/26') === null && parseCutDate('ayer') === null
        && parseCutDate('') === null && parseCutDate(null) === null && parseCutDate('14/07/2026 25') === null)

    const featureWith = (start, end) => ({
      type: 'Feature',
      properties: { ID: '1', Name: 'A', fecha_inicio: start, fecha_fin: end },
      geometry: { type: 'LineString', coordinates: [[-5.66, 40.97, 0], [-5.65, 40.97, 0]] },
    })
    check('un documento con las fechas en otro formato válido se lee entero', (() => {
      const parsed = parseTrafficCuts(JSON.stringify({
        type: 'FeatureCollection', features: [featureWith('2026-03-01', '2026-03-05'), featureWith('02-03-2026 00:00', '04-03-2026 23:59')],
      }))
      return parsed.length === 2 && parsed[1].start === '2026-03-02' && parsed[1].end === '2026-03-04'
    })())
    check('con elementos pero ninguno legible lanza (no se toma por «sin cortes»)', (() => {
      const unreadable = (features) => {
        try {
          parseTrafficCuts(JSON.stringify({ type: 'FeatureCollection', features }))
          return false
        } catch {
          return true
        }
      }
      return unreadable([featureWith('1 de marzo', '5 de marzo'), featureWith('', '')])
        && unreadable([{ type: 'Feature', properties: {}, geometry: null }])
        && unreadable([featureWith('10/03/2026', '01/03/2026')])
    })())
    check('con un elemento legible entre ilegibles no lanza',
      parseTrafficCuts(JSON.stringify({
        type: 'FeatureCollection', features: [featureWith('mal', 'mal'), featureWith('01/03/2026', '02/03/2026')],
      })).length === 1)
    {
      const cutsSource = await readSource(path.join(projectRoot, 'src', 'services', 'traffic-cuts.ts'))
      check('traffic-cuts: el fetch del navegador tiene tiempo máximo y hay un reintento ante red o 5xx',
        /AbortController/.test(cutsSource) && /FETCH_TIMEOUT_MS = 15_000/.test(cutsSource)
          && /RETRY_DELAY_MS = 2_000/.test(cutsSource) && /error\.status >= 500/.test(cutsSource))
      const viewSource = await readSource(path.join(projectRoot, 'src', 'traffic-view.ts'))
      // Ante un error no se tocan ni los cortes ni la fecha de la fuente: se
      // sigue enseñando la última caché buena, con su aviso de fuente parada.
      const catchBody = /\} catch \{([\s\S]*?)\} finally/.exec(viewSource)?.[1] ?? ''
      check('traffic-view: un error de descarga conserva la caché y su aviso de fuente antigua',
        catchBody.includes("phase = 'error'") && !/\b(cuts|fetchedAt|sourceModified)\s*=(?!=)|writeCachedCuts/.test(catchBody)
          && /isSourceStale\(sourceModified/.test(viewSource))

      // El cliente nativo de llegadas (aviso en segundo plano): no se puede
      // ejecutar aquí, así que se vigila su código. `java.time` no vale (minSdk 24).
      const arrivalsJava = await readSource(
        path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas', 'salbus', 'ArrivalsClient.java'))
      const instantBody = /static long parseInstant\([\s\S]*?\n    \}\n/.exec(arrivalsJava)?.[0] ?? ''
      check('Java parseInstant: acepta fracciones, segundos opcionales, Z y +hh:mm / +hhmm',
        /\(\?:\[\.,\]\(\\\\d\+\)\)\?/.test(arrivalsJava) && /\(\?::\(\\\\d\{2\}\)\)\?/.test(arrivalsJava)
          && /Z\|\[\+-\]\\\\d\{2\}\(\?::\?\\\\d\{2\}\)\?/.test(arrivalsJava))
      check('Java parseInstant: suma los milisegundos de la fracción (3 primeros dígitos, como la web)',
        /String fraction = matcher\.group\(5\);/.test(instantBody)
          && /fraction\.substring\(0, 3\)/.test(instantBody) && /\(fraction \+ "00"\)\.substring\(0, 3\)/.test(instantBody)
          && /String offset = matcher\.group\(6\);/.test(instantBody)
          && /return format\.parse\(local\)\.getTime\(\) \+ millis;/.test(instantBody))
      check('Java parseInstant: sin huso usa Europe/Madrid y no la zona del dispositivo',
        /SOURCE_TIME_ZONE = "Europe\/Madrid"/.test(arrivalsJava) && /setTimeZone\(zone\)/.test(instantBody)
          && /TimeZone\.getTimeZone\(SOURCE_TIME_ZONE\)/.test(instantBody))
      check('Java: sin java.time (minSdk 24)', !/import java\.time|java\.time\./.test(arrivalsJava.replace(/\/\*[\s\S]*?\*\//g, '')))
      check('Java: un único reintento ante red o 5xx de pasarela, nunca ante 429, 403 ni el muro',
        /Thread\.sleep\(RETRY_DELAY_MS\)/.test(arrivalsJava) && /RETRY_DELAY_MS = 1500/.test(arrivalsJava)
          && /code == 500 \|\| code == 502 \|\| code == 503 \|\| code == 504/.test(arrivalsJava)
          && /catch \(IOException error\)/.test(arrivalsJava)
          && !/code == 429[^\n]*retryable|code == 403[^\n]*retryable/.test(arrivalsJava)
          && (arrivalsJava.match(/fetchOnce\(stopId\)/g) ?? []).length === 2)
      check('Java: descarta horas a más de 6 h o pasadas hace más de 30 min, y limita el cuerpo a 2 MB',
        /MAX_FUTURE_MS = 6L \* 60 \* 60_000/.test(arrivalsJava) && /MAX_PAST_MS = 30L \* 60_000/.test(arrivalsJava)
          && /expectedAt - observedAt > MAX_FUTURE_MS \|\| observedAt - expectedAt > MAX_PAST_MS/.test(arrivalsJava)
          && /MAX_BODY_BYTES = 2 \* 1024 \* 1024/.test(arrivalsJava))
    }

    // --- Activos / próximos / terminados -------------------------------
    const [vazquez, sanFelipe, libreros] = sample
    check('el primer día del corte ya está activo', datedCut(vazquez, day(2026, 7, 14, 0)).status === 'active')
    check('el último día cuenta entero (hasta las 23:59)',
      datedCut(vazquez, day(2026, 9, 1, 23)).status === 'active' && datedCut(vazquez, day(2026, 9, 1, 23)).daysLeft === 1)
    check('al día siguiente del fin ya ha terminado', datedCut(vazquez, day(2026, 9, 2, 0)).status === 'past')
    check('el día antes de empezar es próximo',
      datedCut(sanFelipe, day(2026, 7, 26)).status === 'upcoming' && datedCut(sanFelipe, day(2026, 7, 26)).daysToStart === 1)
    check('a 7 días todavía es próximo', datedCut(sanFelipe, day(2026, 7, 20)).status === 'upcoming')
    check('a 8 días es posterior y no se enseña', datedCut(sanFelipe, day(2026, 7, 19)).status === 'later')
    check('los días que quedan se cuentan con hoy', datedCut(vazquez, day(2026, 8, 31)).daysLeft === 2)

    {
      const onJuly20 = relevantCuts(sample, day(2026, 7, 20))
      check('relevantes: activo primero, luego próximo, sin los lejanos',
        onJuly20.map((item) => `${item.cut.id}:${item.status}`).join() === '1:active,2:upcoming',
        onJuly20.map((item) => `${item.cut.id}:${item.status}`).join())
      check('hoy (2026-10-15) ninguno de los tres cortes de la muestra es relevante',
        relevantCuts(sample, day(2026, 10, 15)).length === 0)
      check('el orden de los activos es por fecha de fin', (() => {
        const copy = (id, end) => ({ ...vazquez, id, end })
        const order = relevantCuts([copy('x', '2026-09-20'), copy('y', '2026-08-30'), copy('z', '2026-09-05')], day(2026, 8, 1))
        return order.map((item) => item.cut.id).join() === 'y,z,x'
      })())
    }

    // --- Caché en localStorage -----------------------------------------
    {
      const store = new Map()
      const previousWindow = globalThis.window

      globalThis.window = undefined
      check('sin almacenamiento disponible la caché no lanza', readCachedCuts() === null
        && writeCachedCuts(sample, 1) === undefined)

      globalThis.window = {
        localStorage: {
          getItem: (key) => store.get(key) ?? null,
          setItem: (key, value) => { store.set(key, value) },
          removeItem: (key) => { store.delete(key) },
        },
      }

      check('sin nada guardado no hay caché', readCachedCuts() === null)
      writeCachedCuts(sample, 1234, day(2026, 8, 15))
      const cached = readCachedCuts()
      check('guarda y recupera el último resultado bueno',
        cached !== null && cached.fetchedAt === 1234 && cached.cuts.length === 3
          && cached.cuts[2].parts[0].length === 2)
      writeCachedCuts(sample, 5678, day(2026, 10, 15))
      check('no guarda los cortes que ya terminaron',
        readCachedCuts().cuts.map((cut) => cut.id).join() === '5', JSON.stringify(readCachedCuts().cuts.map((cut) => cut.id)))
      store.set('salbus.trafficCuts', '{esto no es json')
      check('una caché corrupta se ignora', readCachedCuts() === null)
      store.set('salbus.trafficCuts', JSON.stringify({ v: 9, fetchedAt: 1, cuts: [] }))
      check('una caché de otra versión se ignora', readCachedCuts() === null)

      // Caché v1 (anterior a la fecha de la fuente): se lee sin romper y sin fecha.
      store.set('salbus.trafficCuts', JSON.stringify({ v: 1, fetchedAt: 4321, cuts: sample }))
      const legacy = readCachedCuts()
      check('una caché v1 antigua se sigue leyendo, sin fecha de fuente',
        legacy !== null && legacy.fetchedAt === 4321 && legacy.sourceModified === null && legacy.cuts.length === 3)
      store.set('salbus.trafficCuts', JSON.stringify({ v: 1, fetchedAt: 4321, sourceModified: 99, cuts: [] }))
      check('una v1 no hace caso de un sourceModified que no le toca', readCachedCuts().sourceModified === null)

      // Caché v2: guarda y devuelve la fecha de la fuente.
      const modified = Date.UTC(2026, 9, 9, 7, 28, 0)
      writeCachedCuts(sample, 8765, day(2026, 8, 15), modified)
      check('guarda y recupera la fecha de la fuente',
        readCachedCuts().sourceModified === modified && JSON.parse(store.get('salbus.trafficCuts')).v === 2)
      writeCachedCuts(sample, 8766, day(2026, 8, 15))
      check('sin fecha de fuente la caché la deja en null', readCachedCuts().sourceModified === null)
      store.set('salbus.trafficCuts', JSON.stringify({ v: 2, fetchedAt: 1, sourceModified: 'ayer', cuts: [] }))
      check('una fecha de fuente corrupta en la v2 se descarta sin tirar la caché',
        readCachedCuts() !== null && readCachedCuts().sourceModified === null)
      const raro = (id, start, end) => ({ id, name: id, start, end, parts: [] })
      store.set('salbus.trafficCuts', JSON.stringify({ v: 2, fetchedAt: 1, cuts: [
        raro('ok', '2026-10-01', '2026-10-02'), raro('basura', 'ayer', 'mañana'), raro('mes13', '2026-13-01', '2026-13-02'),
        raro('31feb', '2026-02-31', '2026-03-01'), raro('al-reves', '2026-10-05', '2026-10-01'),
      ] }))
      check('la caché descarta cortes con fechas imposibles o al revés',
        readCachedCuts().cuts.map((cut) => cut.id).join() === 'ok', readCachedCuts().cuts.map((cut) => cut.id).join())

      globalThis.window = previousWindow
    }

    // --- Fecha de la fuente (Last-Modified) ----------------------------
    {
      const expected = Date.UTC(2026, 9, 9, 7, 28, 0)
      check('lee un Last-Modified válido', parseHttpDate('Fri, 09 Oct 2026 07:28:00 GMT') === expected,
        String(parseHttpDate('Fri, 09 Oct 2026 07:28:00 GMT')))
      check('tolera espacios alrededor', parseHttpDate('  Fri, 09 Oct 2026 07:28:00 GMT ') === expected)
      check('rechaza fechas inválidas y vacías',
        parseHttpDate('ayer') === null && parseHttpDate('') === null && parseHttpDate('12345') === null
          && parseHttpDate('Fri, 31 Feb 2026 07:28:00 GMT') === null && parseHttpDate('2026-10-09T07:28:00Z') === null
          && parseHttpDate(undefined) === null && parseHttpDate(null) === null && parseHttpDate(42) === null)

      check('busca la cabecera sin distinguir mayúsculas',
        headerValue({ 'content-type': 'x', 'LAST-MODIFIED': 'a' }, 'last-modified') === 'a'
          && headerValue({ 'Last-Modified': 'b' }, 'last-modified') === 'b'
          && headerValue({ 'last-modified': 'c' }, 'Last-Modified') === 'c')
      check('una cabecera ausente o unas cabeceras nulas dan null',
        headerValue({ ETag: '"x"' }, 'last-modified') === null && headerValue(undefined, 'last-modified') === null
          && headerValue(null, 'last-modified') === null)
      check('lee las cabeceras de fetch (Headers)',
        headerValue(new Headers({ 'Last-Modified': 'd' }), 'last-modified') === 'd'
          && headerValue(new Headers(), 'last-modified') === null)
      check('una cabecera repetida como lista usa el primer valor',
        headerValue({ 'Last-Modified': ['a', 'b'] }, 'last-modified') === 'a')
      check('fecha de la fuente a partir de cabeceras con otras mayúsculas',
        sourceModifiedFromHeaders({ 'LAST-MODIFIED': 'Fri, 09 Oct 2026 07:28:00 GMT', Etag: '"abc"' }) === expected
          && sourceModifiedFromHeaders({ 'last-modified': 'basura' }) === null
          && sourceModifiedFromHeaders({}) === null)

      // Antigüedad: por día civil local, así que no depende de la hora ni de la zona horaria.
      const source = day(2026, 10, 9, 8).getTime()
      check('la edad de la fuente se cuenta en días civiles',
        sourceAgeDays(source, day(2026, 10, 9, 23)) === 0 && sourceAgeDays(source, day(2026, 10, 15)) === 6)
      check('una fecha de fuente futura cuenta como hoy', sourceAgeDays(day(2026, 10, 20).getTime(), day(2026, 10, 15)) === 0)
      check('el umbral es de 3 días', STALE_SOURCE_DAYS === 3)
      check('a 3 días todavía no es antigua', !isSourceStale(source, day(2026, 10, 12)))
      check('a 4 días ya es antigua', isSourceStale(source, day(2026, 10, 13)))
      check('9 de octubre frente al 15: antigua', isSourceStale(source, day(2026, 10, 15)))
      check('sin fecha de fuente no se puede afirmar que sea antigua', !isSourceStale(null, day(2026, 10, 15)))
    }

    // --- Fechas para mostrar ---------------------------------------------
    {
      const hoy = day(2026, 10, 17)
      const dates = (start, end, today = hoy) => describeCutDates({ start, end }, today)

      check('fecha larga con el año', formatLongDay('2026-09-01') === '1 de septiembre de 2026', formatLongDay('2026-09-01'))
      check('fecha corta: sin año en el actual y con año en otro',
        formatShortDay('2026-09-30', hoy) === '30 sep' && formatShortDay('2027-01-05', hoy) === '5 ene 2027')

      check('rango entre meses con el año al final',
        dates('2026-07-14', '2026-09-01', day(2026, 7, 1)) === 'Del 14 de julio al 1 de septiembre de 2026',
        dates('2026-07-14', '2026-09-01', day(2026, 7, 1)))
      check('rango dentro de un mes no repite el mes',
        dates('2026-10-20', '2026-10-25') === 'Del 20 al 25 de octubre de 2026', dates('2026-10-20', '2026-10-25'))
      check('rango que cruza de año lleva los dos años',
        dates('2026-12-20', '2027-01-10') === 'Del 20 de diciembre de 2026 al 10 de enero de 2027',
        dates('2026-12-20', '2027-01-10'))
      check('inicio = fin: solo ese día',
        dates('2026-08-28', '2026-08-28', day(2026, 8, 1)) === 'Solo el 28 de agosto de 2026')
      check('inicio = fin = hoy', dates('2026-10-17', '2026-10-17') === 'Solo hoy (17 de octubre de 2026)')
      check('inicio = fin = mañana', dates('2026-10-18', '2026-10-18') === 'Solo mañana (18 de octubre de 2026)')
      check('empieza hoy', dates('2026-10-17', '2026-11-02') === 'Desde hoy hasta el 2 de noviembre de 2026')
      check('empieza mañana', dates('2026-10-18', '2026-11-02') === 'Desde mañana hasta el 2 de noviembre de 2026')
      check('hoy es el último día (el último día cuenta entero)',
        dates('2026-10-01', '2026-10-17') === 'Hoy es el último día (desde el 1 de octubre de 2026)')
      check('corte de 2027 con el año', dates('2027-03-01', '2027-03-15') === 'Del 1 al 15 de marzo de 2027')
      check('año bisiesto: el 29 de febrero y el cruce a marzo',
        dates('2028-02-29', '2028-02-29') === 'Solo el 29 de febrero de 2028'
          && dates('2028-02-28', '2028-03-01', day(2028, 2, 1)) === 'Del 28 de febrero al 1 de marzo de 2028')
      check('el día del cambio de hora cuenta como un día más',
        dates('2026-10-25', '2026-10-26', day(2026, 10, 24, 23)) === 'Desde mañana hasta el 26 de octubre de 2026'
          && dates('2026-03-28', '2026-03-29', day(2026, 3, 29, 3)) === 'Hoy es el último día (desde el 28 de marzo de 2026)')

      const label = (start, end) => cutStatusLabel(datedCut({ id: 'x', name: 'X', start, end, parts: [] }, hoy))
      check('estado: termina hoy', label('2026-10-01', '2026-10-17') === 'Termina hoy')
      check('estado: en curso con días', label('2026-10-01', '2026-10-20') === 'En curso · 4 días')
      check('estado: empieza mañana', label('2026-10-18', '2026-10-20') === 'Empieza mañana')
      check('estado: empieza en N días', label('2026-10-22', '2026-10-30') === 'Empieza en 5 días')
      check('estado: lejano en meses', label('2027-03-01', '2027-03-15') === 'Empieza en 5 meses', label('2027-03-01', '2027-03-15'))

      check('fin para el aviso de Inicio',
        untilLabel('2026-10-17', hoy) === 'hasta hoy' && untilLabel('2026-10-18', hoy) === 'hasta mañana'
          && untilLabel('2026-10-30', hoy) === 'hasta el 30 oct' && untilLabel('2027-01-05', hoy) === 'hasta el 5 ene 2027')

      check('antigüedad en palabras',
        sourceAgeLabel(0) === 'hoy' && sourceAgeLabel(1) === 'ayer' && sourceAgeLabel(8) === 'hace 8 días')
      const modificado = day(2026, 10, 9, 8).getTime()
      check('línea de actualización con la fecha de la fuente',
        describeSourceUpdate(modificado, hoy.getTime(), hoy)
          === 'Documento del Ayuntamiento actualizado el 9 de octubre de 2026 (hace 8 días)',
        describeSourceUpdate(modificado, hoy.getTime(), hoy))
      check('línea de actualización sin fecha de la fuente',
        describeSourceUpdate(null, day(2026, 10, 17, 9).getTime(), hoy)
          === 'Consultado el 17 de octubre de 2026 a las 09:30 (la fuente no indica su fecha)',
        describeSourceUpdate(null, day(2026, 10, 17, 9).getTime(), hoy))
      check('una fuente con fecha de mañana (reloj descuadrado) no dice «hoy»',
        describeSourceUpdate(day(2026, 10, 18, 8).getTime(), hoy.getTime(), hoy)
          === 'Documento del Ayuntamiento actualizado el 18 de octubre de 2026',
        describeSourceUpdate(day(2026, 10, 18, 8).getTime(), hoy.getTime(), hoy))
      check('antigüedad de la fuente en sus días límite',
        describeSourceUpdate(day(2026, 10, 16, 23).getTime(), hoy.getTime(), hoy).endsWith('(ayer)')
          && describeSourceUpdate(day(2026, 10, 14, 8).getTime(), hoy.getTime(), hoy).endsWith('(hace 3 días)')
          && !isSourceStale(day(2026, 10, 14, 8).getTime(), hoy) && isSourceStale(day(2026, 10, 13, 8).getTime(), hoy))

      const mk = (id, start, end) => ({ id, name: id, start, end, parts: [] })
      const lista = [mk('c', '2027-03-01', '2027-03-15'), mk('a', '2026-10-17', '2026-10-30'),
        mk('d', '2026-12-01', '2026-12-05'), mk('b', '2026-10-20', '2026-10-22'), mk('z', '2026-09-01', '2026-10-01')]
      check('los programados más adelante van por inicio y sin los activos, próximos ni terminados',
        laterCuts(lista, hoy).map((item) => item.cut.id).join() === 'd,c', laterCuts(lista, hoy).map((item) => item.cut.id).join())
    }

    // --- Cortes que iluminan el aviso de Inicio ---------------------------
    {
      const mk = (id, start, end, name = id) => ({ id, name, start, end, parts: [] })
      const ids = (list) => list.map((item) => item.cut.id).join()
      const hoy = day(2026, 10, 17)

      check('el aviso mira 3 días por delante', ALERT_SOON_DAYS === 3)
      check('lista vacía: sin avisos', alertCuts([], hoy).length === 0)
      check('en curso hoy: avisa y conserva el estado',
        ids(alertCuts([mk('a', '2026-10-10', '2026-10-25')], hoy)) === 'a'
          && alertCuts([mk('a', '2026-10-10', '2026-10-25')], hoy)[0].status === 'active'
          && alertCuts([mk('a', '2026-10-10', '2026-10-25')], hoy)[0].daysLeft === 9)
      check('termina hoy: todavía avisa', ids(alertCuts([mk('a', '2026-10-01', '2026-10-17')], hoy)) === 'a')
      check('terminó ayer: ya no avisa', alertCuts([mk('a', '2026-10-01', '2026-10-16')], hoy).length === 0)
      check('empieza hoy: avisa como en curso', (() => {
        const [item] = alertCuts([mk('a', '2026-10-17', '2026-10-30')], hoy)
        return item !== undefined && item.status === 'active' && item.daysToStart === 0
      })())
      check('empieza mañana: avisa', (() => {
        const [item] = alertCuts([mk('a', '2026-10-18', '2026-10-30')], hoy)
        return item !== undefined && item.status === 'upcoming' && item.daysToStart === 1
      })())
      check('empieza en 3 días: entra', (() => {
        const [item] = alertCuts([mk('a', '2026-10-20', '2026-10-30')], hoy)
        return item !== undefined && item.daysToStart === 3
      })())
      check('empieza en 4 días: no entra', alertCuts([mk('a', '2026-10-21', '2026-10-30')], hoy).length === 0)
      check('a 7 días es relevante para la lista pero no para el aviso',
        ids(relevantCuts([mk('a', '2026-10-24', '2026-10-30')], hoy)) === 'a'
          && alertCuts([mk('a', '2026-10-24', '2026-10-30')], hoy).length === 0)
      check('el umbral se puede cambiar',
        ids(alertCuts([mk('a', '2026-10-21', '2026-10-30')], hoy, 4)) === 'a'
          && alertCuts([mk('a', '2026-10-18', '2026-10-30')], hoy, 0).length === 0
          && ids(alertCuts([mk('a', '2026-10-17', '2026-10-30')], hoy, 0)) === 'a')

      // Orden: en curso por fin, luego próximos por inicio, y a igualdad por nombre.
      const mezcla = [
        mk('p3', '2026-10-20', '2026-10-22'), mk('lejano', '2026-10-30', '2026-11-02'),
        mk('f4', '2026-10-05', '2026-10-30'), mk('terminado', '2026-09-01', '2026-10-01'),
        mk('p1', '2026-10-18', '2026-10-19'), mk('f1', '2026-10-01', '2026-10-18'),
        mk('f1b', '2026-10-10', '2026-10-18', 'AAA'), mk('p1b', '2026-10-18', '2026-10-25', 'AAA'),
        mk('f2', '2026-10-12', '2026-10-20'), mk('p2', '2026-10-19', '2026-10-21'),
      ]
      check('en curso y próximos, con su orden; sin lejanos ni terminados',
        ids(alertCuts(mezcla, hoy)) === 'f1b,f1,f2,f4,p1b,p1,p2,p3', ids(alertCuts(mezcla, hoy)))
      check('el aviso es la lista de relevantes recortada a 3 días',
        ids(alertCuts(mezcla, hoy)) === ids(relevantCuts(mezcla, hoy, 3)))
      check('no altera la lista de entrada', mezcla[0].id === 'p3' && mezcla.length === 10)

      // Inicio = fin: un corte de un solo día.
      check('corte de un día: hoy, mañana y dentro de 3 días entran; dentro de 4 no',
        ids(alertCuts([mk('a', '2026-10-17', '2026-10-17')], hoy)) === 'a'
          && ids(alertCuts([mk('a', '2026-10-18', '2026-10-18')], hoy)) === 'a'
          && ids(alertCuts([mk('a', '2026-10-20', '2026-10-20')], hoy)) === 'a'
          && alertCuts([mk('a', '2026-10-21', '2026-10-21')], hoy).length === 0
          && alertCuts([mk('a', '2026-10-16', '2026-10-16')], hoy).length === 0)

      // Cruce de mes y de año.
      const finDeMes = day(2026, 10, 30)
      check('cruce de mes: el 2 de noviembre está a 3 días del 30 de octubre',
        ids(alertCuts([mk('a', '2026-11-02', '2026-11-05')], finDeMes)) === 'a'
          && alertCuts([mk('a', '2026-11-03', '2026-11-05')], finDeMes).length === 0)
      const finDeAno = day(2026, 12, 30)
      check('cruce de año: el 2 de enero está a 3 días del 30 de diciembre',
        ids(alertCuts([mk('a', '2027-01-02', '2027-01-10')], finDeAno)) === 'a'
          && alertCuts([mk('a', '2027-01-03', '2027-01-10')], finDeAno).length === 0
          && ids(alertCuts([mk('a', '2026-12-20', '2027-01-10')], finDeAno)) === 'a')
      check('el 29 de febrero bisiesto cuenta como día',
        ids(alertCuts([mk('a', '2028-03-01', '2028-03-05')], day(2028, 2, 27))) === 'a'
          && alertCuts([mk('a', '2028-03-02', '2028-03-05')], day(2028, 2, 27)).length === 0
          && ids(alertCuts([mk('a', '2029-03-01', '2029-03-05')], day(2029, 2, 26))) === 'a')

      // Zona horaria: con cualquier TZ del proceso, el día civil local manda y la
      // hora del día (incluida la medianoche) o el cambio de hora no lo mueven.
      const horas = [0, 1, 3, 12, 23]
      check('la hora del día no cambia el resultado',
        horas.every((h) => {
          const hoyH = day(2026, 10, 17, h)
          return ids(alertCuts([mk('f', '2026-10-01', '2026-10-17'), mk('p', '2026-10-20', '2026-10-25'), mk('n', '2026-10-21', '2026-10-25')], hoyH)) === 'f,p'
        }))
      check('un minuto antes y después de medianoche',
        ids(alertCuts([mk('a', '2026-10-18', '2026-10-20')], new Date(2026, 9, 17, 23, 59))) === 'a'
          && alertCuts([mk('a', '2026-10-18', '2026-10-20')], new Date(2026, 9, 17, 23, 59))[0].daysToStart === 1
          && alertCuts([mk('a', '2026-10-18', '2026-10-20')], new Date(2026, 9, 18, 0, 1))[0].status === 'active')
      check('días de cambio de hora (Madrid y Nueva York): siempre 3 días son 3 días',
        [[2026, 3, 26], [2026, 3, 27], [2026, 3, 28], [2026, 3, 29], [2026, 10, 22], [2026, 10, 24], [2026, 10, 25],
          [2026, 3, 5], [2026, 3, 8], [2026, 10, 30], [2026, 11, 1]].every(([y, m, d]) => {
          const base = new Date(Date.UTC(y, m - 1, d))
          const iso = (offset) => new Date(base.getTime() + offset * 86_400_000).toISOString().slice(0, 10)
          return [0, 1, 3, 23].every((h) => {
            const hoyH = day(y, m, d, h)
            return ids(alertCuts([mk('x', iso(3), iso(5))], hoyH)) === 'x'
              && alertCuts([mk('y', iso(4), iso(5))], hoyH).length === 0
              && ids(alertCuts([mk('z', iso(-5), iso(0))], hoyH)) === 'z'
              && alertCuts([mk('w', iso(-5), iso(-1))], hoyH).length === 0
          })
        }))
    }

    // --- Nombres -------------------------------------------------------
    check('suaviza las mayúsculas y deja las partículas en minúscula',
      formatCutName('SAN FELIPE (+IGNACIO DE LOYOLA+NAZARET+SAN LUCAS)') === 'San Felipe (+Ignacio de Loyola+Nazaret+San Lucas)',
      formatCutName('SAN FELIPE (+IGNACIO DE LOYOLA+NAZARET+SAN LUCAS)'))
    check('una partícula al principio lleva mayúscula', formatCutName('LA ALAMEDA') === 'La Alameda')

    // --- Afectación: casos sintéticos ----------------------------------
    const ORIGIN = [40.97, -5.66]
    const COS = Math.cos((ORIGIN[0] * Math.PI) / 180)
    // Metros (este, norte) a [lat, lon] cerca de un punto fijo.
    const at = (east, north) => [ORIGIN[0] + north / 111195, ORIGIN[1] + east / (111195 * COS)]
    const poly = (...points) => points.map(([east, north]) => at(east, north))
    const shapeOf = (lineId, points, directionKeys = []) => ({ lineId, directionKeys, points: poly(...points) })
    const cutOf = (...points) => ({
      id: 't', name: 'CALLE DE PRUEBA', start: '2026-10-01', end: '2026-10-31', parts: [poly(...points)],
    })
    const idsOf = (impacts) => impacts.map((impact) => impact.lineId).join()

    // Calle de 200 m de norte a sur.
    const street = cutOf([0, 0], [0, 200])

    {
      const impacts = lineImpacts(street, [
        shapeOf('A', [[10, -50], [10, 250]], ['A|uno']),
        shapeOf('B', [[200, -50], [200, 250]]),
        shapeOf('C', [[-10, 250], [-10, -50]]),
        shapeOf('D', [[10, 205], [10, 400]]),
        shapeOf('E', [[-400, 100], [400, 100]]),
        shapeOf('F', [[-400, 100], [-30, 100]]),
        shapeOf('G', [[-15, -50], [60, 250]]),
        shapeOf('H', [[-300, 300], [300, -100]]),
      ])

      check('una línea paralela a 10 m del corte sale afectada',
        impacts.some((impact) => impact.lineId === 'A' && impact.alongMeters >= 190), JSON.stringify(impacts))
      check('una línea paralela a 200 m no sale afectada', !impacts.some((impact) => impact.lineId === 'B'))
      check('el sentido de la marcha no importa (paralela en sentido contrario)',
        impacts.some((impact) => impact.lineId === 'C'))
      check('rozar el extremo del corte (menos de 30 m de coincidencia) no basta', !impacts.some((impact) => impact.lineId === 'D'))
      check('una calle que cruza el corte en perpendicular lo atraviesa y sale afectada',
        impacts.some((impact) => impact.lineId === 'E' && impact.crossing && impact.alongMeters === 0))
      check('un corte que no llega al eje de la línea que pasa por delante no la afecta',
        !impacts.some((impact) => impact.lineId === 'F'))
      check('una línea que corta en diagonal (20°) cuenta como la misma calle',
        impacts.some((impact) => impact.lineId === 'G' && impact.alongMeters >= 100))
      check('una línea a 45° que cruza el corte se marca como cruce, no como paralela',
        impacts.some((impact) => impact.lineId === 'H' && impact.crossing && impact.alongMeters === 0))
      check('los sentidos del trazado afectado se conservan',
        impacts.find((impact) => impact.lineId === 'A')?.directionKeys.join() === 'A|uno')
    }

    check('las líneas salen ordenadas por número, no como texto', (() => {
      const impacts = lineImpacts(street, [
        shapeOf('10', [[5, -20], [5, 220]]),
        shapeOf('9', [[-5, -20], [-5, 220]]),
        shapeOf('2', [[8, -20], [8, 220]]),
      ])
      return idsOf(impacts) === '2,9,10'
    })())

    check('dos trayectos de la misma línea dan una sola entrada con los dos sentidos', (() => {
      const impacts = lineImpacts(street, [
        shapeOf('7', [[10, -20], [10, 220]], ['7|uno']),
        shapeOf('7', [[-10, 220], [-10, -20]], ['7|dos']),
      ])
      return impacts.length === 1 && impacts[0].directionKeys.join() === '7|uno,7|dos'
    })())

    {
      // Una calle corta (30 m) no puede exigir los 30 m de la larga.
      const short = cutOf([0, 0], [0, 30])
      check('en un corte de 30 m basta con cubrir su mitad',
        idsOf(lineImpacts(short, [shapeOf('S', [[10, -40], [10, 70]])])) === 'S')
      check('un corte corto tampoco marca una línea que apenas lo roza',
        idsOf(lineImpacts(short, [shapeOf('S', [[10, 45], [10, 100]])])) === '')

      // Geometría que va y vuelve sobre sí misma (como el corte 2 de la muestra):
      // los metros se cuentan sobre la línea, no sobre el corte, y no se duplican
      // (100 m de calle + el margen de 25 m a cada lado, acotado por el trazado).
      const there = cutOf([0, 0], [0, 100], [0, 0], [0, 100])
      const impacts = lineImpacts(there, [shapeOf('V', [[10, -20], [10, 120]])])
      check('una geometría que va y vuelve no cuenta dos veces',
        impacts.length === 1 && impacts[0].alongMeters >= 130 && impacts[0].alongMeters <= 150,
        JSON.stringify(impacts))
    }

    check('un corte sin geometría no afecta a nadie',
      lineImpacts({ ...street, parts: [] }, [shapeOf('A', [[0, 0], [0, 100]])]).length === 0)

    // --- Afectación con el trazado real de las líneas ------------------
    {
      const payload = JSON.parse(
        await fs.readFile(path.join(projectRoot, 'public', 'data', 'line-shapes.json'), 'utf8'))
      const network = JSON.parse(
        await fs.readFile(path.join(projectRoot, 'public', 'data', 'network.json'), 'utf8'))
      const shapes = decodeLineShapes(payload)

      const lineIds = new Set(shapes.map((shape) => shape.lineId))
      check('hay trazado para las 27 líneas de la red',
        network.lines.every((line) => lineIds.has(line.lineId)) && lineIds.size === network.lines.length,
        `${lineIds.size} líneas con trazado`)
      check('todos los puntos caen en Salamanca',
        shapes.every((shape) => shape.points.every(([lat, lon]) => lat > 40.9 && lat < 41.05 && lon > -5.75 && lon < -5.6)))
      const directionKeys = new Set(network.lines.flatMap((line) => line.directions.map((direction) => direction.key)))
      check('los sentidos del trazado existen en la red oficial',
        shapes.every((shape) => shape.directionKeys.every((key) => directionKeys.has(key))))
      check('cada sentido de la red tiene al menos un trazado',
        Array.from(directionKeys).every((key) => shapes.some((shape) => shape.directionKeys.includes(key))))

      for (const cut of sample) {
        const impacts = lineImpacts(cut, shapes)
        check(`corte real «${cut.name.slice(0, 22)}»: ninguna línea pasa a menos de 25 m`,
          impacts.length === 0, idsOf(impacts))
      }

      // Un corte puesto a mano sobre el trazado real de la línea 4 la tiene que encontrar.
      const real = shapes.find((shape) => shape.directionKeys.includes('4|uno'))
      const middle = Math.floor(real.points.length / 2)
      const along = cutOf([0, 0], [1, 1])
      along.parts = [real.points.slice(middle, middle + 4)]
      check('un corte sobre el trazado real de la línea 4 la marca',
        lineImpacts(along, shapes).some((impact) => impact.lineId === '4'), idsOf(lineImpacts(along, shapes)))

      // Y el mismo corte cinco kilómetros al norte, fuera de la ciudad, no marca nada.
      const far = cutOf([0, 0], [1, 1])
      far.parts = [along.parts[0].map(([lat, lon]) => [lat + 0.05, lon])]
      check('el mismo corte lejos de las líneas no marca ninguna', lineImpacts(far, shapes).length === 0)
    }

    // --- La integración que espera la app ------------------------------
    {
      const viewSource = await readSource(path.join(projectRoot, 'src', 'traffic-view.ts'))
      check('traffic-view exporta las cuatro funciones acordadas',
        /export function initTrafficCuts\(onChange: \(\) => void\): void/.test(viewSource)
          && /export function refreshTrafficCuts\(\): void/.test(viewSource)
          && /export function homeTrafficSummary\(\)/.test(viewSource)
          && /export function renderTrafficCutsSection\(variant: 'a' \| 'b'\): string/.test(viewSource))
      const serviceSource = await readSource(
        path.join(projectRoot, 'src', 'services', 'traffic-cuts.ts'))
      check('en Android la fuente se pide como texto con CapacitorHttp',
        /CapacitorHttp\.get\(\{[\s\S]{0,400}responseType: 'text'/.test(serviceSource))
      check('la descarga nativa devuelve las cabeceras y la fecha de la fuente sale de ellas',
        /headers: response\.headers/.test(serviceSource) && /sourceModifiedFromHeaders\(headers\)/.test(serviceSource))
      check('la caché envuelve el almacenamiento en try/catch',
        /readCachedCuts[\s\S]{0,200}try \{[\s\S]*?catch/.test(serviceSource)
          && /writeCachedCuts[\s\S]{0,400}try \{[\s\S]*?catch/.test(serviceSource))
    }
  }


  section('15 · Lectura del GTFS fuera del hilo de la interfaz')

  {
    // El horario se lee en un Web Worker (schedule.worker.ts); sin Worker (aquí,
    // en Node) o si este falla, el mismo código corre en el propio hilo. Se
    // prueba ese código común y que el resto de piezas estén cableadas.
    const { default: JSZip } = await import('jszip')
    const parseApi = await import(pathToUrl(path.join(build, 'gtfs-parse.js')))
    const sched = await import(pathToUrl(path.join(build, 'schedule.js')))
    const feed = await import(pathToUrl(path.join(build, 'gtfs-feed.js')))
    const { buildNetwork: buildNet } = await import(pathToUrl(path.join(build, 'network.js')))
    const network = buildNet(
      JSON.parse(await fs.readFile(path.join(projectRoot, 'public', 'data', 'network.json'), 'utf8')),
    )
    const bundledBytes = await fs.readFile(path.join(projectRoot, 'public', 'data', 'gtfs.zip'))
    const bundledBuffer = bundledBytes.buffer.slice(bundledBytes.byteOffset, bundledBytes.byteOffset + bundledBytes.byteLength)

    // El resultado compacto: tablas y arrays tipados, ningún objeto por paso.
    const compact = await parseApi.parseGtfsZip(await JSZip.loadAsync(bundledBytes))
    check('compacto: los pasos van en arrays tipados',
      compact.passTrip instanceof Uint32Array && compact.passClock instanceof Uint32Array
        && compact.stopOffsets instanceof Uint32Array && compact.passTrip.length === compact.passCount,
      `${compact.passCount} pasos`)
    check('compacto: los desplazamientos por parada son crecientes y cierran en el total',
      compact.stopOffsets.length === compact.stopIds.length + 1
        && compact.stopOffsets[0] === 0
        && compact.stopOffsets[compact.stopIds.length] === compact.passCount
        && compact.stopOffsets.every((value, index) => index === 0 || value >= compact.stopOffsets[index - 1]))
    check('compacto: horas y trayectos apuntan a sus tablas',
      compact.passClock.every((value) => value < compact.clocks.length)
        && compact.passTrip.every((value) => value < compact.tripRoute.length)
        && compact.tripRoute.every((value) => value < compact.routeIds.length)
        && compact.tripService.every((value) => value < compact.services.length)
        && compact.clocks.length < 5_000,
      `${compact.clocks.length} horas distintas`)
    check('compacto: sus buffers se pueden transferir sin copiar',
      parseApi.compactTransferables(compact).length === 5
        && parseApi.compactTransferables(compact).every((buffer) => buffer instanceof ArrayBuffer))

    const direct = sched.buildScheduleDataset(compact, network)
    const viaLoad = await sched.loadSchedule(network, bundledBuffer)
    const probeTimes = (dataset) => ['222', '103', '41'].map((stop) =>
      ['4', '11', '1'].map((line) => dataset.getScheduledTimes(stop, line, 'weekday').join()).join('|')).join('#')
    check('cargar los bytes da lo mismo que construir desde el compacto',
      direct.passCount === viaLoad.passCount && probeTimes(direct) === probeTimes(viaLoad)
        && direct.validFrom === '2026-03-16' && direct.validTo === '2026-03-31')
    check('loadSchedule acepta ArrayBuffer, Uint8Array y Blob',
      (await sched.loadSchedule(network, new Uint8Array(bundledBytes))).passCount === direct.passCount
        && (await sched.loadSchedule(network, new Blob([bundledBytes]))).passCount === direct.passCount)

    // El rango se saca sin leer los pasos por parada.
    const range = await sched.loadScheduleRange(bundledBuffer)
    check('el rango del incluido sale del calendario, sin leer los pasos',
      range?.from === '20260316' && range?.to === '20260331', JSON.stringify(range))

    // Lectura por porciones frente a lectura entera (con comillas): mismo resultado.
    {
      const rows = 90_000
      const header = 'trip_id,arrival_time,departure_time,stop_id,stop_sequence'
      const makeStopTimes = (newline, quote) => {
        const lines = [header]
        for (let index = 0; index < rows; index += 1) {
          const trip = `t${index % 400}`
          const hour = String(5 + (index % 20)).padStart(2, '0')
          const minute = String((index * 7) % 60).padStart(2, '0')
          lines.push(`${quote ? `"${trip}"` : trip},${hour}:${minute}:00,${hour}:${minute}:00,${100 + (index % 150)},${index % 30}`)
        }
        return lines.join(newline) + newline
      }
      const makeZip = async (newline, quote) => {
        const zip = new JSZip()
        zip.file('routes.txt', ['route_id,route_short_name,route_long_name', 'R1,4,A > B', 'R2,11,C > D'].join(newline) + newline)
        const trips = ['route_id,service_id,trip_id']
        for (let index = 0; index < 400; index += 1) {
          trips.push(`${index % 2 === 0 ? 'R1' : 'R2'},${index % 3 === 0 ? 'DOM' : 'LAB'},t${index}`)
        }
        zip.file('trips.txt', trips.join(newline) + newline)
        zip.file('calendar.txt', ['service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date',
          'LAB,1,1,1,1,1,0,0,20261115,20261130', 'DOM,0,0,0,0,0,0,1,20261115,20261130'].join(newline) + newline)
        zip.file('stop_times.txt', makeStopTimes(newline, quote))
        return zip.generateAsync({ type: 'uint8array' })
      }
      const fingerprint = async (newline, quote) => {
        const dataset = await sched.loadSchedule(null, await makeZip(newline, quote))
        const parts = [String(dataset.passCount)]
        for (const stop of ['100', '101', '149', '999']) {
          for (const line of ['4', '11']) {
            for (const dayType of ['weekday', 'saturday', 'sunday']) {
              parts.push(dataset.getScheduledTimes(stop, line, dayType).join(','))
            }
          }
        }
        return parts.join('|')
      }
      const sliced = await fingerprint('\n', false)
      check('stop_times grande: leído por porciones y de golpe (con comillas) da lo mismo',
        sliced === await fingerprint('\n', true) && sliced.startsWith(`${rows}|`))
      check('stop_times grande: con saltos de línea CRLF da lo mismo',
        sliced === await fingerprint('\r\n', false))
    }

    // Una entrada que no es un zip falla (no se queda colgada).
    {
      let failure = null
      try {
        await sched.loadSchedule(network, new Uint8Array([1, 2, 3, 4]))
      } catch (error) {
        failure = error
      }
      check('un zip corrupto lanza error', failure instanceof Error)
    }

    // loadBestSchedule: lee solo el feed que va a usar. Se simula el fetch del
    // incluido y un IndexedDB mínimo en memoria.
    {
      const makeFakeIdb = (initial, behaviour = 'ok') => {
        const data = new Map(Object.entries(initial))
        const db = {
          onversionchange: null,
          close() {},
          transaction() {
            const tx = { error: null, oncomplete: null }
            const done = (request, result) => queueMicrotask(() => {
              request.result = result
              queueMicrotask(() => tx.oncomplete?.())
            })
            const store = {
              get(key) { const request = {}; done(request, data.get(key)); return request },
              put(value, key) { data.set(key, value); const request = {}; done(request, key); return request },
              clear() { data.clear(); const request = {}; done(request, undefined); return request },
            }
            tx.objectStore = () => store
            return tx
          },
        }
        return {
          open() {
            const request = { result: db }
            if (behaviour === 'ok') {
              queueMicrotask(() => request.onsuccess?.())
            } else if (behaviour === 'blocked') {
              queueMicrotask(() => request.onblocked?.())
            }
            // 'hang': no contesta nunca.
            return request
          },
        }
      }
      const storedZip = async (from, to) => {
        const zip = new JSZip()
        zip.file('routes.txt', 'route_id,route_short_name,route_long_name\nR1,4,A > B\n')
        zip.file('trips.txt', 'route_id,service_id,trip_id\nR1,LAB,t1\n')
        zip.file('stop_times.txt', 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nt1,07:00:00,07:00:00,222,0\n')
        zip.file('calendar.txt', `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nLAB,1,1,1,1,1,0,0,${from},${to}\n`)
        const bytes = await zip.generateAsync({ type: 'uint8array' })
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      }
      const downloadedMeta = (validFrom, validTo) => ({ validFrom, validTo, downloadedAt: Date.now(), lastModified: null, size: 1, url: 'x' })

      const realFetch = globalThis.fetch
      const realIdb = globalThis.indexedDB
      let fetched = 0
      globalThis.fetch = async (url) => {
        fetched += 1
        return new Response(bundledBytes, { status: String(url).endsWith('gtfs.zip') ? 200 : 404 })
      }
      const run = async (initial, now, behaviour = 'ok') => {
        fetched = 0
        globalThis.indexedDB = makeFakeIdb(initial, behaviour)
        const result = await feed.loadBestSchedule(network, now)
        return { kind: result.origin?.kind, from: result.origin?.validFrom, fetched }
      }

      try {
        const zipBuffer = await storedZip('20261115', '20261130')
        const stored = { meta: downloadedMeta('2026-11-15', '2026-11-30'), zip: zipBuffer }

        let result = await run(stored, new Date(2026, 10, 20, 10))
        check('arranque: el guardado vigente se usa sin tocar el incluido',
          result.kind === 'downloaded' && result.fetched === 0, JSON.stringify(result))

        result = await run(stored, new Date(2026, 2, 20, 10))
        check('arranque: si el incluido cubre hoy y el guardado no, se usa el incluido',
          result.kind === 'bundled' && result.fetched === 1, JSON.stringify(result))

        result = await run(stored, new Date(2026, 11, 5, 10))
        check('arranque: ninguno cubre hoy y el guardado termina más tarde: se usa el guardado (el incluido solo se mira)',
          result.kind === 'downloaded' && result.fetched === 1, JSON.stringify(result))

        result = await run({}, new Date(2026, 2, 20, 10))
        check('arranque: sin guardado se usa el incluido', result.kind === 'bundled' && result.fetched === 1, JSON.stringify(result))

        result = await run({ meta: downloadedMeta('2026-11-15', '2026-11-30'), zip: new Uint8Array([1, 2, 3]).buffer }, new Date(2026, 10, 20, 10))
        check('arranque: un guardado roto se descarta y se usa el incluido',
          result.kind === 'bundled' && result.fetched === 1, JSON.stringify(result))

        // IndexedDB que no contesta o está bloqueado: no cuelga el arranque.
        const startedAt = Date.now()
        globalThis.indexedDB = makeFakeIdb({}, 'blocked')
        check('IndexedDB bloqueado: se lee como «sin feed guardado» al instante',
          await feed.readStoredMeta() === null && Date.now() - startedAt < 1_000)

        globalThis.indexedDB = makeFakeIdb({}, 'hang')
        const hangStart = Date.now()
        const hung = await feed.readStoredMeta()
        const waited = Date.now() - hangStart
        check('IndexedDB que no contesta: se rinde por tiempo y no cuelga',
          hung === null && waited >= feed.IDB_TIMEOUT_MS - 200 && waited < feed.IDB_TIMEOUT_MS + 2_000, `${waited} ms`)

        globalThis.indexedDB = makeFakeIdb({}, 'hang')
        result = await feed.loadBestSchedule(network, new Date(2026, 2, 20, 10))
        check('IndexedDB colgado: el arranque sigue con el horario incluido', result.origin?.kind === 'bundled')
      } finally {
        globalThis.fetch = realFetch
        globalThis.indexedDB = realIdb
      }
    }

    // Cableado del worker y del almacén.
    {
      const scheduleSource = await readSource(path.join(projectRoot, 'src', 'services', 'schedule.ts'))
      const workerSource = await readSource(path.join(projectRoot, 'src', 'services', 'schedule.worker.ts'))
      const feedSource = await readSource(path.join(projectRoot, 'src', 'services', 'gtfs-feed.ts'))
      check('schedule: el worker se crea como módulo con la URL que Vite empaqueta',
        /new Worker\(new URL\('\.\/schedule\.worker\.ts', import\.meta\.url\), \{ type: 'module' \}\)/.test(scheduleSource))
      check('schedule: sin Worker, o si falla por sí mismo, se lee en el hilo actual',
        /typeof Worker === 'undefined'/.test(scheduleSource) && /WorkerUnavailableError/.test(scheduleSource))
      check('schedule: el worker se termina al acabar y tiene tiempo máximo',
        /worker\.terminate\(\)/.test(scheduleSource) && /WORKER_TIMEOUT_MS/.test(scheduleSource))
      check('worker: devuelve los arrays tipados como Transferables',
        /compactTransferables\(compact\)/.test(workerSource))
      check('gtfs-feed: la descarga nueva se lee con loadSchedule (worker), no con scheduleFromZip',
        /loadSchedule\(network, download\.data\)/.test(feedSource) && !/scheduleFromZip/.test(feedSource))
      check('gtfs-feed: al arrancar se compara por rangos y no se lee el incluido entero antes de elegir',
        /loadScheduleRange\(/.test(feedSource)
          && !/const schedule = await loadSchedule\(network, BUNDLED_GTFS_URL\)/.test(feedSource))
      check('gtfs-feed: abrir IndexedDB tiene onblocked y tiempo máximo',
        /request\.onblocked/.test(feedSource) && /IDB_TIMEOUT_MS/.test(feedSource))
    }
  }


  section('16 · Funciones avanzadas (retraso, velocidad, autobuses en directo)')

  {
    const parser = await import(pathToUrl(path.join(build, 'arrival-parser.js')))
    const live = await import(pathToUrl(path.join(build, 'operator-live-parse.js')))

    // Retraso: duracion ISO-8601 con signo.
    check('delay ISO: PT34M -> 34', parser.parseIsoDurationMinutes('PT34M') === 34)
    check('delay ISO: PT0S -> 0', parser.parseIsoDurationMinutes('PT0S') === 0)
    check('delay ISO: -PT2M -> -2', parser.parseIsoDurationMinutes('-PT2M') === -2)
    check('delay ISO: PT1M30S -> 2 (redondeo)', parser.parseIsoDurationMinutes('PT1M30S') === 2)
    check('delay ISO: -PT1M30S -> -2 (simétrico)', parser.parseIsoDurationMinutes('-PT1M30S') === -2)
    check('delay ISO: PT1H5M -> 65', parser.parseIsoDurationMinutes('PT1H5M') === 65)
    check('delay ISO: basura o vacío -> null',
      parser.parseIsoDurationMinutes('34') === null
        && parser.parseIsoDurationMinutes('PT') === null
        && parser.parseIsoDurationMinutes('') === null
        && parser.parseIsoDurationMinutes(undefined) === null)

    // Retraso: se prefiere la resta de horas; el ISO es el respaldo; >180 se descarta.
    const t0 = Date.parse('2026-12-05T16:35:00Z')
    check('retraso: resta prevista − programada manda sobre el campo delay',
      parser.resolveDelayMinutes(t0 + 34 * 60_000, t0, 'PT41M') === 34)
    check('retraso: adelanto por resta', parser.resolveDelayMinutes(t0 - 2 * 60_000, t0, undefined) === -2)
    check('retraso: sin hora programada usa el ISO', parser.resolveDelayMinutes(t0, null, '-PT3M') === -3)
    check('retraso: más de 180 min se descarta',
      parser.resolveDelayMinutes(t0 + 200 * 60_000, t0, undefined) === null
        && parser.resolveDelayMinutes(null, null, 'PT4H') === null)

    // Velocidad: m/s -> km/h.
    check('velocidad: "12.22" m/s -> 44 km/h', parser.speedToKmh('12.22') === 44)
    check('velocidad: "0.00" -> 0 (parado)', parser.speedToKmh('0.00') === 0)
    check('velocidad: negativa, basura o absurda -> null',
      parser.speedToKmh('-1') === null && parser.speedToKmh('x') === null && parser.speedToKmh('100') === null)

    // Distancia.
    check('distancia: 640 -> "640 m"', parser.formatDistance(640) === '640 m')
    check('distancia: 6341 -> "6,3 km"', parser.formatDistance(6341) === '6,3 km')
    check('distancia: 12000 -> "12 km"', parser.formatDistance(12000) === '12 km')
    check('distancia: 999 -> "999 m" y 1000 -> "1 km"',
      parser.formatDistance(999) === '999 m' && parser.formatDistance(1000) === '1 km')

    // Fila real del JSON oficial -> campos opcionales de la llegada.
    const observedAt = Date.parse('2026-12-05T17:00:00Z')
    const feed = parseStopFeed('16', JSON.stringify({ data: [{
      lineCode: '1',
      lineName: 'Chinchibarra - Buenos Aires',
      distance: '6341',
      expectedArrival: '2026-12-05T17:09:00Z',
      aimedArrival: '2026-12-05T16:35:00Z',
      vehicleId: '151',
      bearing: '229',
      speed: '6.67',
      longitude: '-5.6763767',
      latitude: '40.955185',
      directionName: 'Buenos Aires',
      delay: 'PT41M',
    }] }), observedAt)
    const arrival = feed.arrivals[0]
    check('llegada: trae distancia, retraso, hora programada y km/h',
      arrival?.distanceMeters === 6341 && arrival?.delayMinutes === 34
        && arrival?.aimedClock === '17:35' && arrival?.speedKmh === 24,
      JSON.stringify(arrival))
    check('llegada: trae vehículo, rumbo y posición',
      arrival?.vehicleId === '151' && arrival?.bearing === 229
        && Math.abs(arrival?.lat - 40.955185) < 1e-9 && Math.abs(arrival?.lon + 5.6763767) < 1e-9)

    const bare = parseStopFeed('16', JSON.stringify({ data: [{ lineCode: '4', expectedArrival: '2026-12-05T17:05:00Z' }] }), observedAt)
    const bareArrival = bare.arrivals[0]
    check('llegada sin extras: ningún campo opcional inventado',
      bareArrival && ['distanceMeters', 'delayMinutes', 'aimedClock', 'speedKmh', 'vehicleId', 'bearing', 'lat', 'lon']
        .every((field) => !(field in bareArrival)))

    // Chips de "Funciones avanzadas".
    const detail = parser.describeArrivalDetail({ delayMinutes: 34, aimedClock: '17:27', distanceMeters: 6341, speedKmh: 25 })
    check('detalle: cuatro chips "+34 min", "Prog. 17:27", "6,3 km", "25 km/h"',
      detail?.map((chip) => chip.text).join('|') === '+34 min|Prog. 17:27|6,3 km|25 km/h'
        && detail.map((chip) => chip.kind).join('|') === 'delay|aimed|distance|speed'
        && detail[0].tone === 'late' && detail[0].label === '34 minutos de retraso'
        && detail.slice(1).every((chip) => chip.tone === 'neutral' && chip.label.length > chip.text.length - 1),
      JSON.stringify(detail))
    const chipOf = (arrival) => parser.describeArrivalDetail(arrival)?.[0]
    check('detalle: en hora, adelantado, poco retraso y parado',
      chipOf({ delayMinutes: 0 })?.text === 'En hora' && chipOf({ delayMinutes: 0 })?.tone === 'ok'
        && chipOf({ delayMinutes: -3 })?.text === '\u22123 min' && chipOf({ delayMinutes: -3 })?.label === '3 minutos adelantado'
        && chipOf({ delayMinutes: -3 })?.tone === 'neutral'
        && chipOf({ delayMinutes: 2 })?.tone === 'neutral' && chipOf({ delayMinutes: 1 })?.label === '1 minuto de retraso'
        && chipOf({ speedKmh: 0 })?.text === 'Parado' && chipOf({ speedKmh: 0 })?.label === 'Autobús parado'
        && chipOf({ distanceMeters: 180 })?.text === '180 m')
    check('detalle: sin datos no pinta nada', parser.describeArrivalDetail({}) === null)

    // Posiciones, catálogo de líneas y recorrido oficial.
    const vehicles = live.parseVehiclePositions(JSON.stringify({ data: [
      { vehicleId: '149', lineCode: '4', lineName: 'Cementerio - Puente Ladrillo', longitude: '-5.6627483', latitude: '40.96119', bearing: '14', speed: '8.33' },
      { vehicleId: '149', lineCode: '4', lineName: 'Cementerio - Puente Ladrillo', longitude: '-5.6627483', latitude: '40.96119', bearing: '14', speed: '8.33' },
      { vehicleId: '0', lineCode: '4', longitude: '0', latitude: '0' },
      { vehicleId: '7', lineCode: '', longitude: '-5.6', latitude: '40.9' },
    ] }))
    check('posiciones: se leen, sin duplicados ni (0,0) ni filas sin línea',
      vehicles.length === 1 && vehicles[0].speedKmh === 30 && vehicles[0].bearing === 14
        && vehicles[0].lat === 40.96119, JSON.stringify(vehicles))
    check('posiciones: acepta el cuerpo ya deserializado (CapacitorHttp)',
      live.parseVehiclePositions({ data: [{ vehicleId: '1', lineCode: '2', longitude: '-5.6', latitude: '40.9', bearing: '', speed: '' }] })[0]?.bearing === null)
    check('posiciones: basura -> []', live.parseVehiclePositions('<html>').length === 0 && live.parseVehiclePositions(null).length === 0)

    const lines = live.parseOperatorLines(JSON.stringify({ data: [
      { lineRef: '4', lineName: 'Cementerio - Puente Ladrillo', directions: ['411'] },
      { lineRef: '', lineName: 'x' },
    ] }))
    check('catálogo: nombre oficial por línea', lines.length === 1 && lines[0].lineId === '4')

    const route = live.parseOfficialRoute(JSON.stringify({
      lineNumber: '4', lineName: 'CEMENTERIO - PUENTE LADRLLO', generatedAt: '2026-06-04T07:13:29.484Z', stopsCount: 1,
      geometry: { type: 'LineString', coordinates: [[-5.632064, 40.973436], [-5.632083, 40.973431], ['x', 1]] },
      stops: [{ stopRef: '295', stopName: 'Cementerio', latitude: 40.97, longitude: -5.63 }],
    }))
    check('recorrido: GeoJSON [lon,lat] pasa a [lat,lon] y descarta puntos rotos',
      route?.path.length === 2 && route.path[0][0] === 40.973436 && route.path[0][1] === -5.632064
        && route.stops[0]?.stopId === '295')
    check('recorrido: sin LineString usable -> null',
      live.parseOfficialRoute('{}') === null
        && live.parseOfficialRoute(JSON.stringify({ geometry: { type: 'Point', coordinates: [0, 0] } })) === null)

    // Cableado: apagado por defecto, sin cola de llegadas, proxies de desarrollo.
    const stateSource = await readSource(path.join(projectRoot, 'src', 'state.ts'))
    const liveSource = await readSource(path.join(projectRoot, 'src', 'services', 'operator-live.ts'))
    const viteSource = await readSource(path.join(projectRoot, 'vite.config.ts'))
    const viewsSource = await readSource(path.join(projectRoot, 'src', 'views.ts'))
    check('ajuste: las funciones avanzadas están siempre encendidas',
      /advancedFeatures: true,/.test(stateSource) && /settings\.advancedFeatures = true/.test(stateSource))
    check('operator-live no usa la cola de llegadas',
      !/from '\.\/arrivals'/.test(liveSource) && /POSITIONS_MIN_INTERVAL_MS = 15_000/.test(liveSource))
    check('vite: proxies /api/positions, /api/lines y /api/routes',
      ["'/api/positions'", "'/api/lines'", "'/api/routes'"].every((key) => viteSource.includes(key)))
    check('vista: la línea extra solo se pinta con el ajuste encendido',
      /if \(!state\.settings\.advancedFeatures\) \{\n    return ''/.test(viewsSource))
  }


  console.log(`\n${passed} correctas · ${failed} fallidas`)
  process.exitCode = failed > 0 ? 1 : 0
}

/* ------------------------------------------------------------------ *
 * Utilidades de la prueba                                              *
 * ------------------------------------------------------------------ */

/** Compila modulos de `src/services` a JavaScript para poder importarlos aqui. */
async function compileSources(files) {
  // Dentro del proyecto: desde el temporal del sistema, Node no encontraría
  // 'jszip' ni 'papaparse' al resolver los import del módulo compilado.
  const outDir = path.join(projectRoot, 'node_modules', '.salbus-selftest')
  await fs.rm(outDir, { recursive: true, force: true })

  // Se invoca el compilador por su script de Node: en Windows, lanzar el .cmd
  // desde execFile falla con EINVAL.
  await run(
    process.execPath,
    [
      path.join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
      ...files.map((file) => path.join('src', 'services', file)),
      '--outDir', outDir,
      '--module', 'esnext',
      '--target', 'es2022',
      '--moduleResolution', 'bundler',
      '--skipLibCheck',
    ],
    { cwd: projectRoot },
  )

  // El compilador conserva la estructura de carpetas del codigo fuente.
  const servicesDir = path.join(outDir, 'services')

  // La app se empaqueta con Vite, que resuelve `import './routing'` sin
  // extension. Node no: cargando el JavaScript emitido tal cual, un modulo que
  // importa a otro (streets → routing) falla con MODULE_NOT_FOUND. Se le pone
  // la extension aqui en vez de escribirla en el codigo fuente, porque el
  // codigo fuente es del empaquetador y no de esta prueba.
  for (const file of await fs.readdir(servicesDir)) {
    if (!file.endsWith('.js')) {
      continue
    }
    const target = path.join(servicesDir, file)
    const source = await fs.readFile(target, 'utf8')
    await fs.writeFile(
      target,
      source.replace(/(from\s+['"]\.[^'"]*?)(['"])/g, (match, specifier, quote) =>
        specifier.endsWith('.js') ? match : `${specifier}.js${quote}`,
      ),
    )
  }

  return servicesDir
}

function pathToUrl(filePath) {
  return `file:///${filePath.replace(/\\/g, '/')}`
}

/** Servidor minimo para poder cargar el GTFS con `fetch`, como hace la app. */
async function serveDirectory(root) {
  const server = http.createServer(async (request, response) => {
    try {
      const file = path.join(root, decodeURIComponent(new URL(request.url, 'http://x').pathname))
      response.writeHead(200)
      response.end(await fs.readFile(file))
    } catch {
      response.writeHead(404)
      response.end()
    }
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

await main()
