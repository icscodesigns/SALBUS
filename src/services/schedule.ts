import JSZip from 'jszip'

import {
  parseGtfsZip,
  readCsv,
  readGtfsRange,
  serviceDateRange,
  serviceDayTypes,
} from './gtfs-parse'
import type {
  CompactSchedule,
  CsvRow,
  GtfsDateRange,
  GtfsRouteRow,
  ScheduleWorkerRequest,
  ScheduleWorkerResponse,
} from './gtfs-parse'
import type { Network } from './network'
import type { Arrival, ScheduleDataset, ServiceDayType } from '../types'
import { holidayOn } from './holidays'

/**
 * Horario programado a partir del GTFS estatico (`public/data/gtfs.zip`).
 *
 * Se usa como REFERENCIA de horario teorico (columna "hora prevista" de la
 * monitorizacion). Los tiempos que se muestran como llegadas provienen de la
 * fuente en tiempo real; solo cuando esta no contesta, y a peticion, la parada
 * enseña los pasos del horario marcados como estimados
 * (`estimateArrivalsFromSchedule`). Nunca se mezclan ambos origenes.
 *
 * Origen: `gtfs-feed.ts` descarga cada pocos dias el feed oficial vigente y
 * lo guarda; el GTFS incluido en la app queda de reserva. El incluido declara
 * servicio dia a dia en `calendar_dates.txt` (un `service_id` por fecha), por lo
 * que caduca: `stale` avisa de ello. Se leen tanto `calendar.txt` como
 * `calendar_dates.txt`, por si el feed descargado usa el primero.
 *
 * Sentidos: cada `route_id` del GTFS es en realidad UN sentido ("Cementerio (295)
 * > Puente Ladrillo (309)"), con el mismo rotulo que publica la red oficial. Se
 * emparejan por ese rotulo, de modo que el horario se puede filtrar por sentido.
 * Sin ese filtro, en una parada por la que pasan los dos sentidos de la linea las
 * salidas de ambos se mezclaban y cualquier paso observado encontraba una hora
 * programada a uno o dos minutos: el desvio salia siempre "en hora" y la medicion
 * no valia para nada.
 *
 * Fuera del hilo de la interfaz: descomprimir el zip y leer `stop_times.txt`
 * (22 MB, medio millon de filas) tardaba 9 s en el hilo principal, con el WebView
 * sin pintar ni atender toques. Esa lectura (`gtfs-parse.ts`) corre en un Web
 * Worker (`schedule.worker.ts`), que devuelve el horario en formato compacto
 * (tablas de textos y arrays tipados, transferidos sin copiar). Aqui solo se
 * reconstruye el `ScheduleDataset` a partir de eso, que es barato. Sin Worker
 * (la prueba en Node) o si este falla, se lee en el propio hilo con el mismo
 * codigo, cediendo el control entre porciones.
 */

/** Lo que acepta `loadSchedule`: la URL del zip incluido o el zip ya descargado. */
export type ScheduleSource = string | ArrayBuffer | Uint8Array | Blob

/**
 * Carga el horario desde una URL (el GTFS incluido, `/data/gtfs.zip`) o desde
 * los bytes de un zip ya en memoria (el feed descargado y guardado por
 * `gtfs-feed.ts`).
 *
 * Los bytes que se pasan no se tocan (el worker recibe una copia): quien llama
 * puede seguir usandolos, por ejemplo para guardarlos.
 */
export async function loadSchedule(
  network: Network | null = null,
  source: ScheduleSource = BUNDLED_GTFS_URL,
): Promise<ScheduleDataset> {
  const bytes = await scheduleSourceBytes(source)
  return buildScheduleDataset(await readCompactSchedule(bytes), network)
}

/** GTFS que viaja dentro de la app: la reserva cuando no hay uno descargado mejor. */
export const BUNDLED_GTFS_URL = '/data/gtfs.zip'

/** Los bytes del zip, venga de una URL o ya en memoria. */
export async function scheduleSourceBytes(source: ScheduleSource): Promise<ArrayBuffer> {
  if (typeof source === 'string') {
    const response = await fetch(source)
    if (!response.ok) {
      throw new Error(`No se pudo descargar el GTFS estatico (HTTP ${response.status}).`)
    }
    return response.arrayBuffer()
  }
  if (source instanceof ArrayBuffer) {
    return source
  }
  if (source instanceof Uint8Array) {
    // Un Uint8Array puede ser una vista de un buffer mayor: se copia lo suyo.
    return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength) as ArrayBuffer
  }
  return source.arrayBuffer()
}

/** Abre un zip GTFS desde una URL o desde sus bytes. */
export async function openGtfsZip(source: ScheduleSource): Promise<JSZip> {
  return JSZip.loadAsync(await scheduleSourceBytes(source))
}

