import type { Arrival, StopFeed, StopFeedStatus } from '../types'

/**
 * Lectura del panel de llegadas de la fuente oficial.
 *
 * Vive aparte del cliente HTTP a proposito: aqui no hay red ni Capacitor, solo
 * texto que entra y datos que salen. Asi las pruebas de Node (`npm test`) y el
 * registrador en vivo (`tools/punctuality-live.mjs`) usan EXACTAMENTE el mismo
 * parser que la aplicacion, en vez de una copia que se va quedando atras.
 *
 * LA FUENTE CAMBIO. Hasta 2026 la web oficial pintaba el panel en el propio
 * HTML (`id="arrival_times_results"`, una fila por linea con "N minutos" o
 * "LLEGANDO A PARADA") y este modulo la raspaba. El sitio se rehizo en Next.js:
 * el HTML ya no trae ninguna llegada —las pinta el navegador despues— y el
 * raspado devolvia siempre "La respuesta no contiene el panel de llegadas",
 * que en pantalla es el "Sin conexion" de todas las paradas.
 *
 * Ahora se lee el JSON de `/api/siri/arrivals?stop=<parada>`, que es lo que
 * pide la propia web. Es la misma informacion pero mejor: en vez de un contador
 * de minutos ya redondeado trae la HORA de paso prevista, y ademas el vehiculo,
 * su posicion, su distancia a la parada y el desvio sobre el horario.
 */

/** Forma de una fila del JSON oficial. Todos los campos llegan como texto. */
interface SiriArrival {
  lineCode?: string
  lineName?: string
  /** Distancia del vehiculo a la parada, "1234 m". */
  distance?: string
  /** Hora de paso prevista, ISO con huso: "2026-09-19T12:00:00+02:00". */
  expectedArrival?: string
  /** Hora de paso programada, ISO SIN huso (hora local de Salamanca). */
  aimedArrival?: string
  vehicleId?: string
  /** Rumbo del vehiculo en grados, "184". */
  bearing?: string
  /** Velocidad del vehiculo en m/s, "12.22". */
  speed?: string
  longitude?: string
  latitude?: string
  directionName?: string
  /** Desvio sobre el horario, duracion ISO-8601 con signo: "-PT8M", "PT1M". */
  delay?: string
}

/**
 * Un retraso mayor que esto (en cualquier sentido) no es un retraso: es una
 * hora programada de otra expedicion o un reloj roto. Se descarta.
 */
const MAX_DELAY_MINUTES = 180

/** Velocidad maxima creible de un autobus urbano, en km/h. */
const MAX_SPEED_KMH = 130

/**
 * Hasta que distancia se considera que el autobus esta ENTRANDO en la parada.
 *
 * Es el mismo umbral con el que la web oficial pinta en verde la tarjeta.
 */
const ARRIVING_DISTANCE_METERS = 200

/**
 * Y hasta cuantos minutos, ademas de la distancia.
 *
 * La distancia SOLA no sirve, y no es un detalle: en una cabecera el autobus
 * que acaba de terminar el trayecto esta a veinte metros de la parada pero no
 * sale hasta dentro de nueve minutos. Marcarlo "llegando" solo por la distancia
 * pondria "Llegando" en pantalla al lado de un tiempo de nueve minutos.
 */
const ARRIVING_MAX_MINUTES = 1

/** Huso de la fuente: las horas sin huso son hora local de Salamanca. */
const SOURCE_TIME_ZONE = 'Europe/Madrid'

/**
 * Validacion de filas: una hora prevista mas alla de este margen no es un paso
 * real sino un dato absurdo de la fuente (reloj del vehiculo roto, expedicion
 * de otro dia). Seis horas hacia delante y media hora hacia atras.
 */
const MAX_FUTURE_MS = 6 * 60 * 60_000
const MAX_PAST_MS = 30 * 60_000

