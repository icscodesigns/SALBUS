import JSZip from 'jszip'
import Papa from 'papaparse'

import type { ServiceDayType } from '../types'

/**
 * Lectura pesada del GTFS: descomprimir el zip, leer los CSV y construir los
 * indices. Es la parte que NO puede correr en el hilo de la interfaz.
 *
 * Medido en un emulador Android: `stop_times.txt` pesa 22 MB (543.838 filas) y
 * leerlo con `Papa.parse(..., { header: true })` en el hilo principal fue UNA
 * tarea larga de 9,4 s. Durante ella el WebView no pinta, no dispara
 * temporizadores y no atiende toques: la pantalla de carga "congelada".
 *
 * Por eso este modulo no sabe nada de la red de la app ni del DOM. Lo ejecuta
 * `schedule.worker.ts` (un Web Worker) y devuelve un resultado COMPACTO
 * (`CompactSchedule`): tablas de textos y arrays tipados que viajan al hilo
 * principal como Transferables, sin copia y sin deserializar cientos de miles de
 * objetos. `schedule.ts` reconstruye con eso el `ScheduleDataset`. Cuando no hay
 * Worker (la prueba en Node) o este falla, `schedule.ts` llama a las mismas
 * funciones en el propio hilo.
 */

export type CsvRow = Record<string, string | undefined>

/** Una fila de routes.txt, con lo unico que hace falta para emparejar sentidos. */
export interface GtfsRouteRow {
  routeId: string
  /** `route_short_name` (o el `route_id` si no lo trae): el numero de linea. */
  lineId: string
  /** `route_long_name`: "Cementerio (295) > Puente Ladrillo (309)". */
  label: string
}

/** Rango de fechas de servicio de un feed, en `YYYYMMDD`. */
export interface GtfsDateRange {
  from: string
  to: string
}

/**
 * El horario en formato compacto.
 *
 * Los trayectos y los pasos no son objetos sino posiciones en arrays tipados:
 *   - `tripRoute[t]` / `tripService[t]`: indices en `routeIds` y `services`.
 *   - los pasos de la parada `s` (indice en `stopIds`) ocupan las posiciones
 *     `stopOffsets[s] .. stopOffsets[s + 1]` de `passTrip` y `passClock`.
 *   - `passTrip[i]` es el trayecto (indice) y `passClock[i]`, la hora (indice en
 *     `clocks`, que son textos "HH:MM" ya normalizados).
 * Dentro de cada parada los pasos conservan el orden del fichero.
 */
export interface CompactSchedule {
  /** Filas de routes.txt en su orden (las que traen route_id), para emparejar sentidos. */
  routeRows: GtfsRouteRow[]
  /** route_id distintos, y la linea de cada uno (si se repite, vale la ultima fila). */
  routeIds: string[]
  routeLineIds: string[]
  /** service_id usados por los trayectos y, en paralelo, los tipos de dia en que circulan (null = no estan en el calendario). */
  services: string[]
  serviceDays: Array<ServiceDayType[] | null>
  /** Rango de servicio en `YYYYMMDD`. */
  validFrom: string | null
  validTo: string | null
  tripRoute: Uint32Array
  tripService: Uint32Array
  stopIds: string[]
  stopOffsets: Uint32Array
  passTrip: Uint32Array
  passClock: Uint32Array
  clocks: string[]
  /** Pasos por parada leidos: cero es un feed inservible. */
  passCount: number
}

/** Lo que se le pide al worker: leer el horario entero o solo el rango de servicio. */
export type ScheduleWorkerRequest = {
  kind: 'schedule' | 'range'
  bytes: ArrayBuffer
}

/** Su respuesta: `result` es un `CompactSchedule` o un `GtfsDateRange | null`, segun lo pedido. */
export interface ScheduleWorkerResponse {
  ok: boolean
  result?: unknown
  error?: string
}

export interface ParseOptions {
  /**
   * Se espera entre porciones del trabajo para devolver el control al hilo de la
   * interfaz. El Worker no la necesita; el camino de reserva, en el hilo
   * principal, si.
   */
  yieldToUi?: () => Promise<void>
}

/* ------------------------------------------------------------------ *
 * Lectura de ficheros                                                  *
 * ------------------------------------------------------------------ */