/**
 * Construye el horario a partir de un zip GTFS ya abierto, EN EL HILO ACTUAL.
 * Para no congelar la interfaz, mejor `loadSchedule`, que usa el worker.
 */
export async function scheduleFromZip(zip: JSZip, network: Network | null = null): Promise<ScheduleDataset> {
  return buildScheduleDataset(await parseGtfsZip(zip, { yieldToUi }), network)
}

/**
 * Rango de servicio (`YYYYMMDD`) de un zip, sin leer los pasos por parada. Sirve
 * para decidir entre dos feeds sin pagar la lectura completa de ninguno.
 */
export async function loadScheduleRange(bytes: ArrayBuffer): Promise<GtfsDateRange | null> {
  const viaWorker = await tryWorker<GtfsDateRange | null>('range', bytes)
  return viaWorker.used ? viaWorker.result : readGtfsRange(await JSZip.loadAsync(bytes))
}

/* ------------------------------------------------------------------ *
 * Worker y camino de reserva                                           *
 * ------------------------------------------------------------------ */

/** Si el worker tarda mas que esto se da por colgado (el movil mas lento lee el feed en unos 20 s). */
const WORKER_TIMEOUT_MS = 120_000

/** El worker no se ha podido arrancar o ha fallado por si mismo (no por el contenido del zip). */
class WorkerUnavailableError extends Error {}

/** Tras un fallo del propio worker no se vuelve a intentar en esta sesion. */
let workerBroken = false

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Lanza un worker para un trabajo y lo termina al acabar. */
function runInWorker<T>(kind: ScheduleWorkerRequest['kind'], bytes: ArrayBuffer): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('./schedule.worker.ts', import.meta.url), { type: 'module' })
    } catch (error) {
      reject(new WorkerUnavailableError(error instanceof Error ? error.message : String(error)))
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const finish = (action: () => void) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      worker.terminate()
      action()
    }

    timer = setTimeout(() => finish(() => reject(new Error('El worker del horario no responde.'))), WORKER_TIMEOUT_MS)

    worker.onmessage = (event: MessageEvent<ScheduleWorkerResponse>) => {
      const response = event.data
      finish(() => (response.ok ? resolve(response.result as T) : reject(new Error(response.error ?? 'Error del worker del horario.'))))
    }
    worker.onerror = (event) => {
      event.preventDefault()
      finish(() => reject(new WorkerUnavailableError(event.message || 'Error del worker del horario.')))
    }
    worker.onmessageerror = () => {
      finish(() => reject(new WorkerUnavailableError('El worker del horario devolvio un mensaje ilegible.')))
    }

    try {
      // Sin lista de transferencia: el worker recibe una copia (unos MB, es
      // barato) y los bytes de quien llama siguen siendo suyos.
      worker.postMessage({ kind, bytes } satisfies ScheduleWorkerRequest)
    } catch (error) {
      finish(() => reject(new WorkerUnavailableError(error instanceof Error ? error.message : String(error))))
    }
  })
}

/**
 * Intenta el trabajo en el worker. `used: false` = no hay worker (o ha fallado
 * por si mismo) y hay que hacerlo en el hilo actual. Un fallo de contenido (zip
 * corrupto) o un tiempo agotado se propaga: repetirlo aqui no lo arreglaria.
 */
async function tryWorker<T>(
  kind: ScheduleWorkerRequest['kind'],
  bytes: ArrayBuffer,
): Promise<{ used: true, result: T } | { used: false }> {
  if (workerBroken || typeof Worker === 'undefined') {
    return { used: false }
  }

  try {
    return { used: true, result: await runInWorker<T>(kind, bytes) }
  } catch (error) {
    if (error instanceof WorkerUnavailableError) {
      workerBroken = true
      return { used: false }
    }
    throw error
  }
}

async function readCompactSchedule(bytes: ArrayBuffer): Promise<CompactSchedule> {
  const viaWorker = await tryWorker<CompactSchedule>('schedule', bytes)
  if (viaWorker.used) {
    return viaWorker.result
  }
  return parseGtfsZip(await JSZip.loadAsync(bytes), { yieldToUi })
}

/* ------------------------------------------------------------------ *
 * El horario, a partir del formato compacto                            *
 * ------------------------------------------------------------------ */

/**
 * Reconstruye el `ScheduleDataset` a partir del horario compacto.
 *
 * Los trayectos y los pasos siguen siendo posiciones en arrays tipados: no se
 * crea ningun objeto por paso. Solo se resuelve, por cada ruta, el sentido de
 * la red oficial (que necesita funciones y por eso no puede viajar del worker) y,
 * por cada servicio, su conjunto de tipos de dia.
 */
