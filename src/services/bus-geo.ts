/**
 * Geometría de los autobuses en directo sobre el recorrido de una línea.
 *
 * La fuente de posiciones (`/api/siri/positions`) da línea, coordenadas y rumbo,
 * pero NO el sentido. Aquí se deduce comparando el autobús con el recorrido de
 * cada sentido (la sucesión de sus paradas): el sentido bueno es el que pasa
 * cerca del autobús y va hacia donde apunta su rumbo.
 *
 * Con el autobús situado sobre el recorrido se mide también cuánto le falta,
 * a lo largo de la ruta, hasta cada parada. Es la base del seguimiento.
 *
 * Todo es puro (sin DOM ni red) para poder probarlo en `npm test`.
 */

export type LatLon = [number, number]

export interface GeoPoint {
  lat: number
  lon: number
}

const EARTH_M = 6_371_000
const RAD = Math.PI / 180

/** Distancia en metros entre dos puntos (haversine). */
export function metersBetween(a: GeoPoint, b: GeoPoint): number {
  const dLat = (b.lat - a.lat) * RAD
  const dLon = (b.lon - a.lon) * RAD
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** Rumbo de `a` a `b` en grados (0 = norte, 90 = este). */
export function bearingBetween(a: GeoPoint, b: GeoPoint): number {
  const y = Math.sin((b.lon - a.lon) * RAD) * Math.cos(b.lat * RAD)
  const x = Math.cos(a.lat * RAD) * Math.sin(b.lat * RAD)
    - Math.sin(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.cos((b.lon - a.lon) * RAD)
  return (Math.atan2(y, x) / RAD + 360) % 360
}

/** Diferencia entre dos rumbos, de 0 a 180. */
export function bearingDelta(a: number, b: number): number {
  const delta = Math.abs(((a - b) % 360 + 360) % 360)
  return delta > 180 ? 360 - delta : delta
}

/** Un recorrido preparado para proyectar puntos encima. */
export interface Track {
  points: GeoPoint[]
  /** Metros acumulados hasta cada punto (el primero, 0). */
  along: number[]
  length: number
}

export function buildTrack(points: GeoPoint[]): Track {
  const clean = points.filter((point) => Number.isFinite(point.lat) && Number.isFinite(point.lon))
  const along: number[] = []
  let total = 0
  clean.forEach((point, index) => {
    if (index > 0) {
      total += metersBetween(clean[index - 1], point)
    }
    along.push(total)
  })
  return { points: clean, along, length: total }
}

export interface Projection {
  /** Metros recorridos desde el principio del recorrido hasta el punto proyectado. */
  along: number
  /** Distancia del punto real al recorrido, en metros. */
  offset: number
  /** Tramo (índice del punto inicial) sobre el que cae. */
  segment: number
  /** Rumbo de ese tramo. */
  segmentBearing: number
}

/**
 * Proyecta un punto sobre el recorrido. Plano local equirectangular: a escala
 * de una ciudad el error es de centímetros.
 */
export function projectOnTrack(track: Track, point: GeoPoint, maxAlong = Number.POSITIVE_INFINITY): Projection | null {
  const { points, along } = track
  if (points.length === 0) {
    return null
  }
  if (points.length === 1) {
    return { along: 0, offset: metersBetween(points[0], point), segment: 0, segmentBearing: 0 }
  }

  const cosLat = Math.cos(point.lat * RAD)
  const toXY = (p: GeoPoint): [number, number] => [p.lon * RAD * EARTH_M * cosLat, p.lat * RAD * EARTH_M]
  const [px, py] = toXY(point)

  let best: Projection | null = null

  for (let index = 0; index < points.length - 1; index += 1) {
    // Solo los tramos que empiezan antes de `maxAlong`: en una circular el
    // autobús que viene hacia tu parada no puede estar en la vuelta de después.
    if (along[index] > maxAlong) {
      break
    }
    const [ax, ay] = toXY(points[index])
    const [bx, by] = toXY(points[index + 1])
    const dx = bx - ax
    const dy = by - ay
    const lengthSq = dx * dx + dy * dy
    const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSq))
    const cx = ax + t * dx
    const cy = ay + t * dy
    const offset = Math.hypot(px - cx, py - cy)

    if (!best || offset < best.offset) {
      const segmentLength = along[index + 1] - along[index]
      best = {
        along: along[index] + t * segmentLength,
        offset,
        segment: index,
        segmentBearing: bearingBetween(points[index], points[index + 1]),
      }
    }
  }

  return best
}

