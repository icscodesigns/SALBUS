/**
 * Barrido parada a parada de un aviso: SOLO datos de la fuente, nada estimado.
 *
 * En cada refresco se consulta, una detrás de otra y con un segundo entre
 * petición y petición:
 *
 *   1. la parada SIGUIENTE a la del aviso (si la hay en ese sentido),
 *   2. la parada del aviso,
 *   3. las anteriores, de la más cercana a la más lejana, hasta encontrar al
 *      autobús seguido y UNA parada más, con tope en seis.
 *
 * Cada consulta dice, por cada autobús de la línea, cuántos minutos y cuántos
 * metros le faltan hasta ESA parada (y qué vehículo es). Con eso se sitúa al
 * autobús entre dos paradas o en una parada, y en cada parada se enseña la
 * distancia que dio la fuente; nada se calcula con mapas ni rectas.
 *
 * Cómo se reconoce al autobús de parada en parada (`strategy`):
 *
 *  - 'vehicle': por su número de vehículo. Mientras una parada lo tenga en su
 *    lista, el autobús aún no ha pasado por ella; la primera parada (yendo
 *    hacia atrás) en la que ya no figura es la que acaba de dejar atrás.
 *  - 'time': por los tiempos. Hacia atrás, el mismo autobús llega antes a cada
 *    parada, así que se busca la llegada con menos minutos o los mismos que en
 *    la parada de delante; si no hay ninguna, esa parada ya la ha pasado.
 *  - 'auto' (la que usa la app): por vehículo cuando la fuente lo identifica y
 *    por tiempos cuando no. La elección sale de la prueba en vivo
 *    (`tools/tracking-detector-live.mjs`, informe-seguimiento-detector.md).
 *
 * "En la parada" es lo que la fuente llama llegando (a 200 m o menos y en el
 * minuto); si no está llegando a ninguna, el autobús va ENTRE dos paradas.
 *
 * El servicio nativo (BusTrackingService.java) lleva la misma regla portada a
 * Java: la notificación y la pestaña Seguir tienen que decir lo mismo. Módulo
 * puro: sin DOM, sin red, sin estado. Node 24 lo ejecuta tal cual (solo sintaxis
 * de tipos borrable).
 */

/** Paradas anteriores a la del aviso que se enseñan y se pueden consultar. */
export const TRACKING_STOPS_BEFORE = 6

/** Paradas posteriores a la del aviso que se enseñan y se consultan. */
export const TRACKING_STOPS_AFTER = 1

/** Pausa entre dos peticiones del barrido. */
export const SWEEP_GAP_MS = 1000

/**
 * Margen, en minutos, al emparejar por tiempos: el redondeo de la fuente puede
 * dar el mismo minuto (o uno más) en la parada anterior.
 */
export const TIME_MATCH_TOLERANCE = 1

export type SweepStatus = 'ok' | 'empty' | 'throttled' | 'error'
export type SweepStrategy = 'vehicle' | 'time' | 'auto'

/** Un autobús de la línea del aviso, visto desde una parada. */
export interface SweepRow {
  vehicleId: string | null
  minutes: number
  /** La fuente lo da por llegando (a 200 m o menos y en el minuto). */
  arriving: boolean
  /** Metros que le faltan hasta ESA parada según la fuente; `null` si no lo da. */
  distanceMeters: number | null
}

/** Lo que devolvió la consulta de una parada, solo con la línea del aviso. */
export interface SweepStop {
  status: SweepStatus
  rows: SweepRow[]
}

export type PlacementKind = 'at' | 'between' | 'beyond' | 'unknown'

export interface Placement {
  /**
   * 'at': en la parada `index` (llegando a ella).
   * 'between': entre la parada `index` (ya pasada) y la siguiente.
   * 'beyond': más lejos de las paradas que se miran.
   * 'unknown': no se puede decir (sin autobús, barrido cortado o pendiente).
   */
  kind: PlacementKind
  index: number | null
  vehicleId: string | null
  method: 'vehicle' | 'time' | null
  /** Por qué 'unknown': sin autobús en tu parada, corte por límite/error, o falta consultar. */
  reason: 'no-bus' | 'no-vehicle' | 'cut' | 'pending' | null
  /** Fila del autobús seguido en cada parada consultada en la que figura. */
  matched: Record<number, SweepRow>
}