/** Un codigo de linea razonable: corto y de caracteres normales ("4", "N1", "C-2"). */
const LINE_CODE_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._/-]{0,7}$/u

/**
 * Convierte la respuesta de `/api/siri/arrivals` en el feed de una parada.
 *
 * `observedAt` existe para las pruebas: los minutos salen de restar la hora
 * prevista al instante de la consulta, asi que sin poder fijar ese instante no
 * habria forma de comprobar nada contra un fixture.
 */
export function parseStopFeed(stopId: string, body: string, observedAt: number = Date.now()): StopFeed {
  if (looksLikeChallenge(body)) {
    return buildFeed(stopId, 'throttled', [], null, 'La fuente del operador esta pidiendo verificacion. Reintentando…')
  }

  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    return buildFeed(stopId, 'error', [], null, 'La fuente del operador no devolvio datos legibles.')
  }

  if (!payload || typeof payload !== 'object') {
    return buildFeed(stopId, 'error', [], null, 'La fuente del operador no devolvio datos legibles.')
  }

  // La API contesta `{"error":"..."}` con un 400 cuando falta la parada.
  const declaredError = (payload as { error?: unknown }).error
  if (typeof declaredError === 'string' && declaredError) {
    return buildFeed(stopId, 'error', [], null, declaredError)
  }

  const rows = (payload as { data?: unknown }).data
  if (!Array.isArray(rows)) {
    return buildFeed(stopId, 'error', [], null, 'La respuesta de la fuente del operador no trae llegadas.')
  }

  const arrivals: Arrival[] = []

  /*
   * Una misma expedicion puede venir DOS VECES: la fuente publica cada paso por
   * sentido, y en una cabecera el mismo vehiculo figura a la vez como el que
   * llega y como el que sale. Cuando las dos filas caen en el mismo minuto son
   * la misma cosa contada dos veces, y en pantalla serian dos renglones
   * identicos; cuando caen en minutos distintos (llega a y cuarto, sale a y
   * media) son dos pasos de verdad por esa parada y los dos interesan.
   */
  const seen = new Set<string>()

  for (const row of rows as SiriArrival[]) {
    if (!row || typeof row !== 'object') {
      continue
    }

    const lineId = typeof row.lineCode === 'string' ? row.lineCode.trim() : ''
    if (!lineId || !LINE_CODE_PATTERN.test(lineId)) {
      continue
    }

    const realAt = parseInstant(row.expectedArrival)
    const aimedAt = parseInstant(row.aimedArrival)
    const expectedAt = realAt ?? aimedAt
    if (expectedAt === null) {
      continue
    }

    // Datos absurdos: demasiado lejos en el futuro o ya pasados hace rato.
    if (expectedAt - observedAt > MAX_FUTURE_MS || observedAt - expectedAt > MAX_PAST_MS) {
      continue
    }

    const minutesUntil = Math.max(0, Math.round((expectedAt - observedAt) / 60_000))
    const distanceMeters = parseDistance(row.distance)

    // Sin identificador de vehiculo, el sentido es lo unico que distingue las
    // dos caras de una cabecera, asi que hace de sustituto.
    const key = `${lineId}|${row.vehicleId ?? row.directionName ?? ''}|${minutesUntil}`
    if (seen.has(key)) {
      continue
    }
    seen.add(key)

    const arriving =
      minutesUntil <= 0 ||
      (distanceMeters !== null &&
        distanceMeters <= ARRIVING_DISTANCE_METERS &&
        minutesUntil <= ARRIVING_MAX_MINUTES)

    const arrival: Arrival = {
      stopId,
      lineId,
      minutesUntil,
      status: arriving ? 'arriving' : 'scheduled',
      // La hora de paso ya no se deduce sumando minutos: la dice la fuente.
      estimatedClock: formatClock(expectedAt),
      observedAt,
    }

    // Detalle extra (funciones avanzadas). Solo se anade lo que viene y tiene
    // sentido: un campo ausente es "no se sabe", nunca un cero inventado.
    if (distanceMeters !== null && distanceMeters >= 0) {
      arrival.distanceMeters = distanceMeters
    } else if (distanceMeters !== null && distanceMeters < 0) {
      // Distancia NEGATIVA: la fuente sigue listando un autobús que ya ha
      // pasado la parada. No es una distancia que enseñar, pero el seguimiento
      // la necesita para saber que esa parada ya la ha dejado atrás.
      arrival.pastStopMeters = -distanceMeters
    }
    const delayMinutes = resolveDelayMinutes(realAt, aimedAt, row.delay)
    if (delayMinutes !== null) {
      arrival.delayMinutes = delayMinutes
    }
    if (aimedAt !== null) {
      arrival.aimedClock = formatClock(aimedAt)
    }
    const speedKmh = speedToKmh(row.speed)
    if (speedKmh !== null) {
      arrival.speedKmh = speedKmh
    }
    if (typeof row.vehicleId === 'string' && row.vehicleId.trim()) {
      arrival.vehicleId = row.vehicleId.trim()
    }
    const bearing = parseNumber(row.bearing)
    if (bearing !== null && bearing >= 0 && bearing <= 360) {
      arrival.bearing = bearing
    }
    const lat = parseNumber(row.latitude)
    const lon = parseNumber(row.longitude)
    if (isPlausibleCoordinate(lat, lon)) {
      arrival.lat = lat as number
      arrival.lon = lon as number
    }

    arrivals.push(arrival)
  }

  arrivals.sort((left, right) => left.minutesUntil - right.minutesUntil)

  if (arrivals.length === 0) {
    return buildFeed(stopId, 'empty', [], null, 'Ahora mismo no circula ninguna linea por esta parada.')
  }

  return buildFeed(stopId, 'ok', arrivals, null, null)
}