/** Lee un fichero CSV del zip (vacio si no esta). Es para los ficheros pequeños. */
export async function readCsv(zip: JSZip, fileName: string): Promise<CsvRow[]> {
  const file = zip.file(fileName)
  if (!file) {
    return []
  }

  const parsed = Papa.parse<CsvRow>(await file.async('text'), {
    header: true,
    skipEmptyLines: true,
  })

  return parsed.data
}

export function text(value: string | undefined): string {
  return String(value ?? '').trim()
}

/** Normaliza "7:05:00" o "25:10:00" a "HH:MM" en rango 00-23. */
export function toClock(value: string): string | null {
  const parts = value.split(':')
  if (parts.length < 2) {
    return null
  }

  const hours = Number.parseInt(parts[0], 10)
  const minutes = Number.parseInt(parts[1], 10)
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) {
    return null
  }

  return `${String(hours % 24).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

/**
 * Recorre las filas de un CSV sin construir un objeto por fila.
 *
 * La primera fila (la cabecera) tambien se entrega. Si el texto no tiene
 * comillas, ningun salto de linea puede ir dentro de un campo y se puede cortar
 * por lineas: se lee a porciones y entre una y otra se cede el control
 * (`yieldToUi`), en vez de un unico bloque de segundos. Con comillas se lee
 * entero, como siempre.
 */
async function forEachCsvRow(
  content: string,
  onRow: (cells: string[]) => void,
  yieldToUi?: () => Promise<void>,
): Promise<void> {
  if (content.includes('"')) {
    Papa.parse<string[]>(content, {
      skipEmptyLines: true,
      step: (result) => onRow(result.data),
    })
    return
  }

  let start = 0
  let delimiter: string | undefined
  let newline: LineBreak | undefined
  while (start < content.length) {
    let end = Math.min(start + CSV_SLICE_CHARS, content.length)
    if (end < content.length) {
      const lineBreak = content.indexOf('\n', end)
      end = lineBreak === -1 ? content.length : lineBreak + 1
    }

    // El separador y el salto de linea se deducen de la primera porcion y se
    // fijan para las demas: todas son del mismo fichero.
    const parsed = Papa.parse<string[]>(content.slice(start, end), {
      skipEmptyLines: true,
      delimiter,
      newline,
    })
    delimiter = parsed.meta.delimiter
    newline = parsed.meta.linebreak as LineBreak
    for (const cells of parsed.data) {
      onRow(cells)
    }

    start = end
    if (yieldToUi && start < content.length) {
      await yieldToUi()
    }
  }
}

type LineBreak = '\r' | '\n' | '\r\n'

/** Unos 30.000 pasos por porcion: lo bastante pequeña para no bloquear y lo bastante grande para ir rapido. */
const CSV_SLICE_CHARS = 1_500_000

/* ------------------------------------------------------------------ *
 * Construccion del horario compacto                                    *
 * ------------------------------------------------------------------ */

/** Lee el zip entero y devuelve el horario compacto. */
export async function parseGtfsZip(zip: JSZip, options: ParseOptions = {}): Promise<CompactSchedule> {
  const [routes, trips, calendar, calendarDates] = await Promise.all([
    readCsv(zip, 'routes.txt'),
    readCsv(zip, 'trips.txt'),
    readCsv(zip, 'calendar.txt'),
    readCsv(zip, 'calendar_dates.txt'),
  ])

  // route_id -> route_short_name (el numero de linea que usa la app). Una tabla
  // de route_id distintos con su indice, y las filas tal cual para emparejar
  // sentidos con la red oficial en el hilo principal.
  const routeRows: GtfsRouteRow[] = []
  const routeIds: string[] = []
  const routeLineIds: string[] = []
  const routeIndexById = new Map<string, number>()
  for (const row of routes) {
    const routeId = text(row.route_id)
    if (!routeId) {
      continue
    }
    const lineId = text(row.route_short_name) || routeId
    routeRows.push({ routeId, lineId, label: text(row.route_long_name) })

    const known = routeIndexById.get(routeId)
    if (known === undefined) {
      routeIndexById.set(routeId, routeIds.length)
      routeIds.push(routeId)
      routeLineIds.push(lineId)
    } else {
      routeLineIds[known] = lineId
    }
  }

  // trip_id -> posicion. Solo entran los trayectos de una linea conocida; si un
  // trip_id se repite vale el ultimo, como al rellenar un Map.
  const tripIndexById = new Map<string, number>()
  const tripRoute: number[] = []
  const tripService: number[] = []
  const services: string[] = []
  const serviceIndexById = new Map<string, number>()
  for (const row of trips) {
    const tripId = text(row.trip_id)
    const route = routeIndexById.get(text(row.route_id))
    if (!tripId || route === undefined) {
      continue
    }

    const serviceId = text(row.service_id)
    let service = serviceIndexById.get(serviceId)
    if (service === undefined) {
      service = services.length
      serviceIndexById.set(serviceId, service)
      services.push(serviceId)
    }

    const known = tripIndexById.get(tripId)
    if (known === undefined) {
      tripIndexById.set(tripId, tripRoute.length)
      tripRoute.push(route)
      tripService.push(service)
    } else {
      tripRoute[known] = route
      tripService[known] = service
    }
  }

  // Tipos de dia de cada service_id: de los dias de la semana de calendar.txt
  // y de las fechas sueltas de calendar_dates.txt. El feed incluido solo trae
  // lo segundo (un service_id por fecha); otros feeds traen lo primero.
  const dayTypesByServiceId = serviceDayTypes(calendar, calendarDates)
  const serviceDays = services.map((serviceId) => {
    const set = dayTypesByServiceId.get(serviceId)
    return set ? Array.from(set) : null
  })
  const range = serviceDateRange(calendar, calendarDates)

  // Pasos: una fila por (trayecto, parada). Se guardan en columnas de numeros y
  // despues se agrupan por parada.
  const stopIds: string[] = []
  const stopIndexById = new Map<string, number>()
  const clocks: string[] = []
  const clockIndexByRaw = new Map<string, number>()
  const rowTrip: number[] = []
  const rowStop: number[] = []
  const rowClock: number[] = []

  const file = zip.file('stop_times.txt')
  if (file) {
    let columns: { trip: number, stop: number, departure: number, arrival: number } | null = null
    const cell = (cells: string[], column: number) => (column < 0 ? '' : text(cells[column]))

    await forEachCsvRow(await file.async('text'), (cells) => {
      if (!columns) {
        columns = {
          trip: cells.indexOf('trip_id'),
          stop: cells.indexOf('stop_id'),
          departure: cells.indexOf('departure_time'),
          arrival: cells.indexOf('arrival_time'),
        }
        return
      }

      const tripId = cell(cells, columns.trip)
      const stopId = cell(cells, columns.stop)
      if (!tripId || !stopId) {
        return
      }
      const trip = tripIndexById.get(tripId)
      if (trip === undefined) {
        return
      }

      // La misma hora se repite miles de veces: se normaliza una sola vez.
      const raw = cell(cells, columns.departure) || cell(cells, columns.arrival)
      let clock = clockIndexByRaw.get(raw)
      if (clock === undefined) {
        const normalized = toClock(raw)
        if (normalized === null) {
          clock = -1
        } else {
          const known = clocks.indexOf(normalized)
          clock = known === -1 ? clocks.push(normalized) - 1 : known
        }
        clockIndexByRaw.set(raw, clock)
      }
      if (clock < 0) {
        return
      }

      let stop = stopIndexById.get(stopId)
      if (stop === undefined) {
        stop = stopIds.length
        stopIndexById.set(stopId, stop)
        stopIds.push(stopId)
      }

      rowTrip.push(trip)
      rowStop.push(stop)
      rowClock.push(clock)
    }, options.yieldToUi)
  }

  // Agrupar por parada (ordenacion por conteo, estable: dentro de una parada los
  // pasos siguen en el orden del fichero).
  const passCount = rowTrip.length
  const stopOffsets = new Uint32Array(stopIds.length + 1)
  for (let index = 0; index < passCount; index += 1) {
    stopOffsets[rowStop[index] + 1] += 1
  }
  for (let stop = 0; stop < stopIds.length; stop += 1) {
    stopOffsets[stop + 1] += stopOffsets[stop]
  }

  const cursor = stopOffsets.slice(0, stopIds.length)
  const passTrip = new Uint32Array(passCount)
  const passClock = new Uint32Array(passCount)
  for (let index = 0; index < passCount; index += 1) {
    const slot = cursor[rowStop[index]]
    cursor[rowStop[index]] = slot + 1
    passTrip[slot] = rowTrip[index]
    passClock[slot] = rowClock[index]
  }

  return {
    routeRows,
    routeIds,
    routeLineIds,
    services,
    serviceDays,
    validFrom: range?.from ?? null,
    validTo: range?.to ?? null,
    tripRoute: Uint32Array.from(tripRoute),
    tripService: Uint32Array.from(tripService),
    stopIds,
    stopOffsets,
    passTrip,
    passClock,
    clocks,
    passCount,
  }
}

/** Solo el rango de servicio: se lee de dos ficheros pequeños, sin tocar stop_times. */
export async function readGtfsRange(zip: JSZip): Promise<GtfsDateRange | null> {
  const [calendar, calendarDates] = await Promise.all([
    readCsv(zip, 'calendar.txt'),
    readCsv(zip, 'calendar_dates.txt'),
  ])
  return serviceDateRange(calendar, calendarDates)
}

/** Buffers de un `CompactSchedule` que pueden viajar por `postMessage` sin copiarse. */
export function compactTransferables(compact: CompactSchedule): ArrayBuffer[] {
  return [
    compact.tripRoute,
    compact.tripService,
    compact.stopOffsets,
    compact.passTrip,
    compact.passClock,
  ].map((array) => array.buffer as ArrayBuffer)
}

/* ------------------------------------------------------------------ *
 * Calendario                                                           *
 * ------------------------------------------------------------------ */

function dayTypeFromGtfsDate(date: string): ServiceDayType {
  const parsed = new Date(
    Number.parseInt(date.slice(0, 4), 10),
    Number.parseInt(date.slice(4, 6), 10) - 1,
    Number.parseInt(date.slice(6, 8), 10),
  )

  const day = parsed.getDay()
  if (day === 0) {
    return 'sunday'
  }
  if (day === 6) {
    return 'saturday'
  }
  return 'weekday'
}

const WEEKDAY_COLUMNS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const

/** Tipo de dia de cada columna de calendar.txt. */
const DAY_TYPE_BY_COLUMN: Record<(typeof WEEKDAY_COLUMNS)[number], ServiceDayType> = {
  monday: 'weekday',
  tuesday: 'weekday',
  wednesday: 'weekday',
  thursday: 'weekday',
  friday: 'weekday',
  saturday: 'saturday',
  sunday: 'sunday',
}

function isGtfsDate(value: string): boolean {
  return /^\d{8}$/.test(value)
}

/**
 * Primer y ultimo dia con servicio declarado.
 *
 * Se juntan las dos fuentes del GTFS: los periodos de calendar.txt
 * (`start_date`..`end_date`, si algun dia de la semana tiene servicio) y las
 * fechas añadidas de calendar_dates.txt (`exception_type` 1). Las fechas
 * quitadas (tipo 2) no amplian nada. Sin ninguna de las dos, null.
 */
export function serviceDateRange(calendar: CsvRow[], calendarDates: CsvRow[]): GtfsDateRange | null {
  let from: string | null = null
  let to: string | null = null
  const widen = (start: string, end: string) => {
    if (!from || start < from) from = start
    if (!to || end > to) to = end
  }

  for (const row of calendar) {
    const start = text(row.start_date)
    const end = text(row.end_date)
    const runs = WEEKDAY_COLUMNS.some((column) => text(row[column]) === '1')
    if (isGtfsDate(start) && isGtfsDate(end) && start <= end && runs) {
      widen(start, end)
    }
  }

  for (const row of calendarDates) {
    const date = text(row.date)
    if (isGtfsDate(date) && text(row.exception_type) === '1') {
      widen(date, date)
    }
  }

  return from && to ? { from, to } : null
}

/**
 * Tipos de dia en que circula cada service_id.
 *
 * Un servicio puede valer para varios (calendar.txt de lunes a domingo), asi
 * que es un conjunto y no un solo tipo.
 */
export function serviceDayTypes(calendar: CsvRow[], calendarDates: CsvRow[]): Map<string, Set<ServiceDayType>> {
  const result = new Map<string, Set<ServiceDayType>>()
  const add = (serviceId: string, dayType: ServiceDayType) => {
    const set = result.get(serviceId)
    if (set) {
      set.add(dayType)
    } else {
      result.set(serviceId, new Set([dayType]))
    }
  }

  for (const row of calendar) {
    const serviceId = text(row.service_id)
    if (!serviceId) continue
    for (const column of WEEKDAY_COLUMNS) {
      if (text(row[column]) === '1') {
        add(serviceId, DAY_TYPE_BY_COLUMN[column])
      }
    }
  }

  for (const row of calendarDates) {
    const serviceId = text(row.service_id)
    const date = text(row.date)
    if (serviceId && isGtfsDate(date) && text(row.exception_type) === '1') {
      add(serviceId, dayTypeFromGtfsDate(date))
    }
  }

  return result
}