export interface LocateInput {
  /** Resultado de cada parada consultada, por su índice en el sentido. */
  results: Map<number, SweepStop>
  targetIndex: number
  /** Primera parada de la ventana (la más lejana hacia atrás). */
  first: number
  /** Última parada de la ventana (la siguiente a la del aviso, si existe). */
  last: number
  /** Autobuses que el aviso deja pasar: 0 sigue al primero. */
  skip: number
  strategy: SweepStrategy
  /** Regla de "en la parada"; por defecto, la de la fuente (llegando). Solo para pruebas. */
  atStop?: (row: SweepRow) => boolean
  /** Umbral de "ya la ha pasado"; por defecto {@link PASSED_METERS}. Solo para pruebas. */
  passedMeters?: number
}

export interface LocateResult {
  placement: Placement
  /** Ya se sabe la respuesta: no hace falta consultar más paradas. */
  complete: boolean
}

/** Ventana que se enseña: hasta 6 paradas antes, la del aviso y 1 después. */
export function trackingRange(stopCount: number, targetIndex: number): { first: number, last: number } {
  return {
    first: Math.max(0, targetIndex - TRACKING_STOPS_BEFORE),
    last: Math.min(stopCount - 1, targetIndex + TRACKING_STOPS_AFTER),
  }
}

/** Orden de las peticiones: la siguiente, la del aviso y hacia atrás. */
export function sweepOrder(stopCount: number, targetIndex: number): number[] {
  const { first, last } = trackingRange(stopCount, targetIndex)
  const order: number[] = []
  for (let index = last; index >= first; index -= 1) {
    order.push(index)
  }
  return order
}

/**
 * Metros por DETRÁS de una parada a partir de los cuales el autobús ya la ha
 * pasado. La fuente sigue listando un autobús en una parada un rato después de
 * pasarla, con la distancia en NEGATIVO (medido en vivo: -106 m, -34 m…). Unos
 * pocos metros negativos son el GPS de un autobús parado en la parada.
 */
export const PASSED_METERS = 30

/** ¿La fuente dice que el autobús ya ha dejado atrás esa parada? */
export function hasPassed(row: SweepRow, passedMeters = PASSED_METERS): boolean {
  return row.distanceMeters !== null && row.distanceMeters < -passedMeters
}

/** Los que todavía tienen que llegar a esa parada, por orden de llegada. */
export function comingRows(rows: SweepRow[], passedMeters = PASSED_METERS): SweepRow[] {
  return sortRows(rows).filter((row) => !hasPassed(row, passedMeters))
}

export function sortRows(rows: SweepRow[]): SweepRow[] {
  return rows.slice().sort((left, right) => left.minutes - right.minutes)
}

/** ¿Está el autobús EN esa parada? Lo que la fuente llama "llegando". */
export function isAtStop(row: SweepRow): boolean {
  return row.arriving
}

function unknown(reason: Placement['reason'], method: Placement['method'] = null, vehicleId: string | null = null): Placement {
  return { kind: 'unknown', index: null, vehicleId, method, reason, matched: {} }
}

/**
 * Dónde está el autobús seguido con lo consultado hasta ahora, y si ya se
 * puede dejar de consultar.
 */