export function buildScheduleDataset(compact: CompactSchedule, network: Network | null): ScheduleDataset {
  // route_id -> sentido de la red oficial (`${lineId}|uno`), cuando se reconoce.
  const directionKeyByRouteId = mapRoutesToDirections(compact.routeRows, network)
  const routeLineIds = compact.routeLineIds
  const routeDirectionKeys = compact.routeIds.map((routeId) => directionKeyByRouteId.get(routeId) ?? null)
  const serviceDayTypeSets = compact.serviceDays.map((types) => (types ? new Set<ServiceDayType>(types) : null))

  const stopIndexById = new Map<string, number>()
  compact.stopIds.forEach((stopId, index) => stopIndexById.set(stopId, index))

  const { tripRoute, tripService, stopOffsets, passTrip, passClock, clocks } = compact

  // Con nombre propio para poder llamarse a si mismo: las salidas de cabecera de
  // un sentido son las horas programadas en su primera parada, asi que
  // `getDirectionDepartures` no es mas que `getScheduledTimes` con la parada ya
  // resuelta. Una sola implementacion, o las dos respuestas podrian discrepar.
  const dataset: ScheduleDataset = {
    validFrom: formatIsoDate(compact.validFrom),
    validTo: formatIsoDate(compact.validTo),
    stale: isStale(compact.validTo),
    passCount: compact.passCount,

    getScheduledTimes(
      stopId: string,
      lineId: string,
      dayType: ServiceDayType,
      directionKey: string | null = null,
    ): string[] {
      const stop = stopIndexById.get(stopId)
      if (stop === undefined) {
        return []
      }

      const result = new Set<string>()

      for (let pass = stopOffsets[stop]; pass < stopOffsets[stop + 1]; pass += 1) {
        const trip = passTrip[pass]
        const route = tripRoute[trip]
        if (routeLineIds[route] !== lineId) {
          continue
        }

        // Con un sentido elegido se descartan los trayectos de los demas. Los
        // trayectos que no se han podido emparejar con la red oficial se
        // conservan: es preferible una hora de mas que una tabla vacia.
        const routeDirection = routeDirectionKeys[route]
        if (directionKey && routeDirection && routeDirection !== directionKey) {
          continue
        }

        // Si el service_id no aparece en el calendario no se puede clasificar el
        // dia; se incluye para no dejar la tabla vacia.
        const rowDayTypes = serviceDayTypeSets[tripService[trip]]
        if (rowDayTypes && !rowDayTypes.has(dayType)) {
          continue
        }

        result.add(clocks[passClock[pass]])
      }

      return Array.from(result).sort(compareClock)
    },

    /**
     * Salidas de un sentido desde su cabecera.
     *
     * La cabecera es, por definicion, la primera parada del recorrido en la red
     * oficial: `direction.stops[0]`. Consultando ahi con el sentido ya fijado se
     * obtienen las salidas de ese sentido y solo de ese, que es lo que se
     * publica como "horario de la linea".
     *
     * Sin red cargada no hay recorrido del que sacar la cabecera, y entonces no
     * se devuelve nada: inventar una parada daria un horario que parece bueno y
     * no lo es.
     */
    getDirectionDepartures(directionKey: string, dayType: ServiceDayType): string[] {
      const direction = network?.directionByKey.get(directionKey)
      const origin = direction?.stops[0]
      if (!direction || !origin) {
        return []
      }

      return dataset.getScheduledTimes(
        origin.stopId,
        direction.key.split('|')[0],
        dayType,
        direction.key,
      )
    },
  }

  return dataset
}

/**
 * Empareja cada `route_id` del GTFS con el sentido equivalente de la red oficial.
 *
 * Primero por rotulo completo ("Cementerio (295) > Puente Ladrillo (309)"), que
 * cubre los 80 sentidos publicados. Los trayectos que el GTFS trae de mas (29
 * variantes parciales) se asignan por destino dentro de la misma linea.
 */
function mapRoutesToDirections(routes: GtfsRouteRow[], network: Network | null): Map<string, string> {
  const result = new Map<string, string>()
  if (!network) {
    return result
  }

  const byLabel = new Map<string, string>()
  const byDestination = new Map<string, string>()

  for (const line of network.lines) {
    for (const direction of line.directions) {
      byLabel.set(`${line.lineId}#${normalizeLabel(direction.label)}`, direction.key)
      const destinationKey = `${line.lineId}#${normalizeLabel(direction.destination)}`
      if (!byDestination.has(destinationKey)) {
        byDestination.set(destinationKey, direction.key)
      }
    }
  }

  for (const { routeId, lineId, label } of routes) {
    if (!routeId || !label) {
      continue
    }

    const exact = byLabel.get(`${lineId}#${normalizeLabel(label)}`)
    if (exact) {
      result.set(routeId, exact)
      continue
    }

    const destination = label.split('>').slice(1).join('>')
    const guess = byDestination.get(`${lineId}#${normalizeLabel(destination)}`)
    if (guess) {
      result.set(routeId, guess)
    }
  }

  return result
}