/**
 * Es esto el muro de verificacion de Cloudflare en vez de una respuesta?
 *
 * Importa distinguirlo porque NO es un fallo: es la fuente diciendo que se le
 * esta pidiendo demasiado. Llega como un 403 con una pagina HTML, y tratarlo
 * como error dejaba la parada en "Sin conexion" y tiraba por el desague el
 * ultimo dato bueno, cuando lo que toca es esperar y conservarlo.
 */
export function looksLikeChallenge(body: string): boolean {
  if (!body) {
    return false
  }

  return (
    body.includes('_cf_chl_opt') ||
    body.includes('/cdn-cgi/challenge-platform') ||
    body.includes('<title>Just a moment...</title>')
  )
}

/**
 * Retraso en minutos enteros (negativo = adelantado), o `null` si no se sabe.
 *
 * Se prefiere RESTAR la hora prevista a la programada, que es exacto; el campo
 * `delay` de la fuente (duracion ISO con signo) solo se usa si falta alguna de
 * las dos horas. Un valor desmedido (mas de tres horas) se descarta.
 */
export function resolveDelayMinutes(
  expectedAt: number | null,
  aimedAt: number | null,
  delay: string | undefined,
): number | null {
  let minutes: number | null = null
  if (expectedAt !== null && aimedAt !== null) {
    minutes = roundHalfAway((expectedAt - aimedAt) / 60_000)
  } else {
    minutes = parseIsoDurationMinutes(delay)
  }

  if (minutes === null || !Number.isFinite(minutes) || Math.abs(minutes) > MAX_DELAY_MINUTES) {
    return null
  }
  // Sin "-0": un adelanto de medio minuto redondeado es simplemente "en hora".
  return minutes === 0 ? 0 : minutes
}

/**
 * Duracion ISO-8601 con signo -> minutos enteros: "PT34M" -> 34,
 * "-PT2M" -> -2, "PT1M30S" -> 2, "PT0S" -> 0. `null` si no se entiende.
 */