export function locateBus(input: LocateInput): LocateResult {
  const { results, targetIndex, first, skip, strategy } = input
  const atStop = input.atStop ?? isAtStop
  const target = results.get(targetIndex)

  if (!target) {
    return { placement: unknown('pending'), complete: false }
  }
  if (target.status === 'throttled' || target.status === 'error') {
    return { placement: unknown('cut'), complete: true }
  }

  const passedMeters = input.passedMeters ?? PASSED_METERS
  // El autobús seguido es el primero (o el que toque tras "Saltar") de los que
  // AÚN no han pasado por tu parada.
  const head = comingRows(target.rows, passedMeters)[Math.max(0, skip)]
  if (!head) {
    return { placement: unknown('no-bus'), complete: true }
  }

  const method: 'vehicle' | 'time' = strategy === 'vehicle'
    ? 'vehicle'
    : strategy === 'time'
      ? 'time'
      : head.vehicleId ? 'vehicle' : 'time'
  const vehicleId = head.vehicleId

  if (method === 'vehicle' && !vehicleId) {
    return { placement: unknown('no-vehicle', method), complete: true }
  }

  const match = (rows: SweepRow[], downstream: SweepRow): SweepRow | null => {
    if (method === 'vehicle') {
      return rows.find((row) => row.vehicleId === vehicleId) ?? null
    }
    // Por tiempos: el mismo autobús llega antes (o en el mismo minuto) a la
    // parada de atrás. De las que cumplen, la más tardía, que es la suya y no
    // la de un autobús que va todavía más adelantado.
    let best: SweepRow | null = null
    for (const row of rows) {
      if (row.minutes <= downstream.minutes + TIME_MATCH_TOLERANCE && (!best || row.minutes > best.minutes)) {
        best = row
      }
    }
    return best
  }

  const matched: Record<number, SweepRow> = { [targetIndex]: head }
  const placed = (kind: PlacementKind, index: number | null): Placement => ({
    kind, index, vehicleId, method, reason: null, matched,
  })

  let previous = head
  let lastSeen = targetIndex

  for (let index = targetIndex - 1; index >= first; index -= 1) {
    const stop = results.get(index)
    if (!stop) {
      // Aún no consultada: hasta que llegue no se puede cerrar.
      return { placement: { ...unknown('pending', method, vehicleId), matched }, complete: false }
    }
    if (stop.status === 'throttled' || stop.status === 'error') {
      // Sin respuesta no se puede afirmar que lo haya pasado. Si llegaba a la
      // parada de delante, eso sí consta.
      return {
        placement: atStop(previous) ? placed('at', lastSeen) : { ...unknown('cut', method, vehicleId), matched },
        complete: true,
      }
    }

    const row = match(comingRows(stop.rows, passedMeters), previous)
    if (!row) {
      // Esta parada ya no lo espera: la ha dejado atrás. Está llegando a la de
      // delante o entre las dos.
      return {
        placement: atStop(previous) ? placed('at', lastSeen) : placed('between', index),
        complete: true,
      }
    }

    matched[index] = row
    previous = row
    lastSeen = index
  }

  // Todas las paradas miradas lo esperan todavía: o está llegando a la más
  // lejana o viene de más atrás.
  return {
    placement: atStop(previous) ? placed('at', lastSeen) : placed('beyond', null),
    complete: true,
  }
}

/** Distancia del autobús seguido a la parada siguiente a la del aviso, si la fuente la da. */
export function matchAfter(stop: SweepStop | undefined, placement: Placement, head: SweepRow | undefined): SweepRow | null {
  if (!stop || stop.status !== 'ok' || !head) {
    return null
  }
  const rows = comingRows(stop.rows)
  if (placement.method === 'vehicle' && placement.vehicleId) {
    return rows.find((row) => row.vehicleId === placement.vehicleId) ?? null
  }
  return rows.find((row) => row.minutes >= head.minutes) ?? null
}

/**
 * Paradas a las que está el autobús de la del aviso: 0 en tu parada, N si está
 * llegando a la N-ésima anterior o entre ella y la siguiente hacia ti. `null`
 * si no consta o viene de más atrás de lo que se mira.
 */
export function stopsAwayOf(placement: Placement, targetIndex: number): number | null {
  if (placement.index === null) {
    return null
  }
  if (placement.kind === 'at') {
    return Math.max(0, targetIndex - placement.index)
  }
  if (placement.kind === 'between') {
    return Math.max(0, targetIndex - placement.index)
  }
  return null
}

