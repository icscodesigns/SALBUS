import { state } from './state'
import {
  NEAR_METERS,
  STALE_SOURCE_DAYS,
  UPCOMING_DAYS,
  alertCuts,
  cutStatusLabel,
  describeCutDates,
  describeSourceUpdate,
  fetchTrafficCuts,
  formatCutName,
  isSourceStale,
  laterCuts,
  loadLineShapes,
  lineImpacts,
  readCachedCuts,
  relevantCuts,
  writeCachedCuts,
  type DatedCut,
  type LineImpact,
  type LineShape,
  type TrafficCut,
} from './services/traffic-cuts'
import { emptyState, esc, icon, lineChip, skeletonRow } from './ui'
import { refreshIntervalMs } from './services/refresh-config'
import type { LineDirection } from './types'

/**
 * Cortes de tráfico del Ayuntamiento: carga, refresco y pintado.
 *
 * Aquí vive el estado (cortes, trazado de las líneas, línea afectada por cada
 * corte); la lógica pura —parseo, fechas, cruce con el trazado— está en
 * `services/traffic-cuts.ts` y es la que cubren las pruebas.
 *
 * La carga nunca falla de cara a quien usa la app. En el navegador la fuente no
 * se puede leer (no tiene CORS) y en el móvil puede no haber conexión: en los
 * dos casos se enseñan los últimos datos buenos de la caché o, si no hay, un
 * estado vacío. Nada se registra como error ni se avisa con un aviso emergente.
 */

/*
 * Cada cuánto se vuelve a descargar el fichero: `refreshIntervalMs('trafficCuts')`,
 * 3 h recomendadas. El Ayuntamiento lo actualiza más o menos una vez al día:
 * pedirlo cada vez que se abre la app sería gastar datos y trabajar su servidor
 * por nada.
 */

/** Tras un fallo, cuánto se espera para intentarlo otra vez. */
const RETRY_AFTER_FAILURE_MS = 15 * 60 * 1000

type Phase = 'idle' | 'loading' | 'ok' | 'error'

let cuts: TrafficCut[] = []
let fetchedAt: number | null = null
/** Cuándo cambió el fichero en la fuente (`Last-Modified`); null si no se conoce. */
let sourceModified: number | null = null
let phase: Phase = 'idle'
let notify: () => void = () => {}
let started = false
let inFlight = false
let lastAttemptAt = 0

let shapes: LineShape[] | null = null
let shapesPromise: Promise<LineShape[] | null> | null = null
let impactsByCut = new Map<string, LineImpact[]>()

/* ------------------------------------------------------------------ *
 * Carga                                                                *
 * ------------------------------------------------------------------ */

/** Arranca la carga: primero la caché, luego la red. Se llama una vez al arrancar. */
export function initTrafficCuts(onChange: () => void): void {
  notify = onChange
  if (started) {
    return
  }
  started = true

  void (async () => {
    const cached = readCachedCuts()
    if (cached) {
      cuts = cached.cuts
      fetchedAt = cached.fetchedAt
      sourceModified = cached.sourceModified
      await recomputeImpacts()
      notify()
    }

    await refresh()
  })()
}

/** Al volver la app a primer plano: descarga de nuevo solo si ya toca. */
export function refreshTrafficCuts(): void {
  void refresh()
}

/** Ajustes › Datos: descarga ya, haya tocado o no. */
export async function forceTrafficCuts(): Promise<void> {
  await refresh(true)
}

/** Ajustes › Datos: cuándo se descargó y si está descargando. */
export function trafficCutsInfo(): { fetchedAt: number | null, sourceModified: number | null, loading: boolean, failed: boolean } {
  return { fetchedAt, sourceModified, loading: inFlight, failed: phase === 'error' }
}