/** Distancia máxima al recorrido para dar un autobús por «encima» de él. */
export const ON_ROUTE_METERS = 160

/** Diferencia de rumbo máxima para dar por bueno el sentido. */
export const SAME_WAY_DEGREES = 75

/**
 * Lo bien que encaja un autobús en un recorrido: menos es mejor; `Infinity` si
 * no encaja (lejos del recorrido o yendo en contra).
 *
 * Sin rumbo (o parado con rumbo 0, que la fuente a veces manda) solo cuenta la
 * distancia: entre dos sentidos que comparten calle puede quedar ambiguo, y
 * quien llama decide qué hacer con el empate.
 */
export function fitScore(track: Track, vehicle: GeoPoint & { bearing: number | null }): number {
  const projection = projectOnTrack(track, vehicle)
  if (!projection || projection.offset > ON_ROUTE_METERS) {
    return Number.POSITIVE_INFINITY
  }
  if (vehicle.bearing === null) {
    return projection.offset
  }
  const delta = bearingDelta(vehicle.bearing, projection.segmentBearing)
  if (delta > SAME_WAY_DEGREES) {
    return Number.POSITIVE_INFINITY
  }
  return projection.offset + delta * 1.5
}

/** ¿Puede este autobús ir por este recorrido y en este sentido? */
export function fitsTrack(track: Track, vehicle: GeoPoint & { bearing: number | null }): boolean {
  return Number.isFinite(fitScore(track, vehicle))
}

/** Qué hay en cada parada de una ventana del recorrido respecto al autobús seguido. */
export interface StopDistance {
  stopId: string
  /** Metros que le faltan al autobús por recorrer hasta la parada; negativo = ya pasó. */
  meters: number
}

/**
 * Metros a lo largo del recorrido entre el autobús y cada parada.
 *
 * Las paradas se proyectan sobre el mismo recorrido que el autobús, así que una
 * parada por la que la línea pasa dos veces (circulares) se queda con su paso
 * en orden: se toma la primera proyección que no retrocede.
 */
export function distancesAlong(
  track: Track,
  stops: Array<GeoPoint & { stopId: string }>,
  busAlong: number,
): StopDistance[] {
  let floor = 0
  return stops.map((stop) => {
    const projection = projectOnTrack(track, stop)
    const along = Math.max(floor, projection?.along ?? floor)
    floor = along
    return { stopId: stop.stopId, meters: Math.round(along - busAlong) }
  })
}

/** «450 m», «1,2 km». */
export function formatDistance(meters: number): string {
  const value = Math.round(Math.max(0, meters) / 10) * 10
  if (value < 1000) {
    return `${value} m`
  }
  return `${(value / 1000).toFixed(1).replace('.', ',')} km`
}

/** Una fila del panel de seguimiento. */
export interface TrackingRow {
  stopId: string
  /** Posición de la parada en el recorrido (0 = cabecera). */
  index: number
  /** Metros que le faltan al autobús; negativo = ya pasó. `null` sin autobús situado. */
  meters: number | null
  /** El autobús está en esta parada o entre ella y la siguiente. */
  isBusHere: boolean
  isTarget: boolean
  /**
   * En las paradas por las que el autobús seguido ya ha pasado: metros que le
   * faltan al SIGUIENTE autobús que viene hacia ella. `null` si no se sabe.
   */
  nextMeters: number | null
}

export interface TrackingWindow {
  rows: TrackingRow[]
  /** Índice (en el recorrido) de la última parada por la que ha pasado el autobús. */
  busIndex: number | null
  /** Metros que le faltan hasta tu parada. */
  targetMeters: number | null
  /** Paradas que le faltan hasta tu parada. */
  stopsAway: number | null
  /** Fracción del tramo entre su parada y la siguiente (0–1), para dibujarlo entre las dos. */
  busFraction: number
}

/** A menos de esto de una parada se da al autobús por «en la parada». */
export const AT_STOP_METERS = 40

/**
 * El panel de Seguir: las `before` paradas anteriores a la tuya, la tuya y las
 * `after` siguientes, con lo que le falta al autobús hasta cada una.
 *
 * El autobús se proyecta solo sobre el recorrido que hay HASTA tu parada (y un
 * margen): en las líneas circulares el mismo punto de la calle pasa dos veces, y
 * el que se sigue es el que viene hacia ti.
 */
