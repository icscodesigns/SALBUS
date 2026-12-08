import type { Arrival, StopFeed, StopFeedStatus } from '../types'

/**
 * Lo que el servicio nativo cuenta de la parada de un aviso (evento
 * `arrivalUpdate`), reducido a lo que hace falta para la cache de llegadas.
 */
export interface ServiceArrivalUpdate {
  stopId: string
  lineId: string
  /** -1 cuando la línea no figura en la parada ("Sin paso previsto") o no hubo dato. */
  minutes: number
  arriving: boolean
  status: StopFeedStatus
  at: number
  /** El de detrás (servicios antiguos). */
  nextMinutes?: number
  nextArriving?: boolean
  /** Todos los de la línea, en orden de llegada. */
  line?: { minutes: number, arriving: boolean }[]
}

function clockAt(at: number, minutes: number): string {
  return new Date(at + minutes * 60_000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })
}

/**
 * Integra un `arrivalUpdate` del servicio en la parada que ya conoce la web.
 *
 * El fallo que corrige: con "Sin paso previsto" el servicio manda `minutes`
 * = -1, y antes eso se convertía en una llegada a 0 minutos
 * (`Math.max(0, -1)`), de modo que la pestaña Seguir ponía «LLEGANDO» mientras
 * la notificación decía que no había autobús. Ahora:
 *
 *  - con minutos (>= 0) se construye la llegada y las de detrás, como siempre;
 *  - sin minutos y con respuesta válida ('ok' o 'empty') la línea NO está en la
 *    parada: se quitan sus llegadas y se conservan las de las demás líneas;
 *  - sin minutos por un 429 o un error de red no se sabe nada nuevo: se
 *    conservan las llegadas anteriores de esa línea (y su `fetchedAt`), igual
 *    que la notificación conserva su último texto.
 */
export function mergeServiceArrival(existing: StopFeed | undefined, update: ServiceArrivalUpdate): StopFeed {
  const others = (existing?.arrivals ?? []).filter((item) => item.lineId !== update.lineId)

  if (update.minutes < 0) {
    if (update.status === 'throttled' || update.status === 'error') {
      return existing
        ? { ...existing, status: update.status }
        : {
            stopId: update.stopId,
            stopName: null,
            status: update.status,
            arrivals: [],
            fetchedAt: update.at,
            message: null,
          }
    }

    return {
      stopId: update.stopId,
      stopName: existing?.stopName ?? null,
      status: others.length > 0 ? 'ok' : update.status,
      arrivals: others,
      fetchedAt: update.at,
      message: null,
    }
  }

  const build = (minutes: number, arriving: boolean): Arrival => ({
    stopId: update.stopId,
    lineId: update.lineId,
    minutesUntil: minutes,
    status: arriving ? 'arriving' : 'scheduled',
    estimatedClock: clockAt(update.at, minutes),
    observedAt: update.at,
  })

  // Los de detrás también: son los que enseña un aviso que sigue al 2º (o al
  // 3º tras saltar). Un servicio antiguo solo manda el de detrás.
  const behind = Array.isArray(update.line) && update.line.length > 0
    ? update.line.slice(1)
    : typeof update.nextMinutes === 'number'
      ? [{ minutes: update.nextMinutes, arriving: update.nextArriving === true }]
      : []

  return {
    stopId: update.stopId,
    stopName: existing?.stopName ?? null,
    status: update.status,
    arrivals: [
      build(update.minutes, update.arriving),
      ...behind.filter((item) => item.minutes >= 0).map((item) => build(item.minutes, item.arriving)),
      ...others,
    ],
    fetchedAt: update.at,
    message: null,
  }
}