export function parseIsoDurationMinutes(value: string | undefined): number | null {
  if (typeof value !== 'string') {
    return null
  }

  const match = /^([+-])?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:[.,]\d+)?)S)?)?$/i.exec(value.trim())
  // "P" o "PT" a secas no dicen nada.
  if (!match || match.slice(2).every((part) => part === undefined)) {
    return null
  }

  const [, sign, days, hours, minutes, seconds] = match
  const total =
    Number(days ?? 0) * 1440 +
    Number(hours ?? 0) * 60 +
    Number(minutes ?? 0) +
    Number((seconds ?? '0').replace(',', '.')) / 60
  if (!Number.isFinite(total)) {
    return null
  }

  const rounded = roundHalfAway(total)
  return sign === '-' && rounded !== 0 ? -rounded : rounded
}

/** Velocidad de la fuente (m/s, como texto) -> km/h enteros. `null` si no vale. */
export function speedToKmh(value: string | number | undefined): number | null {
  const metersPerSecond = typeof value === 'number' ? value : parseNumber(value)
  if (metersPerSecond === null || !Number.isFinite(metersPerSecond) || metersPerSecond < 0) {
    return null
  }

  const kmh = Math.round(metersPerSecond * 3.6)
  return kmh > MAX_SPEED_KMH ? null : kmh
}

/** Tipo de dato de un chip de "Funciones avanzadas". */
export type ArrivalDetailKind = 'delay' | 'aimed' | 'distance' | 'speed'

/**
 * Chip de "Funciones avanzadas": `text` es lo que se ve ("+34 min"), `label`
 * la frase completa para lectores de pantalla ("34 minutos de retraso") y
 * `tone` el color: `late` (3 min o mas de retraso), `ok` (en hora) o neutro.
 */
export interface ArrivalDetailChip {
  kind: ArrivalDetailKind
  text: string
  label: string
  tone: 'neutral' | 'ok' | 'late'
}

/**
 * Datos extra de una llegada para "Funciones avanzadas", un chip por dato y en
 * este orden: retraso, hora programada, distancia y velocidad.
 *
 * Devuelve `null` si la llegada no trae ningun dato extra (por ejemplo, las que
 * construye el servicio nativo o el horario): entonces no se pinta nada.
 */
export function describeArrivalDetail(
  arrival: Pick<Arrival, 'delayMinutes' | 'aimedClock' | 'distanceMeters' | 'speedKmh'>,
): ArrivalDetailChip[] | null {
  const chips: ArrivalDetailChip[] = []
  const minutes = arrival.delayMinutes

  if (typeof minutes === 'number' && Number.isFinite(minutes)) {
    const whole = Math.round(Math.abs(minutes))
    const unit = whole === 1 ? 'minuto' : 'minutos'
    if (Math.abs(minutes) < 1) {
      chips.push({ kind: 'delay', text: 'En hora', label: 'Va en hora', tone: 'ok' })
    } else if (minutes > 0) {
      chips.push({
        kind: 'delay',
        text: `+${whole} min`,
        label: `${whole} ${unit} de retraso`,
        tone: minutes >= 3 ? 'late' : 'neutral',
      })
    } else {
      // Signo menos tipografico (U+2212): el guion corto parece un guion.
      chips.push({ kind: 'delay', text: `−${whole} min`, label: `${whole} ${unit} adelantado`, tone: 'neutral' })
    }
  }

  if (typeof arrival.aimedClock === 'string' && /^\d{2}:\d{2}$/.test(arrival.aimedClock)) {
    chips.push({
      kind: 'aimed',
      text: `Prog. ${arrival.aimedClock}`,
      label: `Hora programada ${arrival.aimedClock}`,
      tone: 'neutral',
    })
  }

  const distance = formatDistance(arrival.distanceMeters)
  if (distance) {
    chips.push({ kind: 'distance', text: distance, label: `A ${distance} de la parada`, tone: 'neutral' })
  }

  const speed = arrival.speedKmh
  if (typeof speed === 'number' && Number.isFinite(speed) && speed >= 0) {
    const kmh = Math.round(speed)
    chips.push(kmh > 0
      ? { kind: 'speed', text: `${kmh} km/h`, label: `Circula a ${kmh} km/h`, tone: 'neutral' }
      : { kind: 'speed', text: 'Parado', label: 'Autobús parado', tone: 'neutral' })
  }

  return chips.length > 0 ? chips : null
}