/** Una fila del panel. */
export interface TrackingStopRow {
  index: number
  /** Relación con el autobús: ya la pasó, está en ella, la tiene por delante, o no se sabe. */
  state: 'passed' | 'here' | 'ahead' | 'unknown'
  /** Metros que dio la fuente para el autobús seguido en esta parada, en ESTE barrido. */
  meters: number | null
  /** Minutos que dio la fuente para ese autobús en esta parada, en ESTE barrido. */
  minutes: number | null
  /** Primera vez: aún no hay ningún dato de esta parada y se está consultando. */
  loading?: boolean
}

/** Las filas de la ventana con lo que se sabe del autobús en cada parada. */
export function trackingRows(
  first: number,
  last: number,
  targetIndex: number,
  placement: Placement | null,
  after: SweepRow | null,
): TrackingStopRow[] {
  const rows: TrackingStopRow[] = []
  for (let index = first; index <= last; index += 1) {
    const row = placement?.matched[index] ?? (index > targetIndex ? after : null)
    const meters = row && row.distanceMeters !== null ? row.distanceMeters : null
    let state: TrackingStopRow['state'] = 'unknown'
    if (placement && placement.kind === 'between' && placement.index !== null) {
      state = index <= placement.index ? 'passed' : 'ahead'
    } else if (placement && placement.kind === 'at' && placement.index !== null) {
      state = index < placement.index ? 'passed' : index === placement.index ? 'here' : 'ahead'
    } else if (placement && placement.kind === 'beyond') {
      state = 'ahead'
    }
    const minutes = row && Number.isFinite(row.minutes) && row.minutes >= 0 ? row.minutes : null
    rows.push({
      index,
      state,
      meters: state === 'passed' ? null : meters,
      minutes: state === 'passed' ? null : minutes,
    })
  }
  return rows
}

/**
 * Lo que va llegando del barrido EN CURSO, parada a parada, sobre las filas del
 * último barrido completo. Cada parada que ya ha respondido enseña su dato
 * nuevo (distancia y minutos del autobús seguido en esa parada) en cuanto
 * llega; las que aún no han respondido se quedan con el dato anterior, o con
 * `loading` si todavía no hay ninguno (primera vez). La posición del icono no
 * se toca hasta que el barrido termina.
 */
export function progressRows(
  rows: TrackingStopRow[],
  progress: Record<number, SweepStop>,
  targetIndex: number,
  first: number,
  last: number,
  skip: number,
  hasLive: boolean,
): TrackingStopRow[] {
  const results = new Map<number, SweepStop>()
  for (const [key, stop] of Object.entries(progress)) {
    results.set(Number(key), stop)
  }
  const located = results.size > 0 ? locateBus({ results, targetIndex, first, last, skip, strategy: 'auto' }) : null
  const placement = located?.placement ?? null
  const matched = placement?.matched ?? {}
  const head = matched[targetIndex]
  const after = placement && head && last > targetIndex ? matchAfter(progress[last], placement, head) : null

  return rows.map((row) => {
    const obtained = results.get(row.index)
    if (!obtained) {
      return hasLive ? row : { ...row, loading: true }
    }
    if (obtained.status !== 'ok' || row.state === 'passed') {
      return row
    }
    const fresh = row.index > targetIndex ? after : matched[row.index] ?? null
    if (!fresh) {
      // Esta parada ya no espera al autobús seguido (o aún no se sabe cuál es):
      // en la primera vez no hay nada que enseñar; si no, se queda lo de antes.
      return hasLive ? row : { ...row, meters: null, minutes: null }
    }
    return {
      ...row,
      meters: fresh.distanceMeters,
      minutes: Number.isFinite(fresh.minutes) && fresh.minutes >= 0 ? fresh.minutes : null,
    }
  })
}

/**
 * Lugar del icono en el carril vertical, en medias paradas desde la primera
 * fila: 0 = en la primera parada, 1 = entre la primera y la segunda, 2 = en la
 * segunda… -1 = por encima de la primera (viene de más atrás). `null` si no se
 * dibuja. Punto medio visual, sin proporciones calculadas.
 */
