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
    'traffic-cuts.ts',
    'gtfs-feed.ts',
    'map-layers.ts',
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

  const drawable = await fs.readFile(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'res', 'drawable', 'ic_stat_salbus.xml'),
    'utf8',
  )
  check('existe el drawable monocromo de Android', drawable.includes('<vector') && drawable.includes('pathData'))

  const css = await fs.readFile(path.join(projectRoot, 'src', 'style.css'), 'utf8')
  const splashDuration = css.match(/animation:\s*splash-out[^;]*?([\d.]+)s\s+forwards/)
  check(
    'la animación de carga dura 1 s',
    /animation: splash-out 0\.32s ease 1s forwards/.test(css),
    splashDuration?.[0] ?? 'no encontrada',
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
    const arrivalsSource = await fs.readFile(
      path.join(projectRoot, 'src', 'services', 'arrivals.ts'), 'utf8')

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
      /const rate = spacingMs > MIN_REQUEST_SPACING_MS \? spacingMs : REFILL_MS/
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
  const { resolveVersion, VERSION_CODE_BASE, versionFromSubject, commitVersionName } = await import(
    pathToUrl(path.join(projectRoot, 'tools', 'version.mjs'))
  )

  const version = resolveVersion()

  // La formula del versionCode vive por duplicado (tools/version.mjs y
  // android/app/build.gradle) porque Gradle no puede importar JavaScript. Si
  // las dos se separan, la app compara su versionCode contra otro numero y el
  // canal falla EN SILENCIO: o se ofrece una actualizacion ya instalada, o no
  // se ofrece ninguna nunca.
  const gradle = await fs.readFile(
    path.join(projectRoot, 'android', 'app', 'build.gradle'),
    'utf8',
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
    const viewsSrc = await fs.readFile(path.join(projectRoot, 'src', 'views.ts'), 'utf8')
    const mainSrc = await fs.readFile(path.join(projectRoot, 'src', 'main.ts'), 'utf8')
    check('obligatoria: sin X ni «Ahora no», y la accion de posponer no hace nada',
      viewsSrc.includes('const closable = !busy && !mandatory')
        && viewsSrc.includes("(update.dismissed && !mandatory)")
        && /case 'dismiss-update':\s*\/\/[^\n]*\n\s*if \(state\.update\.mandatory\) \{\s*return/.test(mainSrc))
  }

  const latestOnly = await fs.readFile(
    path.join(projectRoot, 'src', 'services', 'updates.ts'), 'utf8')
  check('siempre se consulta la ultima release, no la siguiente',
    latestOnly.includes('/releases/latest') && !latestOnly.includes('releases?page'))
  // Tour: una sola vez por persona, con una clave que no depende de la version.
  {
    const stateSrc = await fs.readFile(path.join(projectRoot, 'src', 'state.ts'), 'utf8')
    const viewsSrc = await fs.readFile(path.join(projectRoot, 'src', 'views.ts'), 'utf8')
    const igSrc = await fs.readFile(path.join(projectRoot, 'src', 'infographics.ts'), 'utf8')
    check('el tour se abre solo si no se ha visto nunca, sin mirar la version',
      stateSrc.includes("tourSeen: 'salbus.tourSeen'")
        && stateSrc.includes('tour: { open: !readTourSeen(), step: 0 }')
        && !/tour: \{ open: [^}]*APP_VERSION/.test(stateSrc))
    {
      const tourSrc = viewsSrc.slice(viewsSrc.indexOf('const TOUR: TourStep[]'), viewsSrc.indexOf('export const TOUR_STEPS'))
      check('el tour es el de antes, sin animaciones: un paso por pestaña y nada de Puntualidad ni Cómo llegar',
        ['Inicio', 'Buscar', 'Seguir', 'Tráfico', 'Info'].every((title) => tourSrc.includes(`title: '${title}'`))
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
    const mainSrc = await fs.readFile(path.join(projectRoot, 'src', 'main.ts'), 'utf8')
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

  const mainSourceForUpdates = await fs.readFile(
    path.join(projectRoot, 'src', 'main.ts'), 'utf8')

  // El plugin nativo y el permiso son la otra mitad: sin ellos la app
  // detectaria la actualizacion pero no podria instalarla.
  const manifest = await fs.readFile(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
    'utf8',
  )
  check('el manifiesto pide REQUEST_INSTALL_PACKAGES',
    manifest.includes('android.permission.REQUEST_INSTALL_PACKAGES'))
  check('el manifiesto declara el FileProvider que expone la APK',
    manifest.includes('.fileprovider'))

  const filePaths = await fs.readFile(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'res', 'xml', 'file_paths.xml'),
    'utf8',
  )
  check('el FileProvider cubre la cache, que es donde se descarga la APK',
    filePaths.includes('cache-path'))

  const mainActivity = await fs.readFile(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
      'salbus', 'MainActivity.java'),
    'utf8',
  )
  check('UpdaterPlugin esta registrado en MainActivity',
    mainActivity.includes('registerPlugin(UpdaterPlugin.class)'))

  // La version instalada la dice el SISTEMA, no el numero incrustado en el
  // bundle: ese numero se congela si la WebView sirve una copia vieja de la
  // pagina, y con el la app se ofrecia a si misma lo que acababa de instalar.
  const updater = await fs.readFile(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
      'salbus', 'UpdaterPlugin.java'),
    'utf8',
  )
  const updatesSource = await fs.readFile(
    path.join(projectRoot, 'src', 'services', 'updates.ts'), 'utf8')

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
  const stateSourceForUpdates = await fs.readFile(
    path.join(projectRoot, 'src', 'state.ts'), 'utf8')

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
      && (await fs.readFile(path.join(projectRoot, 'android', 'app', 'src', 'main', 'res',
        'values', 'strings.xml'), 'utf8')).includes('<string name="app_name">SALBUS</string>'))

  // Perder la clave de firma rompe el canal para siempre; publicarla es peor.
  const ignored = await fs.readFile(path.join(projectRoot, '.gitignore'), 'utf8')
  check('la clave de firma esta excluida de git',
    ignored.includes('*.jks') && ignored.includes('android/keystore.properties'))

  /* ---------------------------------------------------------------- *
   * 8 · Segundo plano y notificaciones                                 *
   * ---------------------------------------------------------------- */

  section('8 · Segundo plano y notificaciones')

  const style = await fs.readFile(path.join(projectRoot, 'src', 'style.css'), 'utf8')
  const zIndexOf = (selector) => {
    const block = new RegExp(`\\${selector}\\s*\\{[^}]*\\}`).exec(style)?.[0] ?? ''
    return Number(/z-index:\s*(\d+)/.exec(block)?.[1] ?? 0)
  }

  // La hoja de "Avisos" se abre DESDE la ficha de la parada (la que sale al
  // tocar una parada en el mapa): por debajo de ella no se ve.
  check('la hoja de avisos se dibuja por encima de la ficha de parada',
    zIndexOf('.sheet') > zIndexOf('.modal') && zIndexOf('.sheet-backdrop') > zIndexOf('.modal-backdrop'),
    `hoja ${zIndexOf('.sheet')} · ficha ${zIndexOf('.modal')}`)

  const service = await fs.readFile(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
      'salbus', 'BusTrackingService.java'),
    'utf8',
  )

  // El aviso se queda en linea + tiempo (titulo) y direccion + hora (cuerpo).
  // Repetir la parada o el contador "Autobús 1 de 1" solo alargaba el texto.
  check('el aviso de proximo bus no repite datos en el cuerpo',
    !service.includes('private String progress(Job job)')
      && service.includes('private String body(Job job)'))
  check('el aviso lleva la hora de actualizacion en hh:mm',
    service.includes('new SimpleDateFormat("HH:mm"'))

  const mainSource = await fs.readFile(path.join(projectRoot, 'src', 'main.ts'), 'utf8')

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
  const notificationsSource = await fs.readFile(
    path.join(projectRoot, 'src', 'services', 'notifications.ts'), 'utf8')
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
  const punctuality = await fs.readFile(
    path.join(projectRoot, 'src', 'services', 'punctuality.ts'), 'utf8')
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
  const receiver = await fs.readFile(
    path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
      'salbus', 'BusTrackingReceiver.java'),
    'utf8',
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
    const plugin = await fs.readFile(
      path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas',
        'salbus', 'BusTrackingPlugin.java'),
      'utf8',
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
    const stateSource = await fs.readFile(path.join(projectRoot, 'src', 'state.ts'), 'utf8')
    const viewsSource = await fs.readFile(path.join(projectRoot, 'src', 'views.ts'), 'utf8')
    const mainSource = await fs.readFile(path.join(projectRoot, 'src', 'main.ts'), 'utf8')

    check('la pestana Mapas viene apagada de fabrica',
      /experimentalMaps: false/.test(stateSource))
    // Lo experimental es AHORA el apartado "Como llegar", no la pestana entera:
    // los horarios de linea salen del GTFS que ya viaja dentro de la app.
    check('apagado, "Como llegar" no dibuja mapa ni pide ubicacion',
      viewsSource.includes('function renderComoLlegar()')
        && viewsSource.includes('if (!state.settings.experimentalMaps)')
        && viewsSource.includes("'Cómo llegar está apagado'"))
    check('la pestana Info existe siempre, sin depender del experimento',
      viewsSource.includes("{ id: 'info', label: 'Info', iconName: 'info' }")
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
      /\{ id: 'seguimiento', label: 'Seguir'[^\n]*\n\s*\{ id: 'monitor'[^\n]*\n\s*\{ id: 'trafico', label: 'Tráfico'[^\n]*\n\s*\{ id: 'info', label: 'Info'/
        .test(viewsSource)
        && viewsSource.includes("TABS.filter((tab) => tab.id !== 'monitor' || PUNCTUALITY_ENABLED)"))
    check('con la puntualidad apagada no se carga ni se manda ningun control',
      /monitors: PUNCTUALITY_ENABLED\s*\?/.test(stateSource))
    check('la campana abre directamente "Avisarme del proximo bus"',
      /case 'stop-actions':[\s\S]{0,400}if \(!PUNCTUALITY_ENABLED\) \{\s*openPickLine\(stopId, 'tracking'\)/
        .test(mainSource))
    check('Trafico lleva el informe de cortes e Info solo los horarios',
      /function renderTrafico\(\)[\s\S]{0,400}renderTrafficCutsSection\(\)/.test(viewsSource)
        && /if \(!ROUTE_PLANNER_ENABLED\) \{\s*return `\$\{header\}\$\{renderLegalNotice\(\)\}\$\{renderLineInfo\(\)\}`/.test(viewsSource))
    check('"Ver detalle" de los cortes lleva a la pestana Trafico',
      (await fs.readFile(path.join(projectRoot, 'src', 'traffic-view.ts'), 'utf8'))
        .includes('data-tab="trafico">Ver detalle'))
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
      const mainSource = await fs.readFile(path.join(projectRoot, 'src', 'main.ts'), 'utf8')
      check('el callejero se carga solo al abrir "Como llegar"',
        mainSource.includes("if (tab === 'info' && state.info.section === 'llegar' && state.settings.experimentalMaps) {")
          && mainSource.includes('void loadStreetGraph()')
          && !mainSource.includes('await loadStreetGraph()'))
    }
  }

  section('11 · Ritmo, límites y puntualidad')

  {
    const stateSource = await fs.readFile(path.join(projectRoot, 'src', 'state.ts'), 'utf8')
    const mainSource = await fs.readFile(path.join(projectRoot, 'src', 'main.ts'), 'utf8')
    const viewsSource = await fs.readFile(path.join(projectRoot, 'src', 'views.ts'), 'utf8')
    const uiSource = await fs.readFile(path.join(projectRoot, 'src', 'ui.ts'), 'utf8')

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
        && viewsSource.includes('FRESHNESS.routeVisible')
        && !/const FRESHNESS = \{/.test(mainSource))
    check('Ajustes explica las frecuencias y sus condiciones',
      viewsSource.includes('Frecuencias de actualización')
        && viewsSource.includes('function renderRefreshRulesCard()'))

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
    check('midiendo puntualidad no se rastrea el recorrido',
      mainSource.includes('trackingServiceActive || measuring'))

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
      const css = await fs.readFile(path.join(projectRoot, 'src', 'style.css'), 'utf8')
      check('la animacion de inicio dura 1 s',
        /animation: splash-out 0\.32s ease 1s forwards/.test(css)
          && mainSource.includes('const SPLASH_MS = 1_000')
          && mainSource.includes('Math.max(0, SPLASH_MS - elapsed)'))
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
    const stateSource = await fs.readFile(path.join(projectRoot, 'src', 'state.ts'), 'utf8')
    const mainSource = await fs.readFile(path.join(projectRoot, 'src', 'main.ts'), 'utf8')
    const viewsSource = await fs.readFile(path.join(projectRoot, 'src', 'views.ts'), 'utf8')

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
    check('la tarjeta del aviso dibuja el recorrido',
      viewsSource.includes('function renderTrackingCard(')
        && viewsSource.includes('renderTrackingRoute(tracking)')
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
    check('el recorrido entero solo se pide mirándolo',
      mainSource.includes("return state.tab === 'seguimiento' && document.visibilityState === 'visible'")
        && mainSource.includes('const watchingRoute = isWatchingRoute()')
        && mainSource.includes('watchingRoute ? FRESHNESS.routeVisible : FRESHNESS.routeBackground'))
    // La ventana es la misma mire quien mire: lo que cambia es hasta donde se
    // llega dentro de ella. Fuera de la pestana se corta al encontrarlo.
    check('la ventana de busqueda es siempre la misma',
      mainSource.includes('ROUTE_WINDOW_STOPS + 1')
        && !mainSource.includes('routeScanDepth'))
    check('fuera de la pestaña la búsqueda para en el autobús',
      mainSource.includes('located.add(scan.jobId)')
        && mainSource.includes('shouldSkip: (stopId) =>')
        && mainSource.includes('watchingRoute ? undefined : { jobId: job.id, lineId: job.lineId }'))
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
      const service = await fs.readFile(
        path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas', 'salbus',
          'BusTrackingService.java'), 'utf8')
      const plugin = await fs.readFile(
        path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas', 'salbus',
          'BusTrackingPlugin.java'), 'utf8')

      const constant = (name) => {
        const match = new RegExp(name + '\\s*=\\s*([0-9_.]+)').exec(service)
        return match ? Number(match[1].replace(/_/g, '')) : null
      }

      check('el servicio mira la misma ventana que la web',
        constant('ROUTE_WINDOW_STOPS') === ROUTE_WINDOW_STOPS,
        `java ${constant('ROUTE_WINDOW_STOPS')} vs web ${ROUTE_WINDOW_STOPS}`)
      check('deja de buscar a los mismos minutos',
        constant('ROUTE_SCAN_MAX_MINUTES') === ROUTE_SCAN_MAX_MINUTES)
      check('el servicio recorre la ventana entera, sin recortarla por minutos',
        /int depth = job\.route\.length;/.test(service)
          && !service.includes('MINUTES_PER_STOP'))
      check('olvida la localización a la vez que la web',
        constant('ROUTE_FIX_MAX_AGE_MS') === ROUTE_FIX_MAX_AGE_MS)
      check('usa el mismo umbral de "el autobús está aquí"',
        /arrival\.arriving \|\| arrival\.minutes <= 1/.test(service) && AT_STOP_MINUTES === 1)

      // La busqueda va de la parada mas cercana hacia atras y se queda con la
      // primera que lo tenga: siendo la mas cercana de las que lo tienen, es la
      // mas avanzada. Ese orden es lo que la hace barata.
      check('el servicio busca desde la parada más cercana hacia atrás',
        service.includes('found = index + 1;')
          && service.includes('job.stopsAway = found;')
          && service.includes('if (atStop && (found < 0 || runOpen))')
          && service.includes('for (int index = 0; index < depth; index += 1)'))
      // Y sale en cuanto lo encuentra... salvo con la pantalla Seguir delante,
      // que dibuja las ocho paradas y por tanto las necesita todas.
      check('sin nadie mirando el recorrido, la búsqueda para en el autobús',
        /if \(!watching\) \{\s*\n\s*break;/.test(service))
      check('mirando el recorrido se barre la ventana entera',
        service.includes('boolean watching = routeWatch;')
          && service.includes('static void setRouteWatch(boolean watching)'))
      // Lo consultado se comparte con la web en vez de tirarse: es lo que le
      // permite dibujar el recorrido sin pedir una sola consulta mas.
      // Parada a parada, en cuanto se sabe: agrupado al final del barrido, el
      // recorrido dibujado se quedaba quince segundos inmovil.
      check('el servicio comparte lo que ve en cada parada',
        service.includes('plugin.emitRouteUpdate(job.id, job.lineId, one)')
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
      check('la web integra ese barrido en su propia cache',
        mainSourceForUpdates.includes("BusTracking.addListener('routeUpdate'")
          && /routeUpdate[\s\S]{0,900}state\.feeds\[stop\.stopId\] = \{/.test(mainSourceForUpdates))
      check('un bloqueo de la fuente no adelanta al autobús',
        /STATUS_THROTTLED[\s\S]{0,200}?break;/.test(
          service.slice(service.indexOf('private void sweepRoute'))))

      check('al pasar un autobús se olvida dónde estaba',
        /job\.warnedAt3 = false;\s*\n\s*\/\/[\s\S]{0,180}?job\.stopsAway = -1;/.test(service))
      check('el recuento va detrás del tiempo en el título',
        service.includes('title = title + " · " + where;'))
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
      const mainSource = await fs.readFile(path.join(projectRoot, 'src', 'main.ts'), 'utf8')
      const viewsSource = await fs.readFile(path.join(projectRoot, 'src', 'views.ts'), 'utf8')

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
        const serviceSource = await fs.readFile(path.join(projectRoot, 'android', 'app', 'src', 'main', 'java',
          'com', 'icuas', 'salbus', 'BusTrackingService.java'), 'utf8')
        const pluginSource = await fs.readFile(path.join(projectRoot, 'android', 'app', 'src', 'main', 'java',
          'com', 'icuas', 'salbus', 'BusTrackingPlugin.java'), 'utf8')
        check('al crear el aviso se puede elegir el segundo autobús',
          viewsSource.includes('data-action="draft-skip"') && mainSource.includes("if (action === 'draft-skip')"))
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
          viewsSource.includes('º autobús disponible · ${draftBusEta(stopId, selectedLineId, skip)}'))
        check('web y servicio admiten el mismo número de saltos',
          /export const MAX_TRACKING_SKIP = (\d+)/.exec(await fs.readFile(path.join(projectRoot, 'src', 'state.ts'), 'utf8'))?.[1]
            === /public static final int MAX_SKIP = (\d+);/.exec(serviceSource)?.[1])
        check('«Siguiente bus» vuelve a seguir al próximo',
          serviceSource.includes('String.join(",", job.route), job.directionKey, "0");')
            && mainSource.includes('    job.skip = 0\n'))
      }

      check('los avisos ya guardados reciben su sentido al arrancar',
        mainSource.includes('function backfillTrackingDirections()')
          && mainSource.includes('backfillTrackingDirections()'))

      // Una sola implementacion de la regla: dos situarian el mismo autobus en
      // dos sitios distintos con los mismos datos delante.
      check('el recorrido dibujado y el recuento comparten el localizador',
        viewsSource.includes('const busIndex = locateBusInWindow(windowStops, tracking.lineId)')
          && viewsSource.includes('locateBusInWindow(window, job.lineId)'))

      // Con el servicio vivo el rastreo es suyo: hacerlo dos veces seria el
      // doble de peticiones y dos recuentos capaces de discrepar.
      check('la web no rastrea a la vez que el servicio',
        mainSource.includes('!job.directionKey || trackingServiceActive'))
      check('el servicio manda su recuento a la pantalla',
        mainSource.includes("state.trackingStopsAway[update.jobId] = { stopsAway: update.stopsAway"))
      check('un aviso en pausa no arrastra su última localización',
        mainSource.includes('delete state.trackingStopsAway[id]'))
      check('la notificación de la web también dice por dónde viene',
        mainSource.includes('stopsAway: describeStopsAway(trackingStopsAway(job))'))
    }
  }

  section('13 · Widget de paradas favoritas')

  {
    const androidJava = (file) => path.join(
      projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'icuas', 'salbus', file)

    const widgetJava = await fs.readFile(androidJava('FavouritesWidget.java'), 'utf8')
    const storeJava = await fs.readFile(androidJava('WidgetStore.java'), 'utf8')
    const widgetInfo = await fs.readFile(
      path.join(projectRoot, 'android', 'app', 'src', 'main', 'res', 'xml',
        'widget_favourites_info.xml'),
      'utf8',
    )
    const widgetTs = await fs.readFile(
      path.join(projectRoot, 'src', 'services', 'widget.ts'), 'utf8')
    const appManifest = await fs.readFile(
      path.join(projectRoot, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8')
    const main = await fs.readFile(path.join(projectRoot, 'src', 'main.ts'), 'utf8')

    const number = (source, pattern) => Number(pattern.exec(source)?.[1] ?? -1)

    // Sin el receptor declarado el widget no existe para el lanzador: no sale
    // en la lista de widgets y nadie puede llegar a colocarlo.
    check('el widget está declarado en el manifiesto',
      appManifest.includes('android:name=".FavouritesWidget"')
        && appManifest.includes('android.appwidget.action.APPWIDGET_UPDATE')
        && appManifest.includes('@xml/widget_favourites_info'))

    // El tamaño personalizable del widget es justo esto: sin `vertical` el
    // número de paradas quedaría clavado en el que cupiera al colocarlo.
    check('el widget se puede redimensionar a lo alto',
      /resizeMode="[^"]*vertical/.test(widgetInfo))

    // El tope de la web y el de la copia nativa tienen que ser el mismo: si la
    // web mandara menos, el widget más grande saldría con huecos.
    check('web y widget cuentan las mismas paradas como máximo',
      number(widgetTs, /WIDGET_MAX_STOPS = (\d+)/) === number(storeJava, /MAX_STOPS = (\d+)/)
        && number(widgetTs, /WIDGET_MAX_STOPS = (\d+)/) === 4)

    // La altura mínima vive en dos archivos —la ficha del widget y el cálculo
    // de filas—; si dejan de coincidir se dibujan filas que no caben.
    check('la altura mínima del widget dice lo mismo en los dos sitios',
      number(widgetInfo, /minResizeHeight="(\d+)dp"/)
        === number(widgetJava, /MIN_HEIGHT_DP = (\d+)/))

    // Y el ancho mínimo, por lo mismo: es el que decide si al nombre de la
    // parada le queda sitio una vez puestas la insignia y la campana.
    check('el ancho mínimo del widget dice lo mismo en los dos sitios',
      number(widgetInfo, /minResizeWidth="(\d+)dp"/)
        === number(widgetJava, /MIN_WIDTH_DP = (\d+)/))

    // En un widget estrecho la fila se queda en una línea. Con el umbral por
    // debajo del ancho mínimo no se estrecharía nunca, y volvería el «Avisarme
    // d...» que le come el sitio al nombre de la parada.
    check('el widget más estrecho posible enseña la fila en una sola línea',
      number(widgetJava, /COMPACT_WIDTH_DP = (\d+)/)
        > number(widgetJava, /MIN_WIDTH_DP = (\d+)/))

    const minRow = number(widgetJava, /MIN_ROW_DP = (\d+)/)
    const gap = number(widgetJava, /ROW_GAP_DP = (\d+)/)
    const chrome = number(widgetJava, /BOX_PADDING_DP = (\d+)/) + number(widgetJava, /HEADER_DP = (\d+)/)
    const minHeight = number(widgetJava, /MIN_HEIGHT_DP = (\d+)/)
    const rowsFor = (height) =>
      Math.max(1, Math.min(4, Math.floor((Math.max(height, minHeight) - chrome + gap) / minRow)))

    // Alturas de la rejilla del lanzador: n celdas de alto miden 70n-30 dp.
    check('cada celda de alto añade una parada al widget',
      rowsFor(110) === 1 && rowsFor(180) === 2 && rowsFor(250) === 3 && rowsFor(320) === 4,
      `110dp ${rowsFor(110)} · 180dp ${rowsFor(180)} · 250dp ${rowsFor(250)} · 320dp ${rowsFor(320)}`)

    // Las paradas se reparten el alto entero: sin el peso en la raíz de la
    // fila volvería el hueco en blanco bajo la última parada.
    const widgetRow = await fs.readFile(
      path.join(projectRoot, 'android', 'app', 'src', 'main', 'res', 'layout',
        'widget_favourites_row.xml'),
      'utf8',
    )
    check('las paradas del widget llenan todo el alto',
      /<FrameLayout[^>]*android:layout_height="0dp"[^>]*android:layout_weight="1"/.test(widgetRow))
    check('por muy grande que se haga no enseña una quinta parada',
      rowsFor(600) === 4)

    // Dos PendingIntent se consideran el mismo cuando coinciden acción, datos y
    // código: los extras NO cuentan. Sin un código por fila, las cuatro paradas
    // acabarían abriendo la primera.
    check('cada parada del widget abre la suya',
      widgetJava.includes('widgetId * (WidgetStore.MAX_STOPS + 1) + index'))

    // Lo que promete el widget: pulsar una parada lleva al aviso de ESA parada,
    // no a su ficha.
    check('pulsar una parada abre «Avisarme del próximo bus»',
      /async function openWidgetStop/.test(main)
        && /openWidgetStop[\s\S]{0,1200}?openPickLine\(stopId, 'tracking'\)/.test(main))

    // Es la MISMA hoja que dentro de la app, con su pregunta de cuál se
    // sustituye cuando ya no caben más avisos. Dos versiones de la misma
    // ventana acabarían ofreciendo cosas distintas.
    check('desde el widget también se puede sustituir el aviso en marcha',
      /openWidgetStop[\s\S]{0,1200}?openPickLine\(stopId, 'tracking'\)/.test(main)
        && !/openWidgetStop[\s\S]{0,1200}?replace-job/.test(main))

    // El widget no tiene refresco propio: si una de estas tres acciones no lo
    // avisa, se queda enseñando un nombre que ya no es el de esa parada.
    const favouriteWrites = main.split('persistFavourites()').slice(1)
    check('guardar, quitar, renombrar y reordenar una parada repintan el widget',
      favouriteWrites.filter((tail) => tail.slice(0, 140).includes('refreshWidget()')).length === 4,
      `${favouriteWrites.length} escrituras de favoritas`)

    // La cuarta escritura es la limpieza de paradas desaparecidas de la red, que
    // corre en el arranque: ahí el repintado va después, en el propio arranque.
    check('el arranque deja el widget al día',
      /dropStaleFavourites\(\)[\s\S]{0,400}?refreshWidget\(\)/.test(main))

    // Pulsar el widget trae la app desde cero o desde segundo plano, y en los
    // dos casos el aviso llegaría antes de que la página tuviera oyentes: la
    // parada se pregunta al arrancar y al volver a primer plano.
    check('el toque en el widget se recoge al abrir y al volver a la app',
      (main.match(/void checkWidgetTap\(\)/g) ?? []).length >= 2)
    check('la parada pulsada se atiende una sola vez',
      widgetTs.includes('Widget.pendingStop()')
        && main.includes('pendingWidgetStopId = null'))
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
    check('rechaza otros formatos y vacíos',
      parseCutDate('2026-07-14') === null && parseCutDate('') === null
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
      const viewSource = await fs.readFile(path.join(projectRoot, 'src', 'traffic-view.ts'), 'utf8')
      check('traffic-view exporta las cuatro funciones acordadas',
        /export function initTrafficCuts\(onChange: \(\) => void\): void/.test(viewSource)
          && /export function refreshTrafficCuts\(\): void/.test(viewSource)
          && /export function renderTrafficCutsNotice\(\): string/.test(viewSource)
          && /export function renderTrafficCutsSection\(\): string/.test(viewSource))
      const serviceSource = await fs.readFile(
        path.join(projectRoot, 'src', 'services', 'traffic-cuts.ts'), 'utf8')
      check('en Android la fuente se pide como texto con CapacitorHttp',
        /CapacitorHttp\.get\(\{[\s\S]{0,400}responseType: 'text'/.test(serviceSource))
      check('la descarga nativa devuelve las cabeceras y la fecha de la fuente sale de ellas',
        /headers: response\.headers/.test(serviceSource) && /sourceModifiedFromHeaders\(headers\)/.test(serviceSource))
      check('la caché envuelve el almacenamiento en try/catch',
        /readCachedCuts[\s\S]{0,200}try \{[\s\S]*?catch/.test(serviceSource)
          && /writeCachedCuts[\s\S]{0,400}try \{[\s\S]*?catch/.test(serviceSource))
    }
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
