import { Capacitor, CapacitorHttp } from '@capacitor/core'

import { looksLikeChallenge } from './arrival-parser'
import {
  parseOfficialRoute,
  parseOperatorLines,
  parseVehiclePositions,
  type OfficialRoute,
  type OperatorLine,
  type VehiclePosition,
} from './operator-live-parse'

export type { OfficialRoute, OperatorLine, VehiclePosition } from './operator-live-parse'

/**
 * Datos extra de la web del operador para "Funciones avanzadas": autobuses en
 * directo, catalogo de lineas y recorrido oficial de cada una.
 *
 * Usa el MISMO camino de red que las llegadas (`arrivals.ts`): en Android,
 * CapacitorHttp directo a la web oficial con User-Agent de navegador (sin el
 * la fuente responde 403); en el navegador, el proxy de Vite.
 *
 * Pero NO usa su cola, a proposito: esa cola reparte el cupo de la fuente entre
 * la parada en pantalla y los avisos de proximo bus, y un extra opcional no
 * puede quitarles turno. A cambio, aqui se pide poco y despacio: posiciones
 * como mucho cada 15 s y solo con el mapa a la vista, el catalogo una vez al
 * dia y cada recorrido una vez cada varios dias. Y nada de esto se llama con el
 * ajuste apagado: quien decide es `main.ts`.
 *
 * Ningun fallo sale de aqui: se devuelve `null` o `[]` y el mapa se queda como
 * estaba.
 */

const OFFICIAL_ORIGIN = 'https://salamancadetransportes.com'

const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'

/** Rutas oficiales y su equivalente por el proxy de Vite (vite.config.ts). */
const POSITIONS_PATH = { official: '/api/siri/positions', proxy: '/api/positions' }
const LINES_PATH = { official: '/api/siri/lines', proxy: '/api/lines' }
const ROUTES_PATH = { official: '/routes', proxy: '/api/routes' }

/** Intervalo minimo entre dos consultas de posiciones. */
export const POSITIONS_MIN_INTERVAL_MS = 15_000

/** Tras un fallo (429, muro de Cloudflare, red) se deja de preguntar un rato. */
const FAILURE_COOLDOWN_MS = 60_000

/** El catalogo de lineas cambia muy de tarde en tarde. */
const LINES_TTL_MS = 24 * 60 * 60_000

/** El recorrido oficial de una linea, igual: se publica con cada cambio de red. */
const ROUTE_TTL_MS = 4 * 24 * 60 * 60_000

/** Recorridos guardados como mucho en el almacenamiento (cada uno pesa ~40 kB). */
const MAX_STORED_ROUTES = 6

const HTTP_TIMEOUT_MS = 12_000

const LINES_KEY = 'salbus.operator.lines'
const ROUTE_KEY_PREFIX = 'salbus.operator.route.'

interface Stored<T> {
  at: number
  value: T
}

/* ------------------------------------------------------------------ *
 * Red                                                                 *
 * ------------------------------------------------------------------ */

/** Hasta cuando no se pregunta nada tras un fallo. */
let cooldownUntil = 0

/**
 * GET a la web oficial. Devuelve el cuerpo (texto o ya deserializado) o `null`
 * ante cualquier fallo, que ademas abre una pausa de un minuto.
 */
async function getOfficial(official: string, proxy: string): Promise<unknown | null> {
  if (Date.now() < cooldownUntil) {
    return null
  }

  try {
    let status: number
    let body: unknown

    if (Capacitor.isNativePlatform()) {
      const response = await CapacitorHttp.get({
        url: `${OFFICIAL_ORIGIN}${official}`,
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'application/json',
          'Accept-Language': 'es-ES,es;q=0.9',
        },
        connectTimeout: HTTP_TIMEOUT_MS,
        readTimeout: HTTP_TIMEOUT_MS,
      })
      status = response.status
      body = response.data
    } else {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS)
      try {
        const response = await fetch(proxy, { signal: controller.signal })
        status = response.status
        body = await response.text()
      } finally {
        clearTimeout(timer)
      }
    }

    // Un 404 (linea sin recorrido publicado) no es la fuente quejandose: no
    // detiene lo demas.
    if (status === 404) {
      return null
    }
    if (status < 200 || status >= 300 || (typeof body === 'string' && looksLikeChallenge(body))) {
      cooldownUntil = Date.now() + FAILURE_COOLDOWN_MS
      return null
    }
    return body
  } catch {
    cooldownUntil = Date.now() + FAILURE_COOLDOWN_MS
    return null
  }
}

/* ------------------------------------------------------------------ *
 * Almacenamiento                                                      *
 * ------------------------------------------------------------------ */

function readStored<T>(key: string, ttlMs: number): T | null {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) {
      return null
    }
    const stored = JSON.parse(raw) as Stored<T>
    if (!stored || typeof stored.at !== 'number' || Date.now() - stored.at > ttlMs || stored.at > Date.now() + 60_000) {
      return null
    }
    return stored.value
  } catch {
    return null
  }
}

function writeStored<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(key, JSON.stringify({ at: Date.now(), value } satisfies Stored<T>))
  } catch {
    // Sin sitio (o sin almacenamiento): se queda solo en memoria.
  }
}

/** Deja solo los MAX_STORED_ROUTES recorridos mas recientes. */
function pruneStoredRoutes(): void {
  try {
    const entries: Array<{ key: string, at: number }> = []
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)
      if (key?.startsWith(ROUTE_KEY_PREFIX)) {
        const at = (JSON.parse(window.localStorage.getItem(key) ?? 'null') as Stored<unknown> | null)?.at ?? 0
        entries.push({ key, at })
      }
    }
    entries.sort((left, right) => right.at - left.at)
    for (const entry of entries.slice(MAX_STORED_ROUTES)) {
      window.localStorage.removeItem(entry.key)
    }
  } catch {
    // Mejor un recorrido de mas guardado que un fallo aqui.
  }
}