export function busSlot(placement: Placement | null, first: number): number | null {
  if (!placement || placement.index === null) {
    return placement?.kind === 'beyond' ? -1 : null
  }
  if (placement.kind === 'at') {
    return (placement.index - first) * 2
  }
  if (placement.kind === 'between') {
    return (placement.index - first) * 2 + 1
  }
  return null
}

/**
 * Texto corto de por dónde viene, el mismo en la notificación y en la pestaña.
 * `names` son los nombres de las paradas por índice.
 */
export function describePlacement(placement: Placement | null, targetIndex: number, nameOf: (index: number) => string): string {
  if (!placement) {
    return ''
  }
  if (placement.kind === 'beyond') {
    // Con tu parada cerca del principio del recorrido no hay seis paradas
    // antes: si todas lo esperan, todavía no ha salido de la cabecera.
    return targetIndex < TRACKING_STOPS_BEFORE ? 'sin salir de cabecera' : `más lejos de ${TRACKING_STOPS_BEFORE} paradas`
  }
  if (placement.index === null) {
    return ''
  }
  if (placement.kind === 'at') {
    if (placement.index === targetIndex) {
      return 'en tu parada'
    }
    if (placement.index > targetIndex) {
      return 'ya ha pasado'
    }
    return `llegando a ${nameOf(placement.index)}`
  }
  if (placement.kind === 'between') {
    if (placement.index >= targetIndex) {
      return 'ya ha pasado'
    }
    return `entre ${nameOf(placement.index)} y ${nameOf(placement.index + 1)}`
  }
  return ''
}

/**
 * A cuántas paradas de la del aviso está el autobús, en palabras: «a 3
 * paradas», «a 1 parada», «en tu parada» o «más lejos de 6 paradas». Vacío si el
 * barrido no lo sitúa (o lo sitúa ya pasado): nunca se extrapola.
 *
 * `offset` es el índice de la parada del aviso menos el de la parada del
 * barrido (`Placement.index`), sin recortar; `stopsBefore`, cuántas paradas
 * hay antes de la del aviso en ese sentido. La misma regla, letra por letra,
 * está en BusTrackingService.stopsCountText: la notificación y la tarjeta de
 * Inicio dicen lo mismo (tools/selftest.mjs ejecuta las dos y las compara).
 */
export function describeStopsCount(kind: PlacementKind, offset: number | null, stopsBefore: number): string {
  if (kind === 'beyond') {
    // Cerca de la cabecera no hay seis paradas detrás: «sin salir de cabecera»
    // lo dice ya describePlacement y aquí no se cuenta nada.
    return stopsBefore < TRACKING_STOPS_BEFORE ? '' : `más lejos de ${TRACKING_STOPS_BEFORE} paradas`
  }
  if ((kind !== 'at' && kind !== 'between') || offset === null || offset < 0) {
    return ''
  }
  if (offset === 0) {
    // Entre tu parada y la siguiente ya ha pasado: eso no es «en tu parada».
    return kind === 'at' ? 'en tu parada' : ''
  }
  return offset === 1 ? 'a 1 parada' : `a ${offset} paradas`
}

/**
 * Lo que dicen los paneles abreviados y la notificación tras los minutos: solo
 * a cuántas paradas está («a 3 paradas»), nunca el nombre de las paradas por
 * las que va. Sin recuento se dice lo que hay solo si no nombra ninguna parada
 * («sin salir de cabecera», «ya ha pasado»).
 */
export function stopsSummary(count: string, where: string): string {
  if (count) {
    return count
  }
  return /^(entre|llegando a) /.test(where) ? '' : where
}

/** Primera letra en mayúscula («a 3 paradas» → «A 3 paradas»). */
export function capitalize(text: string): string {
  return text.replace(/^./, (letter) => letter.toUpperCase())
}

/**
 * El barrido entero, para la web sin servicio nativo. `fetchStop` hace UNA
 * consulta; aquí se pone el orden, la pausa y el corte.
 */