async function refresh(force = false): Promise<void> {
  if (inFlight) {
    return
  }

  const now = Date.now()
  const fresh = fetchedAt !== null && fetchedAt <= now && now - fetchedAt < refreshIntervalMs('trafficCuts')
  if (!force && (fresh || now - lastAttemptAt < RETRY_AFTER_FAILURE_MS)) {
    return
  }

  inFlight = true
  lastAttemptAt = now
  const failedBefore = phase === 'error'
  phase = 'loading'

  try {
    const downloaded = await fetchTrafficCuts()
    cuts = downloaded.cuts
    fetchedAt = Date.now()
    sourceModified = downloaded.sourceModified
    writeCachedCuts(downloaded.cuts, fetchedAt, new Date(fetchedAt), sourceModified)
    await recomputeImpacts()
    phase = 'ok'
    notify()
  } catch {
    // Sin conexión, o navegador sin CORS: se sigue con lo que hubiera.
    phase = 'error'
    if (!failedBefore && fetchedAt === null) {
      notify()
    }
  } finally {
    inFlight = false
  }
}

/** El trazado de las líneas pesa poco, pero solo se pide una vez por sesión. */
function ensureShapes(): Promise<LineShape[] | null> {
  if (shapes) {
    return Promise.resolve(shapes)
  }

  shapesPromise ??= loadLineShapes()
    .then((loaded) => {
      shapes = loaded
      return loaded
    })
    .catch(() => {
      // Se vuelve a intentar la próxima vez que haga falta.
      shapesPromise = null
      return null
    })

  return shapesPromise
}

async function recomputeImpacts(): Promise<void> {
  const loaded = await ensureShapes()
  const next = new Map<string, LineImpact[]>()

  if (loaded) {
    for (const cut of cuts) {
      next.set(cut.id, lineImpacts(cut, loaded))
    }
  }

  impactsByCut = next
}

/* ------------------------------------------------------------------ *
 * Pintado                                                              *
 * ------------------------------------------------------------------ */

/** Una línea afectada por uno o varios cortes, con los destinos de los sentidos tocados. */
export interface AffectedLine {
  lineId: string
  color: string
  /** Destinos («Vistahermosa») de los sentidos que pasan por el corte; vacío si no se sabe. */
  towards: string[]
}

/** Aviso del pie (las fechas son días completos, la estimación es por cercanía). */
let disclaimerOpen = false

/** Abre o cierra la explicación del icono de información del pie de Tráfico. */
export function toggleTrafficDisclaimer(): void {
  disclaimerOpen = !disclaimerOpen
}

