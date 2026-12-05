import { speedToKmh } from './arrival-parser'

/**
 * Lectura de los datos extra de la web del operador ("Funciones avanzadas").
 *
 * Igual que `arrival-parser.ts`, vive aparte del cliente HTTP: aqui solo entra
 * texto (o el objeto que ya deserializo CapacitorHttp) y salen datos limpios,
 * asi que `npm test` prueba exactamente el mismo codigo que usa la app.
 *
 * Las tres fuentes, medidas el 2026-12-05:
 *
 *   - `/api/siri/positions[?line=L]` -> `{data:[{vehicleId, lineCode, lineName,
 *     longitude, latitude, bearing, speed}]}`, TODO como texto; la velocidad
 *     en m/s ("8.33").
 *   - `/api/siri/lines` -> `{data:[{lineRef, lineName, directions:[...]}]}`.
 *   - `/routes/line-N.json` -> `{lineNumber, lineName, generatedAt, stopsCount,
 *     geometry:{type:"LineString", coordinates:[[lon,lat],...]}, stops:[...]}`,
 *     estos ya como numeros.
 *
 * Cualquier cosa ilegible se descarta sin lanzar: estas funciones son un
 * extra, y un dato raro de la fuente no puede romper la pantalla.
 */

/** Un autobus en directo. */
export interface VehiclePosition {
  vehicleId: string
  lineId: string
  /** Nombre que da la fuente a la linea, "Cementerio - Puente Ladrillo". */
  lineName: string
  lat: number
  lon: number
  /** Rumbo en grados (0 = norte), o `null` si no viene. */
  bearing: number | null
  /** Velocidad en km/h, o `null` si no viene. */
  speedKmh: number | null
}

/** Una linea del catalogo oficial. */
export interface OperatorLine {
  lineId: string
  lineName: string
}

/** Recorrido oficial de una linea. */
export interface OfficialRoute {
  lineId: string
  lineName: string
  generatedAt: string
  /** Puntos del trazado como [lat, lon], listos para Leaflet. */
  path: Array<[number, number]>
  stops: Array<{ stopId: string, stopName: string, lat: number, lon: number }>
}

/** Acepta el cuerpo como texto (fetch) o ya deserializado (CapacitorHttp). */
function payloadOf(body: unknown): unknown {
  if (typeof body !== 'string') {
    return body
  }
  try {
    return JSON.parse(body)
  } catch {
    return null
  }
}

function dataRows(body: unknown): unknown[] {
  const payload = payloadOf(body)
  if (!payload || typeof payload !== 'object') {
    return []
  }
  const rows = (payload as { data?: unknown }).data
  return Array.isArray(rows) ? rows : []
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value !== 'string' || !value.trim()) {
    return null
  }
  const number = Number(value.trim().replace(',', '.'))
  return Number.isFinite(number) ? number : null
}

function toText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : ''
}

/** Coordenadas con sentido: en rango y no el (0, 0) de un GPS sin fijar. */
export function isPlausiblePoint(lat: number | null, lon: number | null): boolean {
  return (
    lat !== null && lon !== null &&
    Math.abs(lat) <= 90 && Math.abs(lon) <= 180 &&
    !(Math.abs(lat) < 0.001 && Math.abs(lon) < 0.001)
  )
}

/** `/api/siri/positions` -> autobuses en directo (sin duplicados por vehiculo). */
export function parseVehiclePositions(body: unknown): VehiclePosition[] {
  const vehicles = new Map<string, VehiclePosition>()

  for (const row of dataRows(body)) {
    if (!row || typeof row !== 'object') {
      continue
    }
    const item = row as Record<string, unknown>
    const lineId = toText(item.lineCode)
    const lat = toNumber(item.latitude)
    const lon = toNumber(item.longitude)
    if (!lineId || !isPlausiblePoint(lat, lon)) {
      continue
    }

    const bearing = toNumber(item.bearing)
    const speed = toNumber(item.speed)
    const vehicleId = toText(item.vehicleId) || `${lineId}@${lat},${lon}`

    vehicles.set(vehicleId, {
      vehicleId,
      lineId,
      lineName: toText(item.lineName),
      lat: lat as number,
      lon: lon as number,
      bearing: bearing !== null && bearing >= 0 && bearing <= 360 ? bearing : null,
      speedKmh: speed === null ? null : speedToKmh(speed),
    })
  }

  return [...vehicles.values()]
}

/** `/api/siri/lines` -> catalogo de lineas con su nombre oficial. */
export function parseOperatorLines(body: unknown): OperatorLine[] {
  const lines: OperatorLine[] = []
  for (const row of dataRows(body)) {
    if (!row || typeof row !== 'object') {
      continue
    }
    const item = row as Record<string, unknown>
    const lineId = toText(item.lineRef)
    const lineName = toText(item.lineName)
    if (lineId && lineName) {
      lines.push({ lineId, lineName })
    }
  }
  return lines
}

/** `/routes/line-N.json` -> recorrido oficial, o `null` si no trae trazado usable. */
export function parseOfficialRoute(body: unknown): OfficialRoute | null {
  const payload = payloadOf(body)
  if (!payload || typeof payload !== 'object') {
    return null
  }
  const route = payload as Record<string, unknown>
  const geometry = route.geometry as { type?: unknown, coordinates?: unknown } | undefined
  if (!geometry || geometry.type !== 'LineString' || !Array.isArray(geometry.coordinates)) {
    return null
  }

  const path: Array<[number, number]> = []
  for (const pair of geometry.coordinates) {
    if (!Array.isArray(pair) || pair.length < 2) {
      continue
    }
    // GeoJSON va en [lon, lat]; Leaflet quiere [lat, lon].
    const lon = toNumber(pair[0])
    const lat = toNumber(pair[1])
    if (isPlausiblePoint(lat, lon)) {
      path.push([lat as number, lon as number])
    }
  }
  if (path.length < 2) {
    return null
  }

  const stops: OfficialRoute['stops'] = []
  for (const stop of Array.isArray(route.stops) ? route.stops : []) {
    if (!stop || typeof stop !== 'object') {
      continue
    }
    const item = stop as Record<string, unknown>
    const lat = toNumber(item.latitude)
    const lon = toNumber(item.longitude)
    if (isPlausiblePoint(lat, lon)) {
      stops.push({ stopId: toText(item.stopRef), stopName: toText(item.stopName), lat: lat as number, lon: lon as number })
    }
  }

  return {
    lineId: toText(route.lineNumber),
    lineName: toText(route.lineName),
    generatedAt: toText(route.generatedAt),
    path,
    stops,
  }
}