/** 640 -> "640 m"; 6341 -> "6,3 km"; 12000 -> "12 km". `null` si no vale. */
export function formatDistance(meters: number | undefined): string | null {
  if (typeof meters !== 'number' || !Number.isFinite(meters) || meters < 0) {
    return null
  }

  if (meters < 1000) {
    return `${Math.round(meters)} m`
  }

  const km = Math.round(meters / 100) / 10
  return `${String(km).replace('.', ',')} km`
}

/** Redondeo simetrico: 1,5 -> 2 y -1,5 -> -2 (Math.round daria -1). */
function roundHalfAway(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value))
}

/** "12.22" -> 12.22; acepta coma decimal. `null` si no es un numero. */
function parseNumber(value: string | undefined): number | null {
  if (typeof value !== 'string' || !value.trim()) {
    return null
  }

  const number = Number(value.trim().replace(',', '.'))
  return Number.isFinite(number) ? number : null
}

/** Coordenadas con sentido: dentro de rango y no el (0, 0) de un GPS sin fijar. */
function isPlausibleCoordinate(lat: number | null, lon: number | null): boolean {
  return (
    lat !== null && lon !== null &&
    Math.abs(lat) <= 90 && Math.abs(lon) <= 180 &&
    !(Math.abs(lat) < 0.001 && Math.abs(lon) < 0.001)
  )
}

/** "1234 m" -> 1234. `null` si no viene o no se entiende. */
function parseDistance(value: string | undefined): number | null {
  if (typeof value !== 'string') {
    return null
  }

  const match = value.match(/-?\d+/)
  if (!match) {
    return null
  }

  const meters = Number.parseInt(match[0], 10)
  return Number.isFinite(meters) ? meters : null
}

/**
 * ISO-8601 con o sin huso, el MISMO patron que `ArrivalsClient.INSTANT_PATTERN`
 * en el cliente nativo: "2026-09-19T12:00", "...:00", "...:00.123456" (o con
 * coma), espacio en vez de "T", y huso opcional "Z", "+02:00", "+0200" o "+02".
 * Asi la web y el servicio Android aceptan y rechazan exactamente lo mismo.
 */
const INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:[.,](\d+))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/

function parseInstant(value: string | undefined): number | null {
  if (typeof value !== 'string' || !value) {
    return null
  }

  const match = INSTANT_PATTERN.exec(value.trim())
  if (!match) {
    return null
  }

  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fractionText, offsetText] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const hour = Number(hourText)
  const minute = Number(minuteText)
  const second = Number(secondText ?? 0)
  // La fraccion de segundo cuenta: sin ella, un paso a 7,505 min se quedaria en
  // 7,49 y el redondeo mostraria 7 en vez de 8. Se toman los milisegundos (los
  // tres primeros digitos, con ceros a la derecha si hay menos) y se ignora el
  // resto. El cliente nativo (ArrivalsClient.parseInstant) hace lo mismo.
  const millis = fractionText ? Number(fractionText.slice(0, 3).padEnd(3, '0')) : 0

  // Una fecha imposible (30 de febrero, 24:00, mes 13) no se corrige en
  // silencio: `Date.UTC` la desbordaria a otro dia, y el cliente nativo
  // (SimpleDateFormat estricto) la rechaza.
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  const check = new Date(wallAsUtc)
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    return null
  }

  if (offsetText === 'Z') {
    return wallAsUtc + millis
  }

  if (offsetText) {
    const digits = offsetText.slice(1).replace(':', '')
    const offsetHours = Number(digits.slice(0, 2))
    const offsetMinutes = digits.length > 2 ? Number(digits.slice(2, 4)) : 0
    if (offsetHours > 14 || offsetMinutes > 59) {
      return null
    }
    const sign = offsetText[0] === '-' ? -1 : 1
    return wallAsUtc + millis - sign * (offsetHours * 60 + offsetMinutes) * 60_000
  }

  // Sin huso, la hora es la local de Salamanca. `Date.parse` la leeria en la
  // zona del dispositivo, y un movil con otra zona (o el contenedor de las
  // pruebas, en UTC) desplazaria la hora de paso.
  const instant = madridWallClockToEpoch(year, month, day, hour, minute, second)
  if (instant !== null) {
    return instant + millis
  }

  // Sin Intl con husos: lo mejor que hay es la zona del dispositivo.
  return new Date(year, month - 1, day, hour, minute, second).getTime() + millis
}