/** «Vistahermosa (232)» → «Vistahermosa». La red trae el número de la parada final. */
export function cleanPlace(name: string): string {
  return name.replace(/\s*\(\s*\d+\s*\)?\s*$/u, '').replace(/\s*\(\d+$/u, '').trim()
}

/** Líneas (y sentidos) a los que afecta un conjunto de cortes, por número de línea. */
export function affectedLines(items: DatedCut[]): AffectedLine[] {
  const byLine = new Map<string, Map<string, LineDirection>>()

  for (const item of items) {
    for (const impact of impactsByCut.get(item.cut.id) ?? []) {
      const directions = byLine.get(impact.lineId) ?? new Map<string, LineDirection>()
      for (const key of impact.directionKeys) {
        const direction = state.network?.directionByKey.get(key)
        if (direction && !direction.circular) {
          directions.set(key, direction)
        }
      }
      byLine.set(impact.lineId, directions)
    }
  }

  return Array.from(byLine.entries())
    .sort(([left], [right]) => left.localeCompare(right, 'es', { numeric: true }))
    .map(([lineId, directions]) => {
      // Los recorridos parciales (refuerzos hasta Gran Vía, Hospitales…) van
      // por el mismo sitio que el completo: si el completo ya está, sobran.
      const all = Array.from(directions.values())
      const main = all.filter((direction) => !direction.partial)
      const towards = new Set((main.length > 0 ? main : all).map((direction) => cleanPlace(direction.destination)))
      return {
        lineId,
        color: state.network?.getLineColor(lineId) ?? '#173764',
        towards: Array.from(towards).sort((left, right) => left.localeCompare(right, 'es')),
      }
    })
}

/** Solo cuentan los cortes que tocan el trazado de alguna línea. */
function affecting(items: DatedCut[]): DatedCut[] {
  return items.filter((item) => (impactsByCut.get(item.cut.id)?.length ?? 0) > 0)
}

/** Estado de los datos de cortes, para quien los resume fuera de esta pestaña. */
export function trafficCutsPhase(): 'loading' | 'error' | 'ok' {
  if (fetchedAt !== null) {
    return 'ok'
  }
  return phase === 'idle' || phase === 'loading' ? 'loading' : 'error'
}

/**
 * Lo que enseña la etiqueta de cortes del panel de Inicio: las líneas
 * afectadas por cortes en curso o que empiezan en los próximos
 * `ALERT_SOON_DAYS` días, con su sentido. Un corte que no toca ninguna línea no
 * le importa a quien usa el autobús, así que no cuenta.
 */
export function homeTrafficSummary(): { cuts: number, lines: AffectedLine[] } {
  const items = affecting(alertCuts(cuts, new Date()))
  return { cuts: items.length, lines: affectedLines(items) }
}

/** «→ Vistahermosa, Aldehuela» o nada si no se sabe el sentido. */
export function towardsLabel(line: AffectedLine): string {
  return line.towards.length > 0 ? line.towards.join(', ') : 'ambos sentidos'
}

/**
 * Contenido de la pestaña Tráfico: cortes en curso y de los próximos días que
 * afectan a alguna línea. El título lo pone el encabezado de la pestaña
 * (`renderTabHeader` en views); la fecha de los datos va en el pie.
 */
export function renderTrafficCutsSection(variant: 'a' | 'b'): string {

  // Nunca ha habido datos: navegador sin proxy o sin conexión.
  if (fetchedAt === null) {
    if (phase === 'idle' || phase === 'loading') {
      return `
        ${skeletonRow()}
        ${skeletonRow()}
        <p class="text-tiny">Consultando los cortes de tráfico del Ayuntamiento…</p>
      `
    }

    return `
      <section class="card"><div class="card-body">
        ${emptyState(
          'warn',
          'Sin datos de cortes',
          'No se han podido consultar los cortes de tráfico del Ayuntamiento. Se volverá a intentar cuando haya conexión.',
        )}
      </div></section>
    `
  }

  const today = new Date()
  const items = affecting(relevantCuts(cuts, today))
  const later = affecting(laterCuts(cuts, today))

  const list = (group: DatedCut[]) =>
    `<div class="tcut-list">${group.map((item) => renderCut(item, today, variant)).join('')}</div>`

  const soon = items.length === 0
    ? `<section class="card"><div class="card-body">${emptyState(
        'check',
        'Ninguna línea afectada',
        'No hay cortes de tráfico en curso ni previstos en los próximos días que afecten al recorrido de alguna línea.',
      )}</div></section>`
    : list(items)

  return `
    <div class="traffic-body">
      ${later.length > 0 && items.length > 0 ? `<h3 class="traffic-group">En curso y próximos ${UPCOMING_DAYS} días</h3>` : ''}
      ${soon}
      ${later.length > 0 ? `<h3 class="traffic-group">Programados más adelante</h3>${list(later)}` : ''}
    </div>
    ${renderTrafficFoot(today)}
  `
}

/** Pie de la pestaña: fecha de los datos y, tras el icono, el aviso sobre cómo se estiman. */
function renderTrafficFoot(today: Date): string {
  if (fetchedAt === null) {
    return ''
  }

  const stale = isSourceStale(sourceModified, today)

  return `
    <footer class="traffic-foot${stale ? ' is-warn' : ''}">
      <div class="traffic-foot-row" role="status">
        ${icon(stale ? 'warn' : 'clock')}
        <span class="traffic-foot-text">${esc(describeSourceUpdate(sourceModified, fetchedAt, today))}</span>
        <button
          class="traffic-foot-info"
          type="button"
          data-action="toggle-traffic-disclaimer"
          aria-expanded="${disclaimerOpen}"
          aria-label="${disclaimerOpen ? 'Ocultar' : 'Ver'} cómo se calculan los cortes"
        >${icon('info')}</button>
      </div>
      <div class="traffic-foot-more${disclaimerOpen ? ' is-open' : ''}"${disclaimerOpen ? '' : ' inert'}>
        <div class="traffic-foot-more-inner">
          ${stale ? `<p>La fuente lleva más de ${STALE_SOURCE_DAYS} días sin cambios: puede haber cortes recientes que aún no aparecen aquí.</p>` : ''}
          <p>Las fechas son días completos: la fuente no indica la hora de inicio ni de fin.</p>
          <p>Las líneas se estiman por cercanía de su trazado al corte (a menos de ${NEAR_METERS} m de la calle): no es un
          aviso de desvíos del Ayuntamiento y un corte puede dejar un carril libre.</p>
        </div>
      </div>
    </footer>
  `
}

/** Fechas compactas: «30 nov – 30 dic» o «9 dic · solo ese día». */
function shortDates(item: DatedCut, today: Date): string {
  const text = describeCutDates(item.cut, today)
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Etiqueta corta del estado para la columna/etiqueta del panel. */
function shortStatus(item: DatedCut): string {
  if (item.status === 'active') {
    return item.daysLeft <= 1 ? 'Acaba hoy' : 'En curso'
  }
  if (item.daysToStart <= 0) {
    return 'Hoy'
  }
  if (item.daysToStart === 1) {
    return 'Mañana'
  }
  return item.daysToStart >= 60 ? `En ${Math.round(item.daysToStart / 30)} meses` : `En ${item.daysToStart} días`
}

function renderCut(item: DatedCut, today: Date, variant: 'a' | 'b'): string {
  const lines = affectedLines([item])
  const active = item.status === 'active'
  const name = esc(formatCutName(item.cut.name))
  const status = esc(shortStatus(item))
  const statusLong = esc(cutStatusLabel(item))
  const dates = esc(shortDates(item, today))

  if (variant === 'b') {
    return `
      <article class="card tcut-b${active ? ' is-active' : ''}">
        <div class="tcut-b-main">
          <div class="tcut-b-head">
            <h3 class="tcut-name">${name}</h3>
            <span class="tcut-pill" title="${statusLong}">${status}</span>
          </div>
          <div class="tcut-b-lines">
            ${lines
              .map((line) => `
                <span class="tcut-b-line">${lineChip(line.lineId, line.color, 'sm')}<span>${esc(
                  line.towards.length > 0 ? `→ ${line.towards.join(', ')}` : 'Ambos sentidos',
                )}</span></span>`)
              .join('')}
          </div>
          <p class="tcut-dates">${icon('timetable')}<span>${dates}</span></p>
        </div>
      </article>
    `
  }

  return `
    <article class="card tcut-a${active ? ' is-active' : ''}">
      <div class="tcut-a-lines">
        ${lines
          .map((line) => `
            <span class="tcut-a-line">${lineChip(line.lineId, line.color, 'sm')}<span class="tcut-a-towards">${esc(
              line.towards.length > 0 ? `→ ${line.towards.join(', ')}` : 'Ambos sentidos',
            )}</span></span>`)
          .join('')}
      </div>
      <div class="tcut-a-main">
        <h3 class="tcut-name">${name}</h3>
        <p class="tcut-dates">${icon('timetable')}<span>${dates}</span></p>
      </div>
      <div class="tcut-a-status" title="${statusLong}">
        ${icon(active ? 'warn' : 'clock')}
        <span>${status}</span>
      </div>
    </article>
  `
}
