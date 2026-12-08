/**
 * Frecuencias de actualización ajustables (Ajustes › Frecuencias).
 *
 * Cada frecuencia de la app tiene un valor recomendado, que es el que se ha
 * medido y razonado en su módulo (ver los comentarios de `arrivals.ts`,
 * `operator-live.ts`, `traffic-view.ts`…). Aquí se pueden cambiar, pero solo
 * entre unas opciones cerradas, y la pantalla pide confirmación avisando de
 * que no es recomendable: la fuente oficial limita por IP y pedir más deprisa
 * puede dejar la app sin datos durante minutos.
 *
 * Los valores viven en `localStorage` (`salbus.refresh`) y se leen en cada uso,
 * así que un cambio vale desde la siguiente vuelta, sin reiniciar.
 */

export type RefreshId =
  | 'arrivalsCycle'
  | 'arrivalsMaxAge'
  | 'requestSpacing'
  | 'mapBuses'
  | 'trackingBuses'
  | 'trafficCuts'
  | 'scheduleFeed'
  | 'homeLocation'

export interface RefreshDefinition {
  id: RefreshId
  label: string
  description: string
  /** Valor recomendado, en milisegundos. */
  recommended: number
  /** Valores permitidos, en milisegundos. */
  options: number[]
}

const S = 1000
const MIN = 60 * S
const H = 60 * MIN
const D = 24 * H

export const REFRESH_DEFINITIONS: RefreshDefinition[] = [
  {
    id: 'arrivalsCycle',
    label: 'Tiempos de llegada',
    description: 'Cada cuánto se vuelven a pedir los tiempos de las paradas que tienes en pantalla.',
    recommended: 20 * S,
    options: [10 * S, 15 * S, 20 * S, 30 * S, 45 * S, 60 * S, 2 * MIN],
  },
  {
    id: 'arrivalsMaxAge',
    label: 'Validez de un tiempo',
    description: 'Antigüedad a partir de la cual un tiempo ya consultado se pide de nuevo en vez de reutilizarse.',
    recommended: 20 * S,
    options: [10 * S, 15 * S, 20 * S, 30 * S, 45 * S, 60 * S],
  },
  {
    id: 'requestSpacing',
    label: 'Separación entre consultas',
    description: 'Pausa mínima entre dos consultas seguidas a la web del operador.',
    recommended: 2 * S,
    options: [1 * S, 1.5 * S, 2 * S, 3 * S, 4 * S, 5 * S],
  },
  {
    id: 'mapBuses',
    label: 'Autobuses en el mapa',
    description: 'Cada cuánto se actualiza la posición de los autobuses en Buscar › Mapa.',
    recommended: 15 * S,
    options: [5 * S, 10 * S, 15 * S, 20 * S, 30 * S, 60 * S],
  },
  {
    id: 'trackingBuses',
    label: 'Autobús seguido',
    description: 'Cada cuánto se repite el barrido parada a parada del panel de seguimiento (sin el servicio de Android).',
    recommended: 15 * S,
    options: [5 * S, 10 * S, 15 * S, 20 * S, 30 * S, 60 * S],
  },
  {
    id: 'trafficCuts',
    label: 'Cortes de tráfico',
    description: 'Cada cuánto se descarga de nuevo el fichero de cortes del Ayuntamiento.',
    recommended: 6 * H,
    options: [30 * MIN, 1 * H, 3 * H, 6 * H, 12 * H, 24 * H],
  },
  {
    id: 'scheduleFeed',
    label: 'Horario programado',
    description: 'Cada cuánto se descarga de nuevo el horario oficial (GTFS, unos 5 MB).',
    recommended: 3 * D,
    options: [1 * D, 2 * D, 3 * D, 5 * D, 7 * D],
  },
  {
    id: 'homeLocation',
    label: 'Parada más cercana',
    description: 'Cada cuánto se vuelve a mirar tu ubicación para la parada más cercana de Inicio.',
    recommended: 1 * MIN,
    options: [10 * S, 15 * S, 30 * S, 60 * S, 2 * MIN, 5 * MIN],
  },
]

const STORAGE_KEY = 'salbus.refresh'

type Stored = Partial<Record<RefreshId, number>>

let memo: Stored | null = null

function read(): Stored {
  if (memo) {
    return memo
  }
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(STORAGE_KEY) : null
    const parsed = raw ? (JSON.parse(raw) as Stored) : {}
    memo = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    memo = {}
  }
  return memo
}

function write(values: Stored): void {
  memo = values
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(values))
  } catch {
    // Sin almacenamiento: vale para esta sesión.
  }
}

export function refreshDefinition(id: RefreshId): RefreshDefinition {
  return REFRESH_DEFINITIONS.find((item) => item.id === id) as RefreshDefinition
}

/** Valor en vigor (el elegido si es uno de los permitidos; si no, el recomendado). */
export function refreshIntervalMs(id: RefreshId): number {
  const definition = refreshDefinition(id)
  const chosen = read()[id]
  return typeof chosen === 'number' && definition.options.includes(chosen) ? chosen : definition.recommended
}

export function isRecommended(id: RefreshId): boolean {
  return refreshIntervalMs(id) === refreshDefinition(id).recommended
}

export function setRefreshInterval(id: RefreshId, value: number): void {
  const definition = refreshDefinition(id)
  if (!definition.options.includes(value)) {
    return
  }
  const next = { ...read() }
  if (value === definition.recommended) {
    delete next[id]
  } else {
    next[id] = value
  }
  write(next)
}

export function resetRefreshIntervals(): void {
  write({})
}

/** «20 s», «1,5 s», «3 h», «2 días». */
export function formatInterval(ms: number): string {
  if (ms < MIN) {
    return `${String(ms / S).replace('.', ',')} s`
  }
  if (ms < H) {
    return `${ms / MIN} min`
  }
  if (ms < D) {
    return `${ms / H} h`
  }
  const days = ms / D
  return `${days} ${days === 1 ? 'día' : 'días'}`
}

/** Cambio pendiente de confirmar en la ventana de aviso. */
let pending: { id: RefreshId, value: number } | null = null

export function pendingRefreshChange(): { id: RefreshId, value: number } | null {
  return pending
}

export function askRefreshChange(id: RefreshId, value: number): void {
  pending = { id, value }
}

export function settleRefreshChange(confirm: boolean): void {
  if (confirm && pending) {
    setRefreshInterval(pending.id, pending.value)
  }
  pending = null
}