/* ------------------------------------------------------------------ *
 * Posiciones en directo                                               *
 * ------------------------------------------------------------------ */

const lastPositions = new Map<string, { at: number, vehicles: VehiclePosition[] }>()
const positionsInFlight = new Map<string, Promise<VehiclePosition[]>>()

/**
 * Autobuses en directo, de una linea o de todas.
 *
 * Si se pide otra vez antes de POSITIONS_MIN_INTERVAL_MS se devuelve lo ultimo
 * que se tuvo, sin consultar: el limite lo pone este modulo, no quien llama.
 */
export async function fetchVehiclePositions(
  lineId?: string,
  minIntervalMs = POSITIONS_MIN_INTERVAL_MS,
): Promise<VehiclePosition[]> {
  const key = lineId ?? ''
  const last = lastPositions.get(key)
  if (last && Date.now() - last.at < minIntervalMs) {
    return last.vehicles
  }

  const pending = positionsInFlight.get(key)
  if (pending) {
    return pending
  }

  const query = lineId ? `?line=${encodeURIComponent(lineId)}` : ''
  const request = (async () => {
    const body = await getOfficial(`${POSITIONS_PATH.official}${query}`, `${POSITIONS_PATH.proxy}${query}`)
    if (body === null) {
      return last?.vehicles ?? []
    }
    const vehicles = parseVehiclePositions(body)
    lastPositions.set(key, { at: Date.now(), vehicles })
    return vehicles
  })()

  positionsInFlight.set(key, request)
  try {
    return await request
  } finally {
    positionsInFlight.delete(key)
  }
}

/* ------------------------------------------------------------------ *
 * Catalogo de lineas                                                  *
 * ------------------------------------------------------------------ */

let linesMemo: { at: number, lines: OperatorLine[] } | null = null
let linesInFlight: Promise<OperatorLine[]> | null = null

/** Nombre oficial de cada linea. `[]` si no se pudo obtener. */
export async function fetchOperatorLines(): Promise<OperatorLine[]> {
  if (linesMemo && Date.now() - linesMemo.at < LINES_TTL_MS) {
    return linesMemo.lines
  }

  const stored = readStored<OperatorLine[]>(LINES_KEY, LINES_TTL_MS)
  if (Array.isArray(stored) && stored.length > 0) {
    linesMemo = { at: Date.now(), lines: stored }
    return stored
  }

  if (linesInFlight) {
    return linesInFlight
  }

  linesInFlight = (async () => {
    const body = await getOfficial(LINES_PATH.official, LINES_PATH.proxy)
    const lines = body === null ? [] : parseOperatorLines(body)
    if (lines.length > 0) {
      linesMemo = { at: Date.now(), lines }
      writeStored(LINES_KEY, lines)
    }
    return lines
  })()

  try {
    return await linesInFlight
  } finally {
    linesInFlight = null
  }
}

/** Nombre oficial ya conocido de una linea, sin consultar nada. */
export function knownOperatorLineName(lineId: string): string | null {
  return linesMemo?.lines.find((line) => line.lineId === lineId)?.lineName ?? null
}

/* ------------------------------------------------------------------ *
 * Recorrido oficial                                                   *
 * ------------------------------------------------------------------ */

const routesMemo = new Map<string, OfficialRoute | null>()
const routesInFlight = new Map<string, Promise<OfficialRoute | null>>()

/** Ultimo intento fallido por linea: no se reintenta en cada repintado. */
const routeFailedAt = new Map<string, number>()

/** Linea razonable para meterla en una URL ("4", "N1", "C-2"). */
const SAFE_LINE_ID = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,7}$/u

/** Recorrido oficial ya en memoria (sin consultar), o `undefined` si no se ha pedido. */
export function cachedOfficialRoute(lineId: string): OfficialRoute | null | undefined {
  return routesMemo.get(lineId)
}

/** Recorrido oficial de una linea, o `null` si no hay o no se pudo obtener. */
export async function fetchOfficialRoute(lineId: string): Promise<OfficialRoute | null> {
  if (!SAFE_LINE_ID.test(lineId)) {
    return null
  }
  if (routesMemo.has(lineId)) {
    return routesMemo.get(lineId) ?? null
  }

  const failedAt = routeFailedAt.get(lineId)
  if (failedAt !== undefined && Date.now() - failedAt < FAILURE_COOLDOWN_MS * 5) {
    return null
  }

  const storageKey = `${ROUTE_KEY_PREFIX}${lineId}`
  const stored = readStored<OfficialRoute>(storageKey, ROUTE_TTL_MS)
  if (stored && Array.isArray(stored.path) && stored.path.length >= 2) {
    routesMemo.set(lineId, stored)
    return stored
  }

  const pending = routesInFlight.get(lineId)
  if (pending) {
    return pending
  }

  const file = `/line-${encodeURIComponent(lineId)}.json`
  const request = (async () => {
    const body = await getOfficial(`${ROUTES_PATH.official}${file}`, `${ROUTES_PATH.proxy}${file}`)
    const route = body === null ? null : parseOfficialRoute(body)
    if (route) {
      routesMemo.set(lineId, route)
      writeStored(storageKey, route)
      pruneStoredRoutes()
    } else {
      routeFailedAt.set(lineId, Date.now())
    }
    return route
  })()

  routesInFlight.set(lineId, request)
  try {
    return await request
  } finally {
    routesInFlight.delete(lineId)
  }
}