export async function runSweep(options: {
  stopCount: number
  targetIndex: number
  skip: number
  strategy?: SweepStrategy
  fetchStop: (index: number) => Promise<SweepStop>
  onStop?: (index: number, stop: SweepStop) => void
  shouldStop?: () => boolean
  sleep?: (ms: number) => Promise<void>
  gapMs?: number
}): Promise<{ results: Map<number, SweepStop>, located: LocateResult, requests: number }> {
  const { stopCount, targetIndex, skip } = options
  const { first, last } = trackingRange(stopCount, targetIndex)
  const strategy = options.strategy ?? 'auto'
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const gap = options.gapMs ?? SWEEP_GAP_MS
  const results = new Map<number, SweepStop>()
  let located: LocateResult = { placement: unknown('pending'), complete: false }
  let requests = 0

  for (const index of sweepOrder(stopCount, targetIndex)) {
    if (options.shouldStop?.()) {
      break
    }
    if (requests > 0) {
      await sleep(gap)
    }
    const stop = await options.fetchStop(index)
    requests += 1
    results.set(index, stop)
    options.onStop?.(index, stop)

    if (stop.status === 'throttled') {
      // La fuente pide aflojar: se corta el barrido entero.
      located = locateBus({ results, targetIndex, first, last, skip, strategy })
      if (!located.complete) {
        located = { placement: { ...located.placement, kind: 'unknown', index: null, reason: 'cut' }, complete: true }
      }
      break
    }
    if (index > targetIndex) {
      continue
    }
    located = locateBus({ results, targetIndex, first, last, skip, strategy })
    if (located.complete) {
      break
    }
  }

  return { results, located, requests }
}

/** Filas de la línea a partir de llegadas ya leídas por la app. */
export function rowsFromArrivals(arrivals: Array<{
  lineId: string
  minutesUntil: number
  status: string
  distanceMeters?: number
  pastStopMeters?: number
  vehicleId?: string
}>, lineId: string): SweepRow[] {
  return sortRows(arrivals
    .filter((item) => item.lineId === lineId)
    .map((item) => ({
      vehicleId: item.vehicleId ? String(item.vehicleId) : null,
      minutes: item.minutesUntil,
      arriving: item.status === 'arriving',
      distanceMeters: typeof item.distanceMeters === 'number'
        ? item.distanceMeters
        : typeof item.pastStopMeters === 'number' ? -item.pastStopMeters : null,
    })))
}

/**
 * Lo que la app sabe del barrido de un aviso. Se dibuja SIEMPRE el último
 * barrido completo (`live`): el que está en curso (`progress`) solo lo sustituye
 * al terminar, para que nada parpadee mientras se consultan las paradas.
 */
export interface TrackingSweepState {
  live: {
    directionKey: string
    targetIndex: number
    results: Record<number, SweepStop>
    placement: Placement
    at: number
  } | null
  progress: Record<number, SweepStop>
}

/**
 * Reconstruye la colocación con los datos recibidos y, si la da el servicio
 * nativo, respeta SU respuesta (la misma que escribe en la notificación). Las
 * filas emparejadas salen de aquí: son las distancias que la fuente dio.
 */
export function placementFrom(
  results: Record<number, SweepStop>,
  stopCount: number,
  targetIndex: number,
  skip: number,
  native: { kind: PlacementKind, offset: number | null } | null,
): Placement {
  const { first, last } = trackingRange(stopCount, targetIndex)
  const map = new Map<number, SweepStop>()
  for (const [key, value] of Object.entries(results)) {
    map.set(Number(key), value)
  }
  const placement = locateBus({ results: map, targetIndex, first, last, skip, strategy: 'auto' }).placement
  if (!native) {
    return placement
  }
  const index = native.offset === null ? null : targetIndex - native.offset
  if (native.kind === placement.kind && index === placement.index) {
    return placement
  }
  return { ...placement, kind: native.kind, index, reason: native.kind === 'unknown' ? placement.reason ?? 'cut' : null }
}