let madridFormatter: Intl.DateTimeFormat | null | undefined

/** Formateador de componentes en Europe/Madrid, o `null` si `Intl` no lo soporta. */
function getMadridFormatter(): Intl.DateTimeFormat | null {
  if (madridFormatter === undefined) {
    try {
      madridFormatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: SOURCE_TIME_ZONE,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    } catch {
      madridFormatter = null
    }
  }

  return madridFormatter
}

/** Componentes de pared de un instante en Madrid. */
function madridParts(epochMs: number): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
} | null {
  const formatter = getMadridFormatter()
  if (!formatter) {
    return null
  }

  const values: Record<string, number> = {}
  for (const part of formatter.formatToParts(new Date(epochMs))) {
    if (part.type !== 'literal') {
      values[part.type] = Number(part.value)
    }
  }

  // Algunos motores dan "24" a medianoche aun con h23.
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour === 24 ? 0 : values.hour,
    minute: values.minute,
    second: values.second,
  }
}

/** Desfase (ms) de Madrid respecto a UTC en un instante: +1 h en invierno, +2 h en verano. */
function madridOffsetMs(epochMs: number): number | null {
  const parts = madridParts(epochMs)
  if (!parts) {
    return null
  }

  const wallAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return wallAsUtc - Math.floor(epochMs / 1000) * 1000
}

/**
 * Hora de pared de Madrid -> instante UTC.
 *
 * Se parte de leer la hora como si fuera UTC y se le resta el desfase de Madrid;
 * como el desfase depende del propio instante, se recalcula una vez con el
 * resultado para acertar al lado correcto de un cambio de hora. En la hora que
 * no existe (salto de primavera) y en la que se repite (otono) gana el primer
 * desfase estable, que es el comportamiento habitual de las librerias de fechas.
 */
function madridWallClockToEpoch(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  if (!Number.isFinite(wallAsUtc)) {
    return null
  }

  const firstOffset = madridOffsetMs(wallAsUtc)
  if (firstOffset === null) {
    return null
  }

  let guess = wallAsUtc - firstOffset
  const secondOffset = madridOffsetMs(guess)
  if (secondOffset !== null && secondOffset !== firstOffset) {
    guess = wallAsUtc - secondOffset
  }

  return guess
}

export function buildFeed(
  stopId: string,
  status: StopFeedStatus,
  arrivals: Arrival[],
  stopName: string | null,
  message: string | null,
): StopFeed {
  return { stopId, stopName, status, arrivals, fetchedAt: Date.now(), message }
}

/** "HH:MM" en la hora de Salamanca, sea cual sea la zona del dispositivo. */
function formatClock(epochMs: number): string {
  const parts = madridParts(epochMs)
  if (parts) {
    return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`
  }

  // Sin Intl con husos: lo mejor que hay es la hora local del dispositivo.
  const date = new Date(epochMs)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