export function trackingWindow(
  stops: Array<GeoPoint & { stopId: string }>,
  targetIndex: number,
  bus: GeoPoint | null,
  before = 5,
  after = 3,
  /**
   * Metros que la fuente dice que le faltan al autobús hasta tu parada. Se usa
   * cuando la posición no cae sobre el recorrido (cabecera, desvío) o no hay
   * posición: así siempre hay distancias que enseñar.
   */
  metersToTarget: number | null = null,
  /**
   * Los demás autobuses de la línea (posición y rumbo), y lo que la fuente dice
   * que le falta al siguiente hasta tu parada. Con ellos, las paradas que el
   * seguido ya ha dejado atrás dicen a cuánto está el que viene detrás.
   */
  others: Array<GeoPoint & { bearing: number | null }> = [],
  nextMetersToTarget: number | null = null,
): TrackingWindow {
  const track = buildTrack(stops)
  const alongs = distancesAlong(track, stops, 0).map((item) => item.meters)
  const targetAlong = alongs[targetIndex] ?? 0

  let busAlong: number | null = null
  if (bus) {
    const projection = projectOnTrack(track, bus, targetAlong + ON_ROUTE_METERS)
    if (projection && projection.offset <= ON_ROUTE_METERS * 2) {
      busAlong = projection.along
    }
  }
  if (busAlong === null && metersToTarget !== null && Number.isFinite(metersToTarget)) {
    busAlong = Math.max(0, targetAlong - Math.max(0, metersToTarget))
  }

  let busIndex: number | null = null
  let busFraction = 0
  if (busAlong !== null) {
    busIndex = 0
    for (let index = 0; index < alongs.length; index += 1) {
      if (alongs[index] <= busAlong + AT_STOP_METERS) {
        busIndex = index
      } else {
        break
      }
    }
    const from = alongs[busIndex]
    const to = alongs[busIndex + 1]
    busFraction = to !== undefined && to > from ? Math.max(0, Math.min(1, (busAlong - from) / (to - from))) : 0
    if (busAlong - from <= AT_STOP_METERS) {
      busFraction = 0
    }
  }

  // Los que vienen detrás del seguido, situados sobre el mismo recorrido y en
  // el mismo sentido. Solo se mira el tramo anterior al seguido: en una
  // circular el que va por delante en la vuelta siguiente no cuenta.
  const behind: number[] = []
  if (busAlong !== null) {
    for (const other of others) {
      const projection = projectOnTrack(track, other, busAlong)
      if (!projection || projection.offset > ON_ROUTE_METERS) {
        continue
      }
      if (other.bearing !== null && bearingDelta(other.bearing, projection.segmentBearing) > SAME_WAY_DEGREES) {
        continue
      }
      if (projection.along < busAlong - AT_STOP_METERS) {
        behind.push(projection.along)
      }
    }
    if (behind.length === 0 && nextMetersToTarget !== null && Number.isFinite(nextMetersToTarget)) {
      const along = targetAlong - Math.max(0, nextMetersToTarget)
      if (along < busAlong - AT_STOP_METERS) {
        behind.push(Math.max(0, along))
      }
    }
  }
  const nextTo = (stopAlong: number): number | null => {
    let best: number | null = null
    for (const along of behind) {
      if (along <= stopAlong + AT_STOP_METERS && (best === null || along > best)) {
        best = along
      }
    }
    return best === null ? null : Math.round(stopAlong - best)
  }

  const first = Math.max(0, targetIndex - before)
  const last = Math.min(stops.length - 1, targetIndex + after)
  const rows: TrackingRow[] = []
  for (let index = first; index <= last; index += 1) {
    rows.push({
      stopId: stops[index].stopId,
      index,
      meters: busAlong === null ? null : Math.round(alongs[index] - busAlong),
      isBusHere: busIndex === index,
      isTarget: index === targetIndex,
      nextMeters: busAlong !== null && alongs[index] < busAlong - AT_STOP_METERS ? nextTo(alongs[index]) : null,
    })
  }

  return {
    rows,
    busIndex,
    busFraction,
    targetMeters: busAlong === null ? null : Math.max(0, Math.round(targetAlong - busAlong)),
    stopsAway: busIndex === null ? null : Math.max(0, targetIndex - busIndex),
  }
}