/** Sin tildes, sin puntuacion y sin espacios de mas: los rotulos oficiales varian. */
function normalizeLabel(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function compareClock(left: string, right: string): number {
  return left.localeCompare(right)
}

function formatIsoDate(value: string | null): string | null {
  if (!value || value.length !== 8) {
    return null
  }
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
}

/**
 * Caducado = su ultimo dia de servicio ya paso. El propio ultimo dia todavia
 * vale: comparar con la medianoche en que empieza lo daba por caducado un dia
 * antes de tiempo.
 */
function isStale(validTo: string | null, today = new Date()): boolean {
  if (!validTo || validTo.length !== 8) {
    return true
  }
  return validTo < gtfsDate(today)
}

/** `YYYYMMDD` del dia local, el formato de fechas del GTFS. */
export function gtfsDate(at: Date): string {
  return `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, '0')}${String(at.getDate()).padStart(2, '0')}`
}

/**
 * Lo que `gtfs-parse.ts` publica y usan otros: el rango y los tipos de dia (la
 * prueba los llama desde aqui), y la lectura de un CSV del zip (la validacion
 * del feed, que solo lee ficheros pequeños).
 */
export { readCsv as readGtfsCsv, serviceDateRange, serviceDayTypes }
export type { CsvRow as GtfsRow, GtfsDateRange }

/**
 * Tipo de horario del día: en Salamanca los festivos llevan el horario de
 * domingos y festivos aunque caigan entre semana.
 */
export function currentDayType(reference = new Date()): ServiceDayType {
  const day = reference.getDay()
  if (day === 0 || holidayOn(reference)) {
    return 'sunday'
  }
  if (day === 6) {
    return 'saturday'
  }
  return 'weekday'
}

/** Margen con el que se avisa de que una estimacion por horario puede fallar. */
export const SCHEDULE_ESTIMATE_ERROR_MINUTES = 5

/**
 * Proximos pasos programados de las lineas de una parada, con la forma de una
 * llegada.
 *
 * Es el recurso para cuando la fuente en tiempo real no contesta: la persona lo
 * pide a mano en la parada y la pantalla lo marca como estimado (+/- 5 min).
 * Nunca se mezcla con llegadas reales: en cuanto la fuente vuelve a dar datos,
 * la parada vuelve a enseñar solo esos.
 *
 * Cerca de medianoche se miran tambien los pasos del dia siguiente con SU tipo
 * de dia, y las horas de madrugada del dia de hoy (los "25:10" del GTFS, que
 * `toClock` deja en "01:10" y pertenecen al servicio del dia que empezo).
 */
export function estimateArrivalsFromSchedule(
  schedule: ScheduleDataset,
  stopId: string,
  lineIds: string[],
  now = new Date(),
  horizonMinutes = 90,
  perLine = 3,
): Arrival[] {
  const nowMinutes = now.getHours() * 60 + now.getMinutes()
  const today = currentDayType(now)
  const tomorrow = currentDayType(new Date(now.getTime() + 24 * 60 * 60_000))
  const result: Arrival[] = []

  for (const lineId of lineIds) {
    const minutesAhead = new Set<number>()

    for (const clock of schedule.getScheduledTimes(stopId, lineId, today)) {
      const at = clockToMinutes(clock)
      const diff = at - nowMinutes
      if (diff >= 0 && diff <= horizonMinutes) {
        minutesAhead.add(diff)
      } else if (at < 5 * 60 && diff + 1440 <= horizonMinutes) {
        minutesAhead.add(diff + 1440)
      }
    }

    if (nowMinutes + horizonMinutes >= 1440) {
      for (const clock of schedule.getScheduledTimes(stopId, lineId, tomorrow)) {
        const diff = clockToMinutes(clock) + 1440 - nowMinutes
        if (diff <= horizonMinutes) {
          minutesAhead.add(diff)
        }
      }
    }

    const next = Array.from(minutesAhead).sort((left, right) => left - right).slice(0, perLine)
    for (const minutesUntil of next) {
      result.push({
        stopId,
        lineId,
        minutesUntil,
        status: 'scheduled',
        estimatedClock: formatMinutesOfDay(nowMinutes + minutesUntil),
        observedAt: now.getTime(),
      })
    }
  }

  return result.sort((left, right) => left.minutesUntil - right.minutesUntil)
}

function clockToMinutes(clock: string): number {
  const [hours, minutes] = clock.split(':').map((part) => Number.parseInt(part, 10))
  return hours * 60 + minutes
}

function formatMinutesOfDay(total: number): string {
  const wrapped = ((total % 1440) + 1440) % 1440
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`
}
