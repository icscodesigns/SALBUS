import { getClientHealth } from './services/arrivals'
import { describeArrivalDetail, type ArrivalDetailKind } from './services/arrival-parser'
import {
  nearestStops,
  type BusLeg,
  type Itinerary,
  type NearbyStop,
  type RouteLeg,
} from './services/routing'
import { locateBus } from './services/bus-position'
import {
  currentDayType,
  estimateArrivalsFromSchedule,
  SCHEDULE_ESTIMATE_ERROR_MINUTES,
} from './services/schedule'
import { describeScheduleOrigin, scheduleOriginWarning } from './services/gtfs-feed'
import {
  APP_VERSION,
  ARRIVALS_PREVIEW,
  ARRIVALS_STALE_MS,
  favouriteLabel,
  formatMinutesClock,
  isFavourite,
  isWithinWindow,
  MAX_TRACKING_SKIP,
  parseClockToMinutes,
  PUNCTUALITY_ENABLED,
  ROUTE_PLANNER_ENABLED,
  state,
  type MonitorTrace,
  summariseMonitor,
  trackingBusTarget,
  TRACKING_BUS_TARGET_MAX,
  TRACKING_WARN_OPTIONS,
  type InfoSection,
  type MonitorJob,
  type MonitorRow,
  type RoutePoint,
  type SettingsPanel,
  type TabId,
  type TrackingJob,
} from './state'
import type {
  Arrival,
  LineDirection,
  NetworkStop,
  ServiceDayType,
  StopFeed,
  TransitLine,
} from './types'
import { renderLegalNotice, renderLegalSettings, renderLegalSheet } from './legal'
import { igGuide, isIgTab, renderInfographic } from './infographics'
import { HOLIDAY_SOURCES, holidayOn, holidaysRefreshing, holidaysUpdatedAt, scheduleStateLabel } from './services/holidays'
import { homeTrafficSummary, renderTrafficCutsSection, trafficCutsInfo, trafficCutsPhase, type AffectedLine } from './traffic-view'
import { DESIGN } from './design'
import { formatDistance } from './services/bus-geo'
import {
  busSlot,
  capitalize,
  describePlacement,
  describeStopsCount,
  joinStopsCount,
  matchAfter,
  stopsAwayOf,
  trackingRange,
  trackingRows,
  progressRows,
  TRACKING_STOPS_BEFORE,
  type Placement,
  type TrackingStopRow,
} from './services/tracking-sweep'
import {
  formatInterval,
  isRecommended,
  pendingRefreshChange,
  REFRESH_DEFINITIONS,
  refreshDefinition,
  refreshIntervalMs,
} from './services/refresh-config'
import { beginPickerFrame, renderPicker, renderPickerOverlay, type PickerOption } from './picker'
import {
  arrivalTone,
  emptyState,
  esc,
  feedPill,
  formatAge,
  formatClock,
  formatLongDate,
  icon,
  infoChips,
  lineChip,
  liveMinutes,
  notice,
  renderEta,
  skeletonRow,
} from './ui'

/* ------------------------------------------------------------------ *
 * Ayudantes de dominio                                                 *
 * ------------------------------------------------------------------ */

export function stopName(stopId: string): string {
  return state.network?.stopById.get(stopId)?.stopName ?? `Parada ${stopId}`
}

export function lineColor(lineId: string): string {
  return state.network?.getLineColor(lineId) ?? '#173764'
}

export function lineOf(lineId: string): TransitLine | null {
  return state.network?.lineById.get(lineId) ?? null
}

/**
 * La fuente de llegadas solo dice "Línea N", no el sentido. Se resuelve con la
 * red oficial: si por esa parada solo pasa un sentido de la linea, se muestra su
 * destino; si pasan varios, se muestra el nombre de la linea para no inventar.
 */
export function describeArrival(stopId: string, lineId: string): string {
  const network = state.network
  if (!network) {
    return `Línea ${lineId}`
  }

  const directions = network
    .getDirectionsThroughStop(stopId, lineId)
    .filter((direction) => !direction.partial)

  if (directions.length === 1) {
    return `Hacia ${directions[0].destination}`
  }

  const line = network.lineById.get(lineId)
  if (line) {
    return line.title
  }

  return `Línea ${lineId}`
}

/**
 * Nombre de un autobús en la lista de una parada: solo hacia dónde va
 * («Dirección Buenos Aires»); el número ya lo dice el distintivo. Si la línea
 * pasa por la parada en más de un sentido y no se sabe cuál, el nombre de la
 * línea.
 */
function arrivalDirection(stopId: string, lineId: string): string {
  const directions = state.network?.getDirectionsThroughStop(stopId, lineId).filter((direction) => !direction.partial) ?? []
  if (directions.length === 1) {
    return `Dirección ${directions[0].destination.replace(/\s*\(\d+\)\s*$/, '')}`
  }
  return lineOf(lineId)?.title ?? `Línea ${lineId}`
}

function feedOf(stopId: string): StopFeed | undefined {
  return state.feeds[stopId]
}

/**
 * Sentidos entre los que puede venir el autobús de un aviso en esa parada.
 *
 * Con uno solo no hay nada que preguntar. Con varios sí, y hay que preguntarlo:
 * la fuente oficial dice "Línea 4, 7 minutos" y nunca hacia dónde va, así que la
 * única forma de saber por qué recorrido viene es que lo diga quien está
 * esperando —que lo sabe, porque es el autobús que quiere coger—.
 *
 * Los trayectos parciales son variantes del mismo sentido, no otro sentido: si
 * al quitarlos queda uno solo, no hay ambigüedad ninguna.
 */
export function trackingDirectionOptions(stopId: string, lineId: string): LineDirection[] {
  const through = state.network?.getDirectionsThroughStop(stopId, lineId) ?? []

  if (through.length <= 1) {
    return through
  }

  const complete = through.filter((direction) => !direction.partial)
  return complete.length > 0 ? complete : through
}

/* ------------------------------------------------------------------ *
 * Por donde viene el autobus                                           *
 * ------------------------------------------------------------------ */

/**
 * En cual de las paradas de la ventana esta el autobus.
 *
 * La fuente oficial NUNCA dice donde esta un autobus: por cada parada solo
 * publica "linea N, M minutos". Lo unico que delata una presencia es que ese
 * contador caiga a cero o uno, o que la fuente diga "LLEGANDO A PARADA". Asi
 * que se mira eso mismo en las paradas anteriores del recorrido —que vienen ya
 * en el orden real del trayecto— y, dentro del tramo mas avanzado que lo
 * cumpla, se toma su parada MAS LEJANA.
 *
 * El tramo mas avanzado porque los datos de la ventana NO son del mismo
 * instante (se consultan en serie, una cada dos segundos) y puede quedar un
 * "llegando" rezagado varias paradas atras. La mas lejana de ese tramo porque,
 * con paradas seguidas y cercanas, el mismo autobus sale "llegando" en dos o
 * tres a la vez, y la mas avanzada lo adelantaba respecto a donde esta.
 * La regla vive en `locateBus` (services/bus-position.ts).
 *
 * Devuelve el indice dentro de `window`, o -1 si no consta en ninguna.
 *
 * Esta funcion es la que comparten "ver por donde viene" y el aviso de proximo
 * bus. Tenerla una sola vez es lo que impide que las dos pantallas acaben
 * diciendo que el autobus esta en dos sitios distintos.
 */
export function locateBusInWindow(window: NetworkStop[], lineId: string): number {
  return locateBus(
    window.map((stop) => {
      const arrival = feedOf(stop.stopId)
        ?.arrivals.filter((item) => item.lineId === lineId)
        .sort((left, right) => liveMinutes(left) - liveMinutes(right))[0]

      // `liveMinutes` envejece el contador con lo que ha pasado desde que se
      // obtuvo: sin eso, la parada consultada hace catorce segundos seguiria
      // diciendo el numero de hace catorce segundos.
      return arrival ? liveMinutes(arrival) : null
    }),
  )
}

/**
 * El autobus que sigue un aviso: el proximo de la linea o, si hay que dejar
 * pasar uno, el que viene detras. `null` si la fuente no lo publica.
 */
export function trackingArrival(job: TrackingJob): Arrival | null {
  const line = (feedOf(job.stopId)?.arrivals ?? [])
    .filter((item) => item.lineId === job.lineId)
    .sort((left, right) => liveMinutes(left) - liveMinutes(right))
  return line[job.skip] ?? null
}

/** "2º autobús · " (o 3º…) mientras el aviso deja pasar alguno; vacío si no. */
function skipLabel(job: TrackingJob): string {
  return job.skip > 0 ? `${job.skip + 1}º autobús · ` : ''
}

/**
 * A cuantas paradas viene el autobus de un aviso.
 *
 * `null` cuando no se puede afirmar: el aviso no tiene sentido resuelto (por su
 * parada pasa mas de un sentido de la linea), el autobus todavia esta lejos y no
 * se le busca, o simplemente no consta en ninguna de las paradas miradas.
 * Callarse es la respuesta correcta a las tres: un recuento inventado manda a
 * mirar a la calle equivocada.
 */
export function trackingStopsAway(job: TrackingJob): number | null {
  return trackingLive(job)?.stopsAway ?? null
}

/** «entre X e Y», «llegando a X»…: por dónde viene, para la notificación de la web. */
export function trackingWhere(job: TrackingJob): string {
  return trackingLive(job)?.where ?? ''
}

/**
 * «a 3 paradas · entre X e Y»: paradas y por dónde viene, para la notificación
 * de la web. La misma línea que escribe el servicio nativo (`joinStopsCount`).
 */
export function trackingSummary(job: TrackingJob): string {
  const live = trackingLive(job)
  return live ? joinStopsCount(live.count, live.where) : ''
}

/** Lo que sabe el panel de Seguir de un aviso: su ventana de paradas y dónde va su autobús. */
export interface TrackingLiveView {
  direction: LineDirection
  stops: NetworkStop[]
  targetIndex: number
  first: number
  last: number
  rows: TrackingStopRow[]
  /** Colocación del último barrido completo, o `null` si es viejo o no hay. */
  placement: Placement | null
  /** Lugar del icono en medias paradas desde la primera fila (ver `busSlot`). */
  slot: number | null
  stopsAway: number | null
  /** «a 3 paradas», «en tu parada»…: lo mismo que la notificación (`describeStopsCount`). */
  count: string
  /** «entre X e Y», «llegando a X»…: lo mismo que la notificación. */
  where: string
  vehicleId: string | null
  /** Cuándo terminó el barrido que se enseña. */
  fixAt: number | null
  /** Metros que la fuente da hasta tu parada en ese barrido. */
  targetMeters: number | null
  /** Hay un barrido en curso y ya han respondido algunas paradas. */
  sweeping: boolean
}

/** Un barrido de hace más de esto ya no sitúa al autobús: se dice que se busca. */
const TRACKING_FIX_MAX_AGE_MS = 3 * 60_000

/** El sentido del aviso, su parada dentro de él y la ventana que se enseña. */
export function trackingGeometry(job: TrackingJob): { direction: LineDirection, targetIndex: number, first: number, last: number } | null {
  const network = state.network
  if (!network || !job.directionKey) {
    return null
  }
  const direction = network.directionByKey.get(job.directionKey)
  if (!direction) {
    return null
  }
  const targetIndex = direction.stops.findIndex((stop) => stop.stopId === job.stopId)
  if (targetIndex < 0) {
    return null
  }
  return { direction, targetIndex, ...trackingRange(direction.stops.length, targetIndex) }
}

/**
 * Seguimiento por BARRIDO de paradas, solo con lo que dice la fuente.
 *
 * En cada refresco se consultan la parada siguiente a la tuya, la tuya y las
 * anteriores hasta dar con el autobús (y una más); el servicio nativo lo hace
 * con la app en segundo plano y la web cuando no hay servicio. Aquí solo se
 * lee el resultado: dónde está el autobús y qué distancia dio la fuente en
 * cada parada. Nada se proyecta sobre el mapa ni se calcula con rectas.
 */
export function trackingLive(job: TrackingJob): TrackingLiveView | null {
  const geometry = trackingGeometry(job)
  if (!geometry) {
    return null
  }
  const { direction, targetIndex, first, last } = geometry
  const stops = direction.stops

  const sweep = state.trackingSweeps[job.id]?.live ?? null
  const fresh = sweep !== null && sweep.directionKey === job.directionKey && sweep.targetIndex === targetIndex
    && Date.now() - sweep.at <= TRACKING_FIX_MAX_AGE_MS
  const placement = fresh ? sweep.placement : null
  const head = placement?.matched[targetIndex]
  const after = fresh && placement && last > targetIndex
    ? matchAfter(sweep.results[last], placement, head)
    : null
  // Lo del barrido en curso entra fila a fila según responde cada parada.
  const progress = state.trackingSweeps[job.id]?.progress ?? {}
  const rows = progressRows(
    trackingRows(first, last, targetIndex, placement, after),
    progress,
    targetIndex,
    first,
    last,
    job.skip,
    fresh,
  )
  const nameOf = (index: number): string => stops[index]?.stopName ?? stops[index]?.stopId ?? ''

  return {
    direction,
    stops,
    targetIndex,
    first,
    last,
    rows,
    placement,
    slot: busSlot(placement, first),
    stopsAway: placement ? stopsAwayOf(placement, targetIndex) : null,
    count: placement
      ? describeStopsCount(placement.kind, placement.index === null ? null : targetIndex - placement.index, targetIndex)
      : '',
    where: describePlacement(placement, targetIndex, nameOf),
    vehicleId: placement?.vehicleId ?? null,
    fixAt: fresh ? sweep.at : null,
    targetMeters: head && head.distanceMeters !== null ? head.distanceMeters : null,
    sweeping: Object.keys(progress).length > 0,
  }
}

export { describeStopsAway } from './services/bus-position'

/* ------------------------------------------------------------------ *
 * Cascarón                                                             *
 * ------------------------------------------------------------------ */

interface TabDefinition {
  id: TabId
  label: string
  iconName: string
}

/**
 * Barra inferior. "Mis paradas" ya no es una pestaña propia —vive dentro de
 * Inicio— y Ajustes se abre desde el icono de la barra superior, junto al de
 * actualizar: son dos destinos menos que elegir cada vez que se mira abajo.
 *
 * Inicio, Buscar, Seguir, Tráfico (el informe de cortes del Ayuntamiento) e
 * Info (los horarios de cada línea). "Puntualidad" solo aparece si su función
 * vuelve a encenderse (`PUNCTUALITY_ENABLED`).
 */
const TABS: TabDefinition[] = [
  { id: 'inicio', label: 'Inicio', iconName: 'home' },
  { id: 'buscar', label: 'Buscar', iconName: 'search' },
  { id: 'seguimiento', label: 'Seguir', iconName: 'route' },
  { id: 'monitor', label: 'Puntualidad', iconName: 'chart' },
  { id: 'trafico', label: 'Tráfico', iconName: 'warn' },
  { id: 'info', label: 'Horarios', iconName: 'timetable' },
]

/**
 * Pestañas que se ven ahora mismo.
 *
 * "Info" está SIEMPRE, al contrario que la antigua "Mapas": recoge los horarios
 * oficiales de cada línea, que salen del GTFS que ya viaja dentro de la app y no
 * dependen de nada experimental. Lo que sigue detrás del interruptor de Ajustes
 * es su apartado "Cómo llegar" —el planificador de rutas—, y se anuncia DENTRO
 * de la pestaña en vez de hacer desaparecer la pestaña entera: quien viene a
 * mirar un horario no tiene por qué enterarse de que existe un experimento.
 */
function visibleTabs(): TabDefinition[] {
  return TABS.filter((tab) => tab.id !== 'monitor' || PUNCTUALITY_ENABLED)
}

/** Ajustes no esta en la barra, pero su pantalla tambien necesita titulo. */
const TAB_TITLES: Record<TabId, string> = {
  inicio: 'Inicio',
  buscar: 'Buscar',
  seguimiento: 'Seguir',
  monitor: 'Puntualidad',
  trafico: 'Tráfico',
  info: 'Horarios',
  ajustes: 'Ajustes',
}

export function renderApp(): string {
  beginPickerFrame()
  return `
    <div class="app-shell">
      ${renderTopbar()}
      <main class="screen" id="screen">${renderScreen()}</main>
      ${renderTabbar()}
    </div>
    ${renderSheet()}
    ${renderTour()}
    ${renderHelpDialog()}
    ${renderStopDialog()}
    ${renderUpdateDialog()}
    ${renderPickerOverlay()}
    ${renderRefreshDialog()}
    ${renderToast()}
  `
}

function renderTopbar(): string {
  const health = getClientHealth()
  const busy = state.refreshing || health.queued > 0

  const subtitle = state.refreshQueueLabel
    ?? (state.lastRefreshAt ? `Actualizado ${formatAge(state.lastRefreshAt)}` : 'Sin datos todavía')
  const age = shortAge(state.lastRefreshAt)

  return `
    <header class="topbar">
      <div class="topbar-mark"><img src="/favicon.svg" alt="" /></div>
      <div class="topbar-copy">
        <h1 class="topbar-title">${esc(TAB_TITLES[state.tab] ?? 'SALBUS')}</h1>
      </div>
      <div class="topbar-actions">
        <button
          class="icon-btn topbar-refresh${busy ? ' is-spinning' : ''}"
          type="button"
          data-action="refresh"
          aria-label="Actualizar ahora. ${esc(subtitle)}"
          title="${esc(subtitle)}"
          ${busy ? 'disabled' : ''}
        >${icon('refresh')}<span class="topbar-age" aria-hidden="true">${esc(age)}</span></button>
        ${
          // Cada pestaña lleva su propia infografía: el botón abre la de la
          // pestaña en la que estás. Ajustes no tiene.
          isIgTab(state.tab)
            ? `<button
                 class="icon-btn"
                 type="button"
                 data-action="help-open"
                 data-topic="${state.tab}"
                 aria-label="Cómo se usa ${esc(igGuide(state.tab).label)}"
               >${icon('info')}</button>`
            : ''
        }
        <button
          class="icon-btn${state.tab === 'ajustes' ? ' is-current' : ''}"
          type="button"
          data-action="tab"
          data-tab="ajustes"
          aria-label="Ajustes"
          ${state.tab === 'ajustes' ? 'aria-current="page"' : ''}
        >${icon('settings')}</button>
      </div>
    </header>
  `
}

/** «16 s», «3 min», «2 h»: la edad de los datos en el botón de actualizar. */
function shortAge(at: number | null): string {
  if (!at) {
    return '—'
  }
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) {
    return `${seconds} s`
  }
  const minutes = Math.round(seconds / 60)
  return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`
}

function renderTabbar(): string {
  const trackingActive = state.trackings.some((job) => job.active)
  const tabs = visibleTabs()
  const current = Math.max(0, tabs.findIndex((tab) => tab.id === state.tab))

  // La pastilla azul es UN solo elemento que se desliza hasta la pestaña
  // activa (transform), en vez de encenderse y apagarse en cada botón.
  // Fuera de las pestañas (Ajustes) no se ve.
  const onTab = tabs.some((tab) => tab.id === state.tab)

  return `
    <nav class="tabbar" aria-label="Secciones" style="--tab-n:${tabs.length};--tab-i:${current}">
      <span class="tabbar-pill${onTab ? '' : ' is-hidden'}" aria-hidden="true"></span>
      ${tabs.map((tab) => {
        const isCurrent = tab.id === state.tab
        const dot = tab.id === 'seguimiento' && trackingActive ? '<span class="tab-dot"></span>' : ''
        return `
          <button
            class="tabbar-item"
            type="button"
            data-action="tab"
            data-tab="${tab.id}"
            ${isCurrent ? 'aria-current="page"' : ''}
          >${icon(tab.iconName)}${dot}<span>${esc(tab.label)}</span></button>
        `
      }).join('')}
    </nav>
  `
}

function renderToast(): string {
  if (!state.toast) {
    return ''
  }

  const toneClass = state.toast.tone === 'error' ? ' is-error' : state.toast.tone === 'success' ? ' is-success' : ''
  return `<div class="toast${toneClass}" role="status">${esc(state.toast.message)}</div>`
}

function renderScreen(): string {
  if (!state.ready) {
    return renderBooting()
  }

  switch (state.tab) {
    case 'inicio':
      return renderInicio()
    case 'buscar':
      return renderBuscar()
    case 'seguimiento':
      return renderSeguimiento()
    case 'monitor':
      // Deshabilitada: una pestaña guardada de antes cae en Inicio.
      return PUNCTUALITY_ENABLED ? renderMonitor() : renderInicio()
    case 'trafico':
      return renderTrafico()
    case 'info':
      return renderInfo()
    case 'ajustes':
      return renderAjustes()
    default:
      return renderInicio()
  }
}

/**
 * Aviso de version nueva. Ventana centrada, por encima de todo: es lo primero
 * que hay que decidir al abrir la app. Ensena lo minimo: que la hay, cual es,
 * que va a pasar y los botones. Nada de notas de la version ni tamano del
 * descargable: son datos que nadie lee en un aviso y que solo alargan la
 * decision.
 *
 * «Ahora no» solo vale para esta sesion (`dismissed` no se guarda en disco):
 * mientras la actualizacion siga pendiente, la ventana vuelve en cada arranque.
 * Pasados diez dias desde la primera version pendiente (`update.mandatory`) ya
 * no hay «Ahora no» ni X: solo actualizar.
 */
function renderUpdateDialog(): string {
  const update = state.update
  const active = update.phase === 'available'
    || update.phase === 'downloading'
    || update.phase === 'ready'
    || update.phase === 'installing'
    || (update.phase === 'error' && update.release !== null)

  // El tour manda mientras esta abierto: dos ventanas apiladas no se leen.
  // Obligatoria: «Ahora no» no existe, asi que `dismissed` no la oculta.
  const mandatory = update.mandatory
  if (!active || (update.dismissed && !mandatory) || !update.release || !state.ready || state.tour.open) {
    return ''
  }

  const needsPermission = update.phase === 'ready' && !update.canInstall
  /** Una descarga o una instalacion en curso no se dejan cerrar a medias. */
  const busy = update.phase === 'downloading' || update.phase === 'installing'
  /** Ni a medias ni, si es obligatoria, en ningun momento. */
  const closable = !busy && !mandatory

  /** La descarga llena el propio boton (opcion A): sin barra aparte. */
  const fill = update.phase === 'downloading'
    ? `<span class="update-fill${update.percent < 0 ? ' is-indeterminate' : ''}" style="width:${
        update.percent >= 0 ? update.percent : 100
      }%"></span>`
    : ''

  return `
    <div class="modal-backdrop"></div>
    <section class="modal update-sheet" role="dialog" aria-modal="true" aria-label="Hay una versión nueva">
      <span class="update-grab" aria-hidden="true"></span>
      <div class="update-head">
        <span class="update-appicon" aria-hidden="true"><img src="/icon-mark.svg" alt="" /></span>
        <div class="update-copy">
          <strong>${mandatory ? 'Actualización obligatoria' : 'Hay una versión nueva'}</strong>
          <span>SALBUS v${esc(update.release.versionName)} está lista para descargar</span>
        </div>
      </div>

      <div class="update-versions">
        <span>Tienes<b>v${esc(state.installed.versionName)}</b></span>
        ${icon('chevron')}
        <span class="is-new">Nueva<b>v${esc(update.release.versionName)}</b></span>
      </div>

      ${
        mandatory
          ? notice(
              'warn',
              'Hace más de 10 días que salió una versión que aún no tienes. Para seguir usando SALBUS hay que actualizar.',
            )
          : ''
      }

      ${
        needsPermission
          ? `<p class="update-hint">${icon('info')}<span>Android pide tu permiso para instalar aplicaciones
             fuera de Play Store. Se concede una sola vez, desde los ajustes del sistema.</span></p>`
          : `<p class="update-hint">${icon('info')}<span>Android te pedirá confirmar: pulsa
             <strong>Instalar de todos modos</strong>. Va firmada con la misma clave y tus paradas,
             avisos e historial se conservan.</span></p>`
      }

      ${update.error ? notice('error', update.error) : ''}

      <div class="update-actions">
        ${
          needsPermission
            ? `<button class="btn btn-primary btn-block" type="button" data-action="open-install-settings">
                 Conceder permiso
               </button>`
            : `<button class="btn btn-primary btn-block update-run" type="button" data-action="run-update" ${
                busy ? 'disabled' : ''
              }>${fill}<span class="update-run-label">${esc(updateButtonLabel())}</span></button>`
        }
      </div>

      ${
        !closable
          ? ''
          : `<button class="update-later" type="button" data-action="dismiss-update">Ahora no</button>`
      }
    </section>
  `
}

/** El boton principal absorbe el estado en su etiqueta, sin anadir elementos. */
function updateButtonLabel(): string {
  const update = state.update

  switch (update.phase) {
    case 'downloading':
      return update.percent >= 0 ? `Descargando… ${update.percent} %` : 'Descargando…'
    case 'ready':
      return 'Instalar'
    case 'installing':
      return 'Abriendo el instalador…'
    case 'error':
      return 'Reintentar'
    default:
      return 'Actualizar'
  }
}

function renderBooting(): string {
  if (state.bootError) {
    return `
      ${notice('error', state.bootError)}
      <button class="btn btn-primary btn-block" type="button" data-action="retry-boot">Reintentar</button>
    `
  }

  return `
    <p class="text-muted">${esc(state.bootPhase)}</p>
    ${skeletonRow()}
    ${skeletonRow()}
    ${skeletonRow()}
  `
}

/* ================================================================== *
 * 1 · INICIO                                                          *
 * ================================================================== */

/**
 * Inicio absorbe "Mis paradas".
 *
 * Antes la pantalla abria con "Proximos autobuses" —una mezcla de llegadas de
 * todas las paradas guardadas— y las paradas en si vivian en otra pestaña. Eran
 * los mismos datos contados dos veces, y la lista mezclada no dejaba ver a que
 * parada pertenecia cada autobus. Ahora manda la parada: cada una con lo suyo,
 * en el mismo sitio donde se administran.
 */
function renderInicio(): string {
  return `
    ${renderHero()}

    ${state.trackings
      .filter((job) => job.active)
      .map((job) => renderTrackingBanner(job))
      .join('')}

    ${renderNearestStop()}

    ${renderFavourites()}
  `
}

/** Correo para contar errores y proponer mejoras (Ajustes › Ayuda). */
const SUPPORT_EMAIL = 'icscodesigns@gmail.com'

/** Tarjeta virtual del operador: se abre fuera de la app, en el navegador. */
export const VIRTUAL_CARD_URL = 'https://recargas.salamancadetransportes.com/login'

/** Cuántas líneas afectadas caben en la etiqueta de cortes antes de resumir. */
const HERO_CUT_LINES = 3

/**
 * El panel informativo de Inicio: hora, paradas guardadas, la etiqueta de
 * cortes de tráfico (líneas afectadas y su sentido) y el acceso a la tarjeta
 * virtual. Dos maquetaciones (`DESIGN.hero`) con el mismo contenido.
 *
 * La tarjeta virtual es un enlace con `target="_blank"`: el dominio de
 * recargas no está en `allowNavigation`, así que Android lo abre en el
 * navegador del teléfono y la app no se pierde.
 */
function renderHero(): string {
  const now = new Date()
  const favourites = state.favourites.length
  const clock = `
    <p class="hero-clock" data-live-clock>${esc(formatClock(now))}</p>
    <p class="hero-date">${esc(formatLongDate(now))}</p>
  `
  const cardLink = (extra: string, label: string) => `
    <a class="${extra}" href="${VIRTUAL_CARD_URL}" target="_blank" rel="noopener noreferrer"
       aria-label="Tarjeta virtual: abre la web de recargas en el navegador">${icon('card')}<span>${label}</span></a>`

  if (DESIGN.hero === 'b') {
    return `
      <section class="hero hero-b" aria-label="Resumen">
        <div class="hero-b-top">
          <span class="hero-bus">${icon('bus')}</span>
          <div class="hero-b-copy">
            ${clock}
            <span class="hero-b-count">${favourites} ${favourites === 1 ? 'parada' : 'paradas'}</span>
          </div>
          ${cardLink('hero-b-card', 'Tarjeta<br>virtual')}
        </div>
        <div class="hero-b-cuts">${renderHeroCuts('b')}</div>
      </section>
    `
  }

  // Solo el NÚMERO de cortes que afectan a líneas: el detalle está en Tráfico.
  const cuts = heroCutCount()
  const cutsLabel = cuts.count === null ? 'Cortes' : cuts.count === 1 ? 'Corte de tráfico' : 'Cortes de tráfico'
  const cutsValue = cuts.count === null ? '—' : String(cuts.count)
  const cutsAria = cuts.count === null
    ? 'Cortes de tráfico: sin datos. Abrir Tráfico'
    : `${cuts.count} ${cuts.count === 1 ? 'corte afecta' : 'cortes afectan'} a líneas de autobús. Ver detalles en Tráfico`

  if (DESIGN.heroCuts === 'b') {
    return `
      <section class="hero hero-a hero-c" aria-label="Resumen">
        <div class="hero-top">
          <div>${clock}</div>
          <span class="hero-bus">${icon('bus')}</span>
        </div>
        <div class="hero-c-row">
          <div class="hero-c-item">${icon('pin')}<strong>${favourites}</strong><span>${favourites === 1 ? 'parada' : 'paradas'}</span></div>
          <button class="hero-c-item hero-c-cuts${cuts.tone}" type="button" data-action="tab" data-tab="trafico" aria-label="${esc(cutsAria)}">
            ${icon('warn')}<strong>${esc(cutsValue)}</strong><span>${cuts.count === 1 ? 'corte' : 'cortes'}</span>
          </button>
          ${cardLink('hero-c-item hero-c-card', 'Tarjeta')}
        </div>
      </section>
    `
  }

  return `
    <section class="hero hero-a" aria-label="Resumen">
      <div class="hero-top">
        <div>${clock}</div>
        <span class="hero-bus">${icon('bus')}</span>
      </div>
      <div class="hero-twin is-three">
        <button class="hero-stat hero-twin-btn" type="button" data-action="hero-stops" aria-label="${favourites} ${favourites === 1 ? 'parada guardada' : 'paradas guardadas'}. Ir a Mis paradas">
          <strong>${favourites}</strong><span>${favourites === 1 ? 'Parada' : 'Paradas'}</span>
        </button>
        <button class="hero-stat hero-twin-btn hero-twin-cuts${cuts.tone}" type="button" data-action="tab" data-tab="trafico" aria-label="${esc(cutsAria)}">
          <strong>${esc(cutsValue)}</strong><span>${esc(cutsLabel)}</span>
        </button>
        ${renderHeroDay(now)}
      </div>
      ${cardLink('hero-a-card', 'Tarjeta virtual')}
    </section>
  `
}

/**
 * Casilla «Horario» de Inicio: «Normal» (de lunes a sábado) o «Especial»
 * (domingo o festivo oficial en Salamanca). Nada más: ni «laborable», ni
 * «sábado», ni el nombre del festivo.
 */
function renderHeroDay(now: Date): string {
  const label = scheduleStateLabel(now, holidayOn(now) !== null)
  const kind = label === 'Normal' ? 'normal' : 'especial'
  return `
    <button class="hero-stat hero-twin-btn hero-twin-day is-${kind}" type="button" data-action="tab" data-tab="info"
      aria-label="${esc(`Horario ${label.toLowerCase()}. Ver horarios`)}">
      <em>Horario</em><strong>${esc(label)}</strong>
    </button>`
}

/** Cortes que afectan a alguna línea, para la casilla de Inicio (`null` sin datos). */
function heroCutCount(): { count: number | null, tone: string } {
  if (trafficCutsPhase() !== 'ok') {
    return { count: null, tone: '' }
  }
  const { cuts } = homeTrafficSummary()
  return { count: cuts, tone: cuts > 0 ? ' is-lit' : ' is-clear' }
}

/** La etiqueta de cortes del panel de Inicio: líneas afectadas y hacia dónde van. */
function renderHeroCuts(variant: 'a' | 'b'): string {
  const phase = trafficCutsPhase()
  const { cuts, lines } = homeTrafficSummary()
  const details = `<div class="hero-cuts-foot"><button class="hero-cuts-btn" type="button" data-action="tab" data-tab="trafico">Ver detalles</button></div>`

  let title: string
  let body = ''
  let tone = ''

  if (phase !== 'ok') {
    title = phase === 'loading' ? 'Consultando cortes de tráfico…' : 'Cortes de tráfico: sin datos'
  } else if (lines.length === 0) {
    title = 'Ninguna línea afectada por cortes'
    tone = ' is-clear'
  } else {
    tone = ' is-lit'
    title = variant === 'b'
      ? 'Cortes de tráfico en tus líneas'
      : `${cuts} ${cuts === 1 ? 'corte afecta' : 'cortes afectan'} a`
    const shown = lines.slice(0, HERO_CUT_LINES)
    const rest = lines.length - shown.length
    body = `
      <ul class="hero-cuts-list">
        ${shown.map((line) => renderHeroCutLine(line)).join('')}
      </ul>
      ${rest > 0 ? `<p class="hero-cuts-more">y ${rest} ${rest === 1 ? 'línea más' : 'líneas más'}</p>` : ''}
    `
  }

  return `
    <div class="hero-cuts${tone}">
      <p class="hero-cuts-title">${icon(tone === ' is-clear' ? 'check' : 'warn')}<span>${esc(title)}</span></p>
      ${body}
      ${details}
    </div>
  `
}

function renderHeroCutLine(line: AffectedLine): string {
  const towards = line.towards.length > 0 ? line.towards.join(', ') : 'ambos sentidos'
  return `<li class="hero-cuts-line" title="${esc(`Línea ${line.lineId} hacia ${towards}`)}">${lineChip(line.lineId, line.color, 'sm')}<span>${esc(`→ ${towards}`)}</span></li>`
}

/* ------------------------------------------------------------------ *
 * Parada más cercana (Inicio)                                          *
 * ------------------------------------------------------------------ */

/** Margen mínimo, en metros, que debe ganar otra parada para quitar el sitio a la actual. */
const NEAREST_SWITCH_MIN_METERS = 25

/** Tope de ese margen: con mucho error de GPS no se queda clavada una parada lejana. */
const NEAREST_SWITCH_MAX_METERS = 60

/** Parada que ocupa ahora la tarjeta, para que no cambie con cada lectura. */
let nearestStopId: string | null = null

/**
 * La parada de TODA la red más cercana, o null si Inicio no debe enseñarla.
 *
 * Solo hay tarjeta cuando Inicio ya comprobó que el permiso está concedido y el
 * servicio encendido (`geo.homeEnabled`): aquí nunca se pide nada ni se avisa de
 * que falte. Sin ubicación, o sin ninguna parada a menos de 900 m, no hay tarjeta.
 *
 * Histéresis: las lecturas de GPS bailan unos metros y dos paradas de aceras
 * opuestas están a veinte o treinta. Mientras la actual siga en el radio, otra
 * solo la sustituye si gana por más que el error de la lectura. Y la que está
 * desplegada no se quita de debajo de quien lee sus tiempos.
 */
export function homeNearestStop(): NearbyStop | null {
  const geo = state.geo

  if (!geo.homeEnabled || geo.blocked !== null || !geo.location) {
    nearestStopId = null
    return null
  }

  const nearby = nearestStopsForView()
  const best = nearby[0]

  if (!best) {
    nearestStopId = null
    return null
  }

  const current = nearestStopId
    ? nearby.find((entry) => entry.stop.stopId === nearestStopId)
    : undefined

  if (current) {
    const accuracy = Number.isFinite(geo.location.accuracy) ? geo.location.accuracy : 0
    const margin = Math.min(
      NEAREST_SWITCH_MAX_METERS,
      Math.max(NEAREST_SWITCH_MIN_METERS, accuracy / 2),
    )

    if (current.stop.stopId === state.expandedStopId || current.meters - best.meters < margin) {
      return current
    }
  }

  nearestStopId = best.stop.stopId
  return best
}

/**
 * La tarjeta de la parada más cercana, encima de "Mis paradas".
 *
 * Es la misma tarjeta que una parada guardada —mismo desplegable, mismos
 * tiempos, mismo motor de refresco—, con la distancia en la cabecera. Si la
 * parada ya es favorita se enseña aquí y NO se repite en la lista de debajo
 * (`renderFavourites`): dos tarjetas de la misma parada compartirían
 * desplegable y pedirían los tiempos dos veces.
 */
function renderNearestStop(): string {
  const nearest = homeNearestStop()
  if (!nearest) {
    return ''
  }

  const stopId = nearest.stop.stopId

  return `
    <div class="section-head nearest-head">
      <h2>Parada más cercana</h2>
      <span class="nearest-dist">${icon('crosshair')}${esc(formatMeters(nearest.meters))} · ${esc(
        formatWalk(nearest.minutes),
      )} andando</span>
    </div>
    ${renderStopCard(stopId, nearest)}
  `
}

/**
 * Los próximos autobuses de la parada más cercana, en una línea.
 *
 * La tarjeta plegada no enseña tiempos, pero esta es la que se mira de pie en la
 * calle: tres líneas con sus minutos evitan tener que desplegarla para lo
 * esencial. Sale de los datos que ya hay; no pide nada.
 */
function renderNearestNext(stopId: string): string {
  const feed = feedOf(stopId)
  if (!feed || feed.status === 'error' || feed.arrivals.length === 0) {
    return ''
  }

  const seen = new Set<string>()
  const next = [...feed.arrivals]
    .sort((left, right) => liveMinutes(left) - liveMinutes(right))
    .filter((arrival) => !seen.has(arrival.lineId) && Boolean(seen.add(arrival.lineId)))
    .slice(0, 3)

  return `
    <div class="nearest-next" aria-label="Próximos autobuses">
      ${next
        .map(
          (arrival) => `
            <span class="nearest-next-item">${lineChip(
              arrival.lineId,
              lineColor(arrival.lineId),
              'sm',
            )}<span class="nearest-next-eta">${renderEta(arrival)}</span></span>`,
        )
        .join('')}
    </div>
  `
}

function renderFavourites(): string {
  // La parada más cercana, si es favorita, ya está dibujada arriba.
  const shownNearestId = homeNearestStop()?.stop.stopId ?? null
  const listed = state.favourites.filter((favourite) => favourite.stopId !== shownNearestId)

  if (state.favourites.length === 0) {
    return `
      <section class="card"><div class="card-body">
        ${emptyState(
          'star',
          'Todavía no tienes paradas',
          'Guarda las paradas que más uses y las verás aquí con sus tiempos.',
          '<button class="btn btn-primary" type="button" data-action="tab" data-tab="buscar">Buscar una parada</button>',
        )}
      </div></section>
    `
  }

  return `
    <div class="section-head" id="mis-paradas">
      <h2>Mis paradas</h2>
      <button class="btn btn-secondary btn-sm" type="button" data-action="tab" data-tab="buscar">
        ${icon('plus')} Añadir
      </button>
    </div>
    ${
      listed.length === 0
        ? '<p class="text-tiny">Tu única parada guardada es la más cercana, justo encima.</p>'
        : `<div class="fav-list">${listed.map((favourite) => renderStopCard(favourite.stopId, undefined, listed.length > 1)).join('')}</div>`
    }
  `
}

/**
 * Un aviso de proximo bus, abreviado, en Inicio (diseño A, «filas ordenadas»).
 *
 *  1. La línea, la parada (una línea) con el sentido entero debajo, y los
 *     minutos a la derecha, solos: los botones ya no compiten con ellos.
 *  2. Pastillas de una línea cada una: «A 2 paradas» (destacada) y la
 *     distancia que da la fuente. Si no caben juntas, la segunda baja.
 *  3. Tras una raya fina, «Ver el recorrido» y los botones de saltar (pasar a
 *     seguir al siguiente autobús) y cerrar, de 44 px.
 *
 * Ya no hay pausa: solo puede haber un aviso, y uno en reposo no servía más
 * que para ocupar el hueco.
 */
function renderTrackingBanner(tracking: TrackingJob): string {
  const arrival = trackingArrival(tracking)
  const target = trackingBusTarget()

  // Con un solo autobus por aviso el contador no dice nada: sobra.
  const progress = skipLabel(tracking) + (target > 1
    ? `Autobús ${Math.min(tracking.busesSeen + 1, target)} de ${target} · `
    : '')

  // A cuántas paradas viene: lo mismo que cuenta el panel de Seguir y que dice
  // la notificación, sin nombres de parada (eso queda para Seguir).
  const live = trackingLive(tracking)
  const placed = live !== null && live.placement !== null && live.placement.kind !== 'unknown'
  // Sin recuento solo se dice lo que hay si no nombra ninguna parada
  // («sin salir de cabecera», «ya ha pasado»).
  const lead = !placed
    ? ''
    : live.count || (/^(entre|llegando a) /.test(live.where) ? '' : live.where)
  const distance = placed && live.targetMeters !== null && live.stopsAway !== 0
    ? formatDistance(live.targetMeters)
    : ''
  const pills = [
    lead ? `<span class="trk-pill is-count">${icon('bus')}${esc(capitalize(lead))}</span>` : '',
    distance ? `<span class="trk-pill">${esc(distance)}</span>` : '',
  ].join('')

  return `
    <section class="card trk-banner" data-key="tracking-${esc(tracking.id)}">
      <div class="trk-banner-top">
        ${lineChip(tracking.lineId, lineColor(tracking.lineId), 'lg')}
        <div class="trk-banner-copy">
          <h2 class="card-title">${esc(tracking.stopName)}</h2>
          <p class="trk-banner-dir">${esc(progress + describeArrival(tracking.stopId, tracking.lineId))}</p>
        </div>
        <div class="arrival-eta trk-banner-eta">${
          arrival ? renderEta(arrival) : '<span class="eta-unit">buscando…</span>'
        }</div>
      </div>
      ${pills ? `<div class="trk-banner-pills">${pills}</div>` : ''}
      <div class="trk-banner-bar">
        <button class="trk-banner-more" type="button" data-action="tab" data-tab="seguimiento">
          ${icon('route')} Ver el recorrido
        </button>
        ${renderSkipButton(tracking)}
        <button class="mini-btn is-danger" type="button" data-action="stop-tracking" data-tracking="${esc(
          tracking.id,
        )}" aria-label="Cerrar el seguimiento" title="Cerrar el seguimiento">${icon('close')}</button>
      </div>
    </section>
  `
}

/**
 * Cabecera de un aviso en la pestaña Seguir: parada, sentido, tiempo que falta
 * y los dos botones. Inicio lleva su propia tarjeta abreviada
 * (`renderTrackingBanner`); Seguir es donde se mira por dónde viene.
 */
function renderTrackingHead(
  tracking: TrackingJob,
  arrival: Arrival | null,
  progress: string,
  /**
   * El subtitulo puede ocupar dos lineas.
   *
   * En la tarjeta completa si, porque ahi sobra sitio y el subtitulo lleva tres
   * cosas —el contador de autobuses, el sentido y por donde viene— que juntas no
   * caben en una linea: se quedaba en "Autobus 1 de 3 · Haci…", que es
   * justamente perder el unico dato que dice hacia donde va. En el vistazo de
   * Inicio no, porque alli lo que manda es que cada aviso ocupe poco.
   */
  wrap = false,
): string {
  return `
    <div class="card-head">
      ${lineChip(tracking.lineId, lineColor(tracking.lineId), 'lg')}
      <div class="card-head-copy">
        <h2 class="card-title">${esc(tracking.stopName)}</h2>
        <p class="card-sub${wrap ? ' is-wrap' : ''}">${esc(
          progress + describeArrival(tracking.stopId, tracking.lineId),
        )}</p>
      </div>
      <div class="card-actions">
        <div class="arrival-eta">${
          arrival
            ? renderEta(arrival)
            : '<span class="eta-unit">buscando…</span>'
        }</div>
        ${renderSkipButton(tracking)}
        ${
          /*
           * Una X de cierre, no una campana tachada: la campana tachada se lee
           * como "silenciar", y este botón BORRA el seguimiento entero.
           */
          ''
        }
        <button class="mini-btn is-danger" type="button" data-action="stop-tracking" data-tracking="${esc(
          tracking.id,
        )}" aria-label="Cerrar el seguimiento">${icon('close')}</button>
      </div>
    </div>
  `
}

/**
 * Un aviso entero, tal y como se ve en la pestaña Seguir: la cabecera con la
 * línea, tu parada y los minutos, y el panel de seguimiento (las cinco paradas
 * anteriores a la tuya, la tuya y las tres siguientes, con lo que le falta al
 * autobús hasta cada una). Dos diseños, según `DESIGN.tracking`.
 */
function renderTrackingCard(tracking: TrackingJob): string {
  const arrival = trackingArrival(tracking)
  const live = trackingLive(tracking)

  if (!tracking.directionKey || !live) {
    return `
      <section class="card" data-key="tracking-${esc(tracking.id)}">
        ${renderTrackingHead(tracking, arrival, skipLabel(tracking), true)}
        <div class="card-body">${notice(
          'info',
          'Por esta parada pasa la línea en los dos sentidos y este aviso no fijó ninguno, así que no se puede saber por dónde viene. Vuelve a crearlo para elegir el sentido.',
        )}</div>
      </section>
    `
  }

  return DESIGN.tracking === 'a'
    ? renderTrackingA(tracking, arrival, live)
    : renderTrackingB(tracking, arrival, live)
}

/** Lo que se escribe a la derecha de cada parada: solo lo que dio la fuente. */
function trackingRowText(row: TrackingStopRow): string {
  if (row.state === 'passed') {
    return 'pasado'
  }
  const meters = row.meters !== null && row.meters > 0 ? formatDistance(row.meters) : ''
  if (row.state === 'here') {
    return meters ? `llegando · ${meters}` : 'llegando'
  }
  return meters
}

/**
 * La columna de la derecha de una fila. Cada dato va en su propio elemento con
 * `data-key` = su texto: si no cambia, el repintado reutiliza el mismo nodo y
 * no se vuelve a animar; si cambia (o llega por primera vez), es un nodo nuevo
 * y entra con la animación `trk-val-in`. Mientras no hay ningún dato, una
 * barra de carga.
 */
function trackingRowValues(row: TrackingStopRow): string {
  if (row.loading) {
    return '<span class="trk-skel" data-key="skel" aria-hidden="true"></span><span class="trk-skel is-short" data-key="skel-2" aria-hidden="true"></span>'
  }
  const text = trackingRowText(row)
  const eta = trackingRowEta(row)
  return `${text ? `<span class="trk-val" data-key="v-${esc(text)}">${esc(text)}</span>` : ''}${
    eta ? `<span class="trk-eta" data-key="e-${esc(eta)}">${esc(eta)}</span>` : ''
  }`
}

/** Minutos que la fuente da para el autobús en esa parada; nada si no hay dato o ya pasó. */
function trackingRowEta(row: TrackingStopRow): string {
  if (row.state === 'passed' || row.state === 'here' || row.minutes === null) {
    return ''
  }
  return row.minutes < 1 ? '< 1 min' : `${row.minutes} min`
}

/** Pie del panel: de cuándo es el barrido, o por qué no se sitúa al autobús. */
/**
 * Pie del panel: una fila de pastillas breves. «En directo» (o «Actualizando»
 * mientras responde cada parada), de cuándo es el dato y qué autobús se sigue.
 * Si no se puede situar al autobús, una nota con el motivo.
 */
function trackingFoot(tracking: TrackingJob, arrival: Arrival | null, live: TrackingLiveView): string {
  if (live.fixAt !== null && live.placement && live.placement.kind !== 'unknown') {
    const status = live.sweeping ? 'Actualizando' : 'En directo'
    return `
      <div class="trk-foot" role="status">
        <span class="trk-foot-pill is-live${live.sweeping ? ' is-sweeping' : ''}" data-key="foot-live">
          <span class="trk-live-dot" aria-hidden="true"></span>${esc(status)}
        </span>
        <span class="trk-foot-pill" data-key="foot-age">${icon('clock')}${esc(formatAge(live.fixAt))}</span>
        ${live.vehicleId ? `<span class="trk-foot-pill" data-key="foot-bus">${icon('bus')}Bus #${esc(live.vehicleId)}</span>` : ''}
      </div>
      <p class="trk-foot-src">Tiempos y distancias de la fuente oficial, parada a parada</p>
    `
  }
  const reason = live.placement?.reason ?? null
  const searching = !(!arrival || reason === 'no-bus' || reason === 'cut')
  const why = !arrival || reason === 'no-bus'
    ? 'Sin paso previsto de esta línea en tu parada.'
    : reason === 'cut'
      ? 'La fuente no ha respondido a todas las consultas; se vuelve a mirar en el próximo refresco.'
      : 'Consultando las paradas de la fuente…'
  const text = tracking.skip > 0 ? `${why} Sigues al ${tracking.skip + 1}º autobús.` : why
  return `
    <div class="trk-foot" role="status">
      <span class="trk-foot-note${searching ? ' is-searching' : ''}">${icon(searching ? 'refresh' : 'info')}<span>${esc(text)}</span></span>
    </div>
  `
}

/** Fila de arriba cuando el autobús viene de más atrás de las paradas que se miran. */
function trackingFarRow(live: TrackingLiveView): string {
  if (live.placement?.kind !== 'beyond') {
    return ''
  }
  return `
    <li class="trk-far">
      ${icon('bus')}
      <span>El autobús ${
        live.targetIndex < TRACKING_STOPS_BEFORE
          ? 'está <strong>sin salir de cabecera</strong>'
          : `viene de <strong>más lejos de ${TRACKING_STOPS_BEFORE} paradas</strong>`
      }${
        live.targetMeters !== null ? ` (${esc(formatDistance(live.targetMeters))} hasta tu parada)` : ''
      }</span>
    </li>
  `
}

/* ---- Opción A · Recorrido vertical ---- */

/**
 * El carril con las paradas de la ventana (hasta 6 antes, la tuya y 1 después).
 *
 * El autobús es UN solo elemento flotante (`.trk-bus-float`) que no se repinta
 * (`data-morph="skip"`): `placeTrackingBuses()` en main.ts lo mueve con un
 * `transform` hasta la parada a la que está llegando o al punto medio entre las
 * dos paradas entre las que va, y la transición CSS hace el desplazamiento
 * suave. Así no parpadea entre barridos ni salta de fila en fila.
 */
function renderTrackingA(tracking: TrackingJob, arrival: Arrival | null, live: TrackingLiveView): string {
  const towards = live.direction.destination
  const progress = skipLabel(tracking)
  const sub = `${progress}Hacia ${towards}${live.where ? ` · ${live.where}` : ''}`
  const slot = live.slot
  const lastRow = live.rows.length - 1
  const far = live.placement?.kind === 'beyond'

  const rows = live.rows.map((row, position) => {
    const stop = live.stops[row.index]
    // Mitades del carril: lo ya recorrido por el autobús va discontinuo.
    const topDone = slot !== null && slot >= position * 2
    const bottomDone = slot !== null && slot >= position * 2 + 1
    const showTop = position > 0 || far
    const showBottom = position < lastRow
    const isTarget = row.index === live.targetIndex
    const classes = [
      'trk-row',
      row.state === 'passed' ? 'is-passed' : '',
      row.state === 'here' ? 'is-bus' : '',
      isTarget ? 'is-target' : '',
      stop && state.stopSync[stop.stopId] === 'loading' ? 'is-fetching' : '',
    ].filter(Boolean).join(' ')
    const note = isTarget ? ' · tu parada' : ''

    return `
      <li class="${classes}" data-key="trk-${esc(row.index)}">
        <span class="trk-rail" aria-hidden="true">${
          showTop ? `<span class="trk-seg is-top${topDone ? ' is-done' : ''}"></span>` : ''
        }${
          showBottom ? `<span class="trk-seg is-bottom${bottomDone ? ' is-done' : ''}"></span>` : ''
        }<span class="trk-dot"></span></span>
        <span class="trk-name">${esc(stop?.stopName ?? stop?.stopId ?? '')}<span class="trk-note">${esc(note)}</span></span>
        <span class="trk-dist${row.loading ? ' is-loading' : ''}">${trackingRowValues(row)}</span>
      </li>
    `
  }).join('')

  const busLabel = live.where ? `El autobús: ${live.where}` : 'Autobús sin situar'

  return `
    <section class="card trk-a" data-key="tracking-${esc(tracking.id)}">
      <div class="trk-a-head">
        ${lineChip(tracking.lineId, lineColor(tracking.lineId), 'lg')}
        <div class="trk-a-copy">
          <h2 class="card-title">${esc(tracking.stopName)}</h2>
          <p class="card-sub is-wrap">${esc(sub)}</p>
        </div>
        <div class="trk-a-eta">${
          arrival
            ? `${renderEta(arrival)}<span class="trk-a-clock">${esc(arrival.estimatedClock)}</span>`
            : '<span class="eta-unit">sin paso</span>'
        }</div>
      </div>
      <ol class="trk-tl" aria-label="Paradas del recorrido" data-bus-slot="${slot === null ? '' : slot}">
        <li class="trk-bus-lane" data-key="trk-bus" data-morph="skip" aria-hidden="true"><span class="trk-bus trk-bus-float">${icon('bus')}</span></li>
        ${trackingFarRow(live)}
        ${rows}
      </ol>
      <p class="sr-only" aria-live="polite">${esc(busLabel)}</p>
      ${trackingFoot(tracking, arrival, live)}
      <div class="trk-actions">
        ${renderSkipButton(tracking)}
        <button class="btn btn-ghost btn-sm is-danger" type="button" data-action="stop-tracking" data-tracking="${esc(
          tracking.id,
        )}">${icon('close')} Dejar de seguir</button>
      </div>
    </section>
  `
}

/* ---- Opción B · Barra de progreso ---- */

function renderTrackingB(tracking: TrackingJob, arrival: Arrival | null, live: TrackingLiveView): string {
  const span = Math.max(1, (live.targetIndex - live.first) * 2)
  const slot = live.slot
  const percent = slot === null ? 0 : Math.round(Math.max(0, Math.min(1, slot / span)) * 100)
  const minutes = arrival ? liveMinutes(arrival) : null
  const arriving = arrival ? arrival.status === 'arriving' || (minutes ?? 1) <= 0 : false

  const facts = [
    live.targetMeters !== null ? `A ${formatDistance(live.targetMeters)}` : '',
    live.where,
  ].filter(Boolean).join(' · ')

  const dots = live.rows
    .filter((row) => row.index < live.targetIndex)
    .map((row) => `<span class="trk-b-pt" style="left:${(((row.index - live.first) * 2) / span) * 100}%"></span>`)
    .join('')

  const listRow = (row: TrackingStopRow): string => {
    const stop = live.stops[row.index]
    const offset = row.index - live.targetIndex
    const isTarget = offset === 0
    const text = isTarget
      ? [trackingRowText(row), minutes !== null ? (arriving ? 'llegando' : `${minutes} min`) : '']
        .filter(Boolean).join(' · ')
      : [trackingRowText(row), trackingRowEta(row)].filter(Boolean).join(' · ')
    return `
      <li class="trk-b-row${row.state === 'passed' ? ' is-passed' : ''}${row.state === 'here' ? ' is-bus' : ''}${isTarget ? ' is-target' : ''}">
        <span class="trk-b-n" aria-hidden="true">${isTarget ? '●' : offset > 0 ? `+${offset}` : `−${-offset}`}</span>
        <span class="trk-b-name">${esc(stop?.stopName ?? stop?.stopId ?? '')}</span>
        <span class="trk-b-dist">${esc(text)}</span>
      </li>
    `
  }

  const beforeRows = live.rows.filter((row) => row.index <= live.targetIndex)
  const afterRows = live.rows.filter((row) => row.index > live.targetIndex)

  return `
    <section class="trk-b" data-key="tracking-${esc(tracking.id)}">
      <div class="trk-b-hero">
        <div class="trk-b-top">
          ${lineChip(tracking.lineId, lineColor(tracking.lineId), 'lg')}
          <div class="trk-b-copy">
            <h2 class="trk-b-title">${esc(tracking.stopName)}</h2>
            <p class="trk-b-sub">${esc(`${skipLabel(tracking)}Hacia ${live.direction.destination}`)}</p>
            ${facts ? `<p class="trk-b-facts">${esc(facts)}</p>` : ''}
          </div>
          <div class="trk-b-ring" style="--p:${percent}%" role="img" aria-label="${esc(
            minutes === null ? 'Sin tiempo de llegada' : arriving ? 'Llegando' : `${minutes} minutos`,
          )}">
            <div class="trk-b-ring-in">${
              minutes === null
                ? '<span class="trk-b-ring-unit">—</span>'
                : arriving
                  ? '<b class="trk-b-ring-now">Ya</b>'
                  : `<b>${minutes}</b><span class="trk-b-ring-unit">min</span>`
            }</div>
          </div>
        </div>
        <div class="trk-b-bar" aria-hidden="true">
          <span class="trk-b-line"></span>
          <span class="trk-b-fill" style="width:${percent}%"></span>
          ${dots}
          ${slot !== null && slot >= 0 ? `<span class="trk-b-bus" style="left:${percent}%">${icon('bus')}</span>` : ''}
          <span class="trk-b-target"></span>
        </div>
      </div>
      <div class="card trk-b-list">
        <ol class="trk-b-ol" aria-label="Paradas del recorrido">
          ${trackingFarRow(live)}
          <li class="trk-b-group" role="presentation">Antes de tu parada</li>
          ${beforeRows.map(listRow).join('')}
          ${afterRows.length > 0 ? `<li class="trk-b-group" role="presentation">Después</li>${afterRows.map(listRow).join('')}` : ''}
        </ol>
        ${trackingFoot(tracking, arrival, live)}
        <div class="trk-actions">
          ${renderSkipButton(tracking)}
          <button class="btn btn-ghost btn-sm is-danger" type="button" data-action="stop-tracking" data-tracking="${esc(
            tracking.id,
          )}">${icon('close')} Dejar de seguir</button>
        </div>
      </div>
    </section>
  `
}

/**
 * Botón de saltar: el aviso deja el autobús que seguía y pasa al siguiente de
 * la línea, para cuando ya no se llega a ese o se ha decidido no cogerlo.
 *
 * Se desactiva cuando no hay otro autobús con hora al que pasar: pulsarlo
 * dejaría el aviso siguiendo a un autobús que no consta.
 */
function renderSkipButton(tracking: TrackingJob): string {
  const next = tracking.skip < MAX_TRACKING_SKIP
    ? trackingArrival({ ...tracking, skip: tracking.skip + 1 })
    : null
  const label = next
    ? `Saltar al siguiente autobús (${liveMinutes(next) <= 0 ? 'llegando' : `en ${liveMinutes(next)} min`})`
    : 'Saltar al siguiente autobús: todavía no hay otro con hora'

  return `
    <button
      class="mini-btn"
      type="button"
      data-action="skip-tracking"
      data-tracking="${esc(tracking.id)}"
      aria-label="${esc(label)}"
      title="${esc(label)}"
      ${next ? '' : 'disabled'}
    >${icon('skip')}</button>
  `
}

/* ================================================================== *
 * 2 · BUSCAR                                                          *
 * ================================================================== */

function renderBuscar(): string {
  const network = state.network
  if (!network) {
    return notice('error', 'La red de líneas no está disponible.')
  }

  return `
    ${renderTabHeader(
      'search',
      'Buscar parada',
      'Por su nombre o su línea, por cercanía a donde estás, o señalándola en el mapa. En los mapas verás también dónde están los autobuses de cada línea.',
    )}

    <div class="segmented is-tall" role="tablist">
      ${renderSegment('parada', 'Parada', 'search')}
      ${renderSegment('mapa', 'Mapa', 'map')}
      ${renderSegment('cerca', 'Cerca', 'pin')}
    </div>

    ${state.search.mode === 'parada' ? renderSearchByStop() : ''}
    ${state.search.mode === 'mapa' ? renderSearchByMap() : ''}
    ${state.search.mode === 'cerca' ? renderSearchNearby() : ''}

  `
}

function renderSegment(mode: string, label: string, iconName: string): string {
  return `
    <button
      class="segmented-item"
      type="button"
      role="tab"
      data-action="search-mode"
      data-mode="${mode}"
      aria-selected="${state.search.mode === mode}"
    >${icon(iconName)}<span>${esc(label)}</span></button>
  `
}

/**
 * El buscador de paradas: un solo panel, siempre desplegado, con el nombre de
 * la parada, la línea y el sentido. Los tres se combinan:
 *
 *  - Solo texto → paradas de toda la red que casan con lo escrito.
 *  - Solo línea (y sentido) → su recorrido, numerado en orden.
 *  - Los dos → ese recorrido, filtrado por el texto y CONSERVANDO el número de
 *    orden real, que es lo que dice si la parada va antes o después.
 */
function renderSearchByStop(): string {
  const network = state.network
  if (!network) {
    return ''
  }

  const query = state.search.query.trim()
  const line = network.lineById.get(state.search.lineId) ?? null
  const direction = line?.directions.find((item) => item.key === state.search.directionKey) ?? null

  const byLine = state.search.stopBy === 'linea'

  return `
    <section class="card search-panel" aria-label="Buscar una parada">
      <div class="search-by" role="tablist" aria-label="Cómo buscar">
        <button class="search-by-item" type="button" role="tab" data-action="search-stop-by" data-by="parada" aria-selected="${!byLine}">${icon('search')}<span>Por parada</span></button>
        <button class="search-by-item" type="button" role="tab" data-action="search-stop-by" data-by="linea" aria-selected="${byLine}">${icon('route')}<span>Por línea</span></button>
      </div>
      ${byLine ? renderSearchLinePickers(line) : renderSearchBox()}
    </section>

    ${
      byLine
        ? line
          ? renderSearchResults('', line, direction)
          : emptyState('route', 'Elige una línea', 'Verás todas sus paradas; con el sentido, en el orden en que pasa el autobús.')
        : renderSearchResults(query, null, null)
    }
  `
}

function renderSearchBox(): string {
  return `
      <label class="search-box">
        ${icon('search')}
        <span class="sr-only">Nombre o número de parada</span>
        <input
          class="search-box-input"
          id="stop-query"
          type="search"
          inputmode="search"
          placeholder="Nombre o número de parada"
          value="${esc(state.search.query)}"
          autocomplete="off"
        />
      </label>`
}

function renderSearchLinePickers(line: TransitLine | null): string {
  return `
      <div class="search-panel-pickers">
        ${renderLineSelect()}
        ${line ? renderDirectionSelect() : ''}
      </div>`
}
/** Lo que sale de combinar el texto escrito con la línea y el sentido elegidos. */
function renderSearchResults(
  query: string,
  line: TransitLine | null,
  direction: LineDirection | null,
): string {
  const network = state.network
  if (!network) {
    return ''
  }

  // Con sentido elegido manda el ORDEN del recorrido, y el número de parada se
  // conserva aunque el texto deje huecos: ese "12" es justamente lo que dice si
  // el autobús pasa por ahí antes o después.
  if (direction) {
    const matches = direction.stops
      .map((stop, index) => ({ stop, order: index + 1 }))
      .filter((entry) => stopMatches(entry.stop, query))

    return matches.length === 0
      ? emptyState(
          'search',
          'Sin resultados en este recorrido',
          'Ninguna parada de este sentido casa con lo que has escrito. Prueba con otro texto o quita el filtro de línea.',
        )
      : `<div class="result-list">${matches
          .map((entry) => renderStopResult(entry.stop, entry.order))
          .join('')}</div>`
  }

  // Línea elegida pero sin sentido: valen las paradas de cualquiera de sus
  // sentidos, y sin numerar, porque dos recorridos no comparten un mismo orden.
  if (line) {
    const seen = new Set<string>()
    const stops: NetworkStop[] = []

    for (const item of line.directions) {
      for (const stop of item.stops) {
        if (!seen.has(stop.stopId) && stopMatches(stop, query)) {
          seen.add(stop.stopId)
          stops.push(stop)
        }
      }
    }

    return stops.length === 0
      ? emptyState('search', 'Sin resultados en esta línea', 'Prueba con otro texto o quita el filtro de línea.')
      : `<div class="result-list">${stops.map((stop) => renderStopResult(stop)).join('')}</div>`
  }

  const results = network.findStops(query, 40)

  return results.length === 0
    ? emptyState('search', 'Sin resultados', 'Prueba con otro nombre o con el número de parada.')
    : `<div class="result-list">${results.map((stop) => renderStopResult(stop)).join('')}</div>`
}

/** Sin texto casan todas: entonces el filtro de línea manda por sí solo. */
function stopMatches(stop: NetworkStop, query: string): boolean {
  if (query.length === 0) {
    return true
  }

  const needle = query.toLowerCase()
  return stop.stopId.toLowerCase().includes(needle) || stop.stopName.toLowerCase().includes(needle)
}

/**
 * Paradas cercanas, ya dentro de Buscar y con su mapa.
 *
 * Vivía en la pestaña experimental Mapas, y de allí venía la queja: al tocar
 * una parada, su ficha se abría con los mandos del mapa montados encima
 * —ampliar, centrar, el zoom de Leaflet—, porque flotan sobre el mapa y no
 * sabían nada de la ficha. Eso está arreglado en el propio mapa (ver
 * `.map-shell` en la hoja de estilos: `isolation: isolate`), así que el mapa se
 * conserva aquí, que es donde más dice: una lista de metros no sitúa, y saber
 * si la parada está en tu acera o al otro lado de la avenida sí.
 *
 * Reutiliza el MISMO contenedor y la misma instancia de Leaflet que el modo
 * "Mapa" (`#stop-map`): son dos vistas de la misma pantalla, y dos instancias
 * obligarían a mantener dos encuadres de acuerdo entre sí.
 */
function renderSearchNearby(): string {
  const geo = state.geo

  // Comprobando si la ubicación del teléfono está encendida. Es un paso previo y
  // corto, distinto de localizar: decir aquí "buscando tu ubicación…" prometía
  // una búsqueda que puede no llegar a empezar.
  if (geo.checkingService && !geo.location) {
    return renderNearbyLoading('Comprobando la ubicación del teléfono…')
  }

  if (geo.locating && !geo.location) {
    return renderNearbyLoading('Buscando las paradas que tienes al lado…')
  }

  if (!geo.location) {
    return renderLocationPrompt()
  }

  const nearby = nearestStopsForView()

  if (nearby.length === 0) {
    return `
      <section class="card"><div class="card-body">
        ${emptyState(
          'pin',
          'Ninguna parada cerca',
          'No hay paradas de la red a menos de 900 m de donde estás.',
        )}
      </div></section>
    `
  }

  return `
    ${renderMapShell('Paradas más cercanas')}
    <p class="text-tiny">
      Tú eres el punto azul, con su margen de error. Toca una parada del mapa o de
      la lista para ver sus tiempos.
    </p>

    <div class="section-head">
      <h2>Paradas más cercanas</h2>
      <button class="btn btn-secondary btn-sm" type="button" data-action="locate">
        ${icon('crosshair')} ${geo.locating ? 'Localizando…' : 'Actualizar'}
      </button>
    </div>
    <p class="text-tiny">${esc(locationAgeLabel())}</p>

    <div class="result-list">

      ${nearby
        .map((entry, index) => renderStopResult(
          entry.stop,
          index + 1,
          `${formatMeters(entry.meters)} · ${formatWalk(entry.minutes)} andando · parada ${entry.stop.stopId}`,
        ))
        .join('')}
    </div>
  `
}

/**
 * Carga de «Cerca»: un radar que late sobre tu posición y, debajo, la forma de
 * la lista que está por llegar con un brillo que la recorre.
 */
function renderNearbyLoading(text: string): string {
  return `
    <section class="card nearby-loading" role="status" aria-live="polite">
      <div class="nearby-radar" aria-hidden="true">
        <span class="nearby-radar-wave"></span>
        <span class="nearby-radar-wave"></span>
        <span class="nearby-radar-wave"></span>
        <span class="nearby-radar-dot">${icon('pin')}</span>
      </div>
      <p class="nearby-loading-text">${esc(text)}</p>
      <div class="nearby-ghosts" aria-hidden="true">
        <span class="nearby-ghost"><i></i><b></b></span>
        <span class="nearby-ghost"><i></i><b></b></span>
        <span class="nearby-ghost"><i></i><b></b></span>
      </div>
    </section>
  `
}

/** Panel de «falta la ubicación»: dibujo, qué pasa y un botón que lleva al sitio. */
function renderLocationPanel(title: string, text: string, actions: string, foot = ''): string {
  return `
    <section class="card location-panel">
      <div class="location-panel-art" aria-hidden="true">${icon('pin')}</div>
      <h3 class="location-panel-title">${esc(title)}</h3>
      <p class="location-panel-text">${esc(text)}</p>
      <div class="location-panel-actions">${actions}</div>
      ${foot ? `<p class="location-panel-foot">${esc(foot)}</p>` : ''}
    </section>
  `
}

/**
 * Qué hacer cuando no hay ubicación.
 *
 * El interruptor de ubicación del teléfono y el permiso de SALBUS son dos cosas
 * distintas que desde aquí se ven igual —no llega la posición— y se arreglan en
 * pantallas distintas del sistema. Decir "activa la ubicación" sin llevar hasta
 * donde se activa deja el problema donde estaba.
 */
function renderLocationPrompt(): string {
  const geo = state.geo
  const blocked = geo.blocked

  // El interruptor de ubicación del teléfono se comprueba ANTES de buscar nada,
  // así que este caso ya no se descubre por un fallo de la búsqueda: se sabe de
  // antemano y se dice de antemano. La búsqueda arranca sola en cuanto se
  // enciende, al volver a la app; el botón de reintentar está por si el sistema
  // tarda en dar el interruptor por encendido.
  if (blocked === 'service') {
    return renderLocationPanel(
      'Activa la ubicación',
      'La ubicación del teléfono está apagada. Enciéndela para ver las paradas que tienes al lado.',
      `<button class="btn btn-primary btn-block" type="button" data-action="open-location-settings">
          ${icon('pin')} Activar la ubicación
        </button>
        <button class="btn btn-secondary btn-block" type="button" data-action="locate">
          ${icon('crosshair')} Ya está activada
        </button>`,
      'Al volver a SALBUS con la ubicación encendida, la búsqueda empieza sola.',
    )
  }

  if (blocked === 'permission') {
    return renderLocationPanel(
      'Permite la ubicación',
      geo.error ?? 'SALBUS no tiene permiso para usar tu ubicación. Concédelo en los ajustes de la app.',
      `<button class="btn btn-primary btn-block" type="button" data-action="open-location-settings">
          ${icon('settings')} Abrir los permisos de SALBUS
        </button>
        <button class="btn btn-secondary btn-block" type="button" data-action="locate">
          ${icon('crosshair')} Volver a intentarlo
        </button>`,
    )
  }

  return renderLocationPanel(
    'Paradas cerca de ti',
    geo.error ?? 'Usa tu ubicación para ver las paradas que tienes al lado. No sale del teléfono ni se guarda.',
    `<button class="btn btn-primary btn-block" type="button" data-action="locate">
        ${icon('crosshair')} Usar mi ubicación
      </button>`,
  )
}

/**
 * Desplegable de línea. Arranca SIEMPRE en "Seleccionar": preseleccionar la
 * primera línea del listado hacía creer que ya se había elegido algo, y en el
 * mapa disparaba la pantalla completa sin que nadie la hubiera pedido.
 */
function renderLineSelect(): string {
  const network = state.network
  if (!network) {
    return ''
  }

  return renderPicker({
    id: 'search-line',
    action: 'pick-search-line',
    label: 'Línea',
    title: 'Elige la línea',
    iconName: 'route',
    value: state.search.lineId,
    placeholder: 'Elige una línea',
    options: lineOptions(network.lines),
  })
}

function renderDirectionSelect(): string {
  const line = state.network?.lineById.get(state.search.lineId) ?? null

  return renderPicker({
    id: 'search-direction',
    action: 'pick-search-direction',
    label: 'Sentido',
    title: 'Elige el sentido',
    iconName: 'chevron',
    value: state.search.directionKey,
    placeholder: line ? 'Elige un sentido' : 'Primero elige una línea',
    options: directionOptions(line?.directions ?? []),
    disabled: !line,
  })
}

/**
 * Buscar › Mapa, paso a paso: primero solo la línea; elegida la línea aparece
 * el sentido; elegido el sentido, el mapa se abre a pantalla completa con su
 * recorrido y sus autobuses en directo. Tocar el rótulo de arriba del mapa lo
 * cierra y devuelve al primer paso.
 */
function renderSearchByMap(): string {
  const network = state.network
  if (!network) {
    return ''
  }

  const line = network.lineById.get(state.search.lineId) ?? null
  const direction = line ? network.directionByKey.get(state.search.directionKey) ?? null : null

  return `
    <section class="card search-panel map-steps" aria-label="Elegir recorrido">
      ${renderLineSelect()}
      ${line ? `<div class="map-step-in">${renderDirectionSelect()}</div>` : ''}
    </section>
    <p class="text-tiny map-steps-hint">${
      !line
        ? 'Elige una línea y su sentido: verás el recorrido en el mapa, con sus paradas y los autobuses que circulan ahora.'
        : !direction
          ? 'Ahora elige el sentido.'
          : 'Toca el rótulo de arriba del mapa para cerrarlo y elegir otra línea.'
    }</p>
    ${direction && line ? renderMapShell(directionLabel(direction), line) : ''}
  `
}

/**
 * El contenedor del mapa es SIEMPRE el mismo nodo, tanto encajado como a
 * pantalla completa: Leaflet vive dentro (`data-morph="skip"`) y moverlo de
 * sitio obligaria a reconstruir el mapa entero en cada cambio.
 *
 * Con `line` (Buscar › Mapa) el rótulo de la pantalla completa es un botón:
 * dice qué recorrido se ve y, al tocarlo, cierra el mapa.
 */
function renderMapShell(caption: string, line?: TransitLine): string {
  const expanded = state.search.mapExpanded

  const captionHtml = line
    ? `
        <button class="map-caption is-button" type="button" data-action="map-back"
          aria-label="${esc(`Línea ${line.lineId}, ${caption}. Cerrar el mapa y elegir otra línea`)}">
          ${lineChip(line.lineId, line.color, 'sm')}
          <span class="map-caption-text">${esc(caption)}</span>
          ${icon('chevronDown')}
        </button>`
    : `<div class="map-caption">${esc(caption)}</div>`

  return `
    <div class="map-shell${expanded ? ' is-expanded' : ''}${
      state.search.selectedStopId ? ' is-behind-dialog' : ''
    }">
      <div id="stop-map" data-morph="skip"></div>
      <button class="map-locate${state.geo.locating ? ' is-busy' : ''}" type="button"
        data-action="locate" aria-label="Centrar en mi ubicación">${icon('crosshair')}</button>
      ${
        expanded
          ? `
        ${captionHtml}
        <button class="map-close" type="button" data-action="${line ? 'map-back' : 'collapse-map'}" aria-label="Cerrar el mapa">
          ${icon('close')}
        </button>
        ${line ? `<button class="map-fit" type="button" data-action="map-fit-route" aria-label="Ver el recorrido completo" title="Ver el recorrido completo">${icon('fit')}</button>` : ''}
      `
          : `<button class="map-expand" type="button" data-action="expand-map">${icon(
              'map',
            )} Ampliar</button>`
      }
    </div>
  `
}

/** «CEMENTERIO - PUENTE LADRLLO» → «Cementerio - Puente Ladrllo», para la lista de líneas. */
function titleCase(text: string): string {
  return text
    .toLowerCase()
    .replace(/(^|[\s(\-/.])(\p{L})/gu, (_match, before: string, letter: string) => `${before}${letter.toUpperCase()}`)
    .replace(/\b(Por|De|Del|Y)\b/g, (word) => word.toLowerCase())
    .replace(/^./, (first) => first.toUpperCase())
}

/** Opciones de un desplegable de líneas: número en su color y el nombre legible. */
export function lineOptions(lines: TransitLine[]): PickerOption[] {
  return lines.map((line) => ({
    value: line.lineId,
    label: titleCase(line.title || line.name),
    chip: { lineId: line.lineId, color: line.color },
  }))
}

/** Opciones de un desplegable de sentidos: los completos primero, los parciales aparte. */
export function directionOptions(directions: LineDirection[]): PickerOption[] {
  const hasMain = directions.some((direction) => !direction.partial)
  const hasPartial = directions.some((direction) => direction.partial)
  return [...directions]
    .sort((left, right) => Number(left.partial) - Number(right.partial))
    .map((direction) => ({
      value: direction.key,
      label: directionLabel(direction).replace(' · recorrido parcial', ''),
      group: hasMain && hasPartial ? (direction.partial ? 'Recorridos parciales' : 'Recorrido completo') : undefined,
    }))
}

export function directionLabel(direction: LineDirection): string {
  if (direction.circular) {
    return `${direction.origin} · circular`
  }

  const suffix = direction.partial ? ' · recorrido parcial' : ''
  return `${direction.origin} → ${direction.destination}${suffix}`
}

/**
 * Una parada en los resultados del buscador, con el MISMO aspecto que las
 * paradas guardadas de Inicio (número, nombre, líneas) y una flecha donde allí
 * van los botones: aquí toda la tarjeta es un solo botón que abre su ficha.
 */
function renderStopResult(stop: NetworkStop, order?: number, meta?: string): string {
  const lines = state.network?.getLinesForStop(stop.stopId) ?? []
  const subtitle = meta ?? (order ? `Parada ${stop.stopId}` : '')

  return `
    <button
      class="card stop-card result-card"
      type="button"
      data-action="select-stop"
      data-stop="${esc(stop.stopId)}"
      aria-selected="${state.search.selectedStopId === stop.stopId}"
    >
      <span class="stop-cols is-result">
        <span class="stop-col stop-col-num"><span class="stop-code">${esc(order ? String(order) : stop.stopId)}</span></span>
        <span class="stop-col stop-col-name">
          <span class="stop-name">${esc(stop.stopName)}</span>
          ${subtitle ? `<span class="stop-name-official">${esc(subtitle)}</span>` : ''}
        </span>
        <span class="stop-col stop-col-lines stop-lines">${stopLineChips(lines)}</span>
        <span class="stop-col stop-col-go">${icon('chevron')}</span>
      </span>
    </button>
  `
}

/** Los distintivos de la columna de líneas, con el «+N» si no caben (ver STOP_LINES_SLOTS). */
function stopLineChips(lines: TransitLine[]): string {
  if (lines.length === 0) {
    return '<span class="stop-lines-empty">Sin líneas registradas</span>'
  }
  const fits = lines.length <= STOP_LINES_SLOTS
  const visible = fits ? lines : lines.slice(0, STOP_LINES_SLOTS - 1)
  const hidden = fits ? [] : lines.slice(STOP_LINES_SLOTS - 1)
  return `${visible.map((line) => lineChip(line.lineId, line.color, 'sm')).join('')}${
    hidden.length > 0
      ? `<span class="line-chip is-sm is-more" title="${esc(
          `${hidden.length} línea(s) más: ${hidden.map((line) => line.lineId).join(', ')}`,
        )}">+${hidden.length}</span>`
      : ''
  }`
}

/**
 * Ficha de la parada tocada en el buscador.
 *
 * Es una ventana y no un bloque al final de la pantalla: encajada abajo quedaba
 * por debajo del listado (y del mapa, que ocupa la pantalla entera), asi que
 * tocar una parada parecia no hacer nada hasta que se bajaba a buscarla.
 */
function renderStopDialog(): string {
  const stopId = state.search.selectedStopId
  if (!stopId || !state.ready) {
    return ''
  }

  const feed = feedOf(stopId)
  const saved = isFavourite(stopId)

  return `
    <button class="modal-backdrop" type="button" data-action="close-stop" aria-label="Cerrar"></button>
    <section class="modal stop-modal" role="dialog" aria-modal="true" aria-label="${esc(stopName(stopId))}">
      <div class="modal-head">
        <span class="stop-code">${esc(stopId)}</span>
        <div class="card-head-copy">
          <h2 class="card-title">${esc(stopName(stopId))}</h2>
          <p class="card-sub">${feedPill(feed)}</p>
        </div>
        <button class="mini-btn" type="button" data-action="close-stop" aria-label="Cerrar">${icon(
          'close',
        )}</button>
      </div>

      ${renderArrivals(stopId, feed)}

      <div class="btn-row">
        <button class="btn ${saved ? 'btn-secondary' : 'btn-primary'}" type="button" data-action="toggle-favourite" data-stop="${esc(
          stopId,
        )}">
          ${icon('star')} ${saved ? 'Quitar' : 'Guardar'}
        </button>
        <button class="btn btn-secondary" type="button" data-action="stop-actions" data-stop="${esc(stopId)}">
          ${icon('bell')} Avisos
        </button>
      </div>
    </section>
  `
}

/* ------------------------------------------------------------------ *
 * Tarjeta de parada guardada (dentro de Inicio)                        *
 * ------------------------------------------------------------------ */

/**
 * Una parada guardada, o la más cercana a ti (`nearest`), que es la misma
 * tarjeta con otro botón: guardarla en vez de renombrarla o quitarla.
 *
 * Plegada es una fila de cuatro columnas separadas por divisores: número de
 * parada, nombre (con el oficial debajo si la has renombrado), líneas y
 * opciones. Sin tiempos hasta desplegar. Las tres primeras columnas despliegan
 * la parada; solo la del nombre es el botón accesible (las otras dos quedan
 * fuera del tabulador y del lector de pantalla para no repetir destino).
 *
 * Las opciones están siempre a la vista: Avisos, Actualizar y, según esté
 * guardada o no, Cambiar nombre y Quitar, o Guardar parada.
 */
function renderStopCard(stopId: string, nearest?: NearbyStop, reorderable = false): string {
  const feed = feedOf(stopId)
  const saved = isFavourite(stopId)
  const expanded = state.expandedStopId === stopId
  const label = favouriteLabel(stopId, stopName(stopId))
  const lines = state.network?.getLinesForStop(stopId) ?? []
  const syncing = state.stopSync[stopId] !== undefined
  // Parada guardada con alguna línea afectada por un corte de tráfico: solo una
  // exclamación sobre el número de parada y sobre el distintivo de cada línea
  // afectada (en la columna de líneas y en sus llegadas). Sin texto ni fondo.
  const cut = saved ? cutLinesAt(lines) : new Set<string>()
  // El nombre oficial solo aporta algo si la parada se ha renombrado.
  const official = label === stopName(stopId) ? '' : stopName(stopId)
  const stop = esc(stopId)

  return `
    <section class="card stop-card${expanded ? ' is-expanded' : ''}${nearest ? ' is-nearest' : ''}" data-key="stop-${stop}"${reorderable ? ` data-reorder="${stop}"` : ''}>
      <div class="stop-cols">
        <button class="stop-col stop-col-num${reorderable ? ' is-grip' : ''}" type="button" data-action="expand-stop" data-stop="${stop}" tabindex="-1" aria-hidden="true"${reorderable ? ' title="Arrastra para reordenar"' : ''}><span class="stop-code${cut.size > 0 ? ' has-cut' : ''}"${cut.size > 0 ? ` title="${esc(cutNote(cut))}"` : ''}>${stop}</span></button>
        <button
          class="stop-open stop-col stop-col-name"
          type="button"
          data-action="expand-stop"
          data-stop="${stop}"
          aria-expanded="${expanded}"
        >
          <span class="stop-name">${esc(label)}</span>
          ${official ? `<span class="stop-name-official">${esc(official)}</span>` : ''}
          <span class="sr-only">, parada ${stop}</span>
          ${cut.size > 0 ? `<span class="sr-only">. ${esc(cutNote(cut))}</span>` : ''}
        </button>
        ${renderStopLines(stopId, lines, cut)}
        <div class="stop-col stop-col-opts${saved ? '' : ' is-three'}">
          <button class="mini-btn" type="button" data-action="stop-actions" data-stop="${stop}" aria-label="Avisos y seguimiento">${icon('bell')}</button>
          <button class="mini-btn${syncing ? ' is-spinning' : ''}" type="button" data-action="refresh-stop" data-stop="${stop}" aria-label="Actualizar esta parada">${icon('refresh')}</button>
          ${
            saved
              ? `<button class="mini-btn" type="button" data-action="rename-stop" data-stop="${stop}" aria-label="Cambiar nombre">${icon('pencil')}</button>
          <button class="mini-btn is-danger" type="button" data-action="remove-favourite" data-stop="${stop}" aria-label="Quitar parada">${icon('trash')}</button>`
              : `<button class="mini-btn is-save" type="button" data-action="toggle-favourite" data-stop="${stop}" aria-label="Guardar parada">${icon('star')}</button>`
          }
        </div>
      </div>
      ${nearest && !expanded ? renderNearestNext(stopId) : ''}

      ${
        /*
         * El cuerpo se dibuja SIEMPRE, plegado o no, y lo único que cambia al
         * desplegar es una clase.
         *
         * Es lo que quita los parpadeos. Antes el cuerpo se añadía y se quitaba
         * del HTML, así que al plegar desaparecía de golpe —no había nada que
         * animar— y al desplegar aparecía entero de una vez, empujando de un
         * salto todo lo que tenía debajo. Con los nodos ya puestos, la altura la
         * anima el CSS (`grid-template-rows: 0fr → 1fr`) en las dos direcciones
         * y ningún elemento nace ni muere a mitad de la transición.
         *
         * Plegado queda `inert`: fuera del tabulador, fuera del lector de
         * pantalla y sin recibir toques. Sin eso, media pantalla de botones
         * invisibles seguiría siendo alcanzable.
         */ ''
      }
      <div class="stop-body"${expanded ? '' : ' inert'}>
        <div class="stop-body-inner">
          <div class="card-divider"></div>
          <div class="card-body">
            <div class="stop-status">
              ${feedPill(feed)}
            </div>

            ${renderArrivals(stopId, feed)}
          </div>
        </div>
      </div>
    </section>
  `
}

/**
 * Huecos de distintivo de la columna de líneas.
 *
 * Son HUECOS, no distintivos: el "+N" ocupa uno igual que una línea. Con más de
 * seis líneas se enseñan cinco y el sexto hueco es el "+N" (N = total - 5); con
 * seis o menos se ven todas.
 *
 * El "+N" existe porque la red se regenera desde la web oficial
 * (`npm run data:network`) y una parada nueva con veinte líneas no puede romper
 * la maquetación, y porque un recorte silencioso —un `overflow: hidden`
 * comiéndose líneas— es peor que un número: quien lo lee da por hecho que ha
 * visto todas las líneas de su parada. Lo que resume va en su `title`.
 */
const STOP_LINES_SLOTS = 6

/**
 * La columna de líneas de una parada (el número de parada va en su columna).
 *
 * Es un botón, y no un bloque, porque tocar ahí y que no pase nada se lee como
 * un fallo: despliega la parada, igual que el nombre, y se queda fuera del
 * recorrido del tabulador (`tabindex="-1"`) para no pasar dos veces por el mismo
 * destino.
 */
/** Líneas de la parada que pasan por algún corte de tráfico en vigor o próximo. */
function cutLinesAt(lines: TransitLine[]): Set<string> {
  if (lines.length === 0) {
    return new Set()
  }
  const affected = new Set(homeTrafficSummary().lines.map((line) => line.lineId))
  return new Set(lines.map((line) => line.lineId).filter((lineId) => affected.has(lineId)))
}

/** Marca un distintivo de línea con la exclamación de corte de tráfico. */
function cutMark(chip: string, affected: boolean): string {
  return affected
    ? chip.replace('class="line-chip', 'title="Línea afectada por un corte de tráfico" class="line-chip has-cut')
    : chip
}

/** ¿La línea pasa por un corte de tráfico y la parada está guardada? */
function cutAtSavedStop(stopId: string, lineId: string): boolean {
  if (!isFavourite(stopId)) {
    return false
  }
  return homeTrafficSummary().lines.some((line) => line.lineId === lineId)
}

function cutNote(cut: Set<string>): string {
  const ids = Array.from(cut).join(', ')
  return cut.size === 1 ? `La línea ${ids} está afectada por un corte de tráfico` : `Las líneas ${ids} están afectadas por un corte de tráfico`
}

function renderStopLines(stopId: string, lines: TransitLine[], cut: Set<string> = new Set()): string {
  const open = `<button class="stop-col stop-col-lines stop-lines" type="button" data-action="expand-stop" data-stop="${esc(
    stopId,
  )}" tabindex="-1" aria-hidden="true">`

  if (lines.length === 0) {
    return `${open}<span class="stop-lines-empty">Sin líneas registradas</span></button>`
  }

  // Si sobra una sola línea, el "+1" ocuparía el hueco de esa línea y no se
  // ganaría nada: solo se resume cuando de verdad no caben, y entonces el
  // resumen se queda con el último hueco.
  const fits = lines.length <= STOP_LINES_SLOTS
  const visible = fits ? lines : lines.slice(0, STOP_LINES_SLOTS - 1)
  const hidden = fits ? [] : lines.slice(STOP_LINES_SLOTS - 1)

  return `${open}
      ${visible.map((line) => cutMark(lineChip(line.lineId, line.color, 'sm'), cut.has(line.lineId))).join('')}
      ${
        hidden.length > 0
          ? `<span class="line-chip is-sm is-more" title="${esc(
              `${hidden.length} línea(s) más: ${hidden.map((line) => line.lineId).join(', ')}`,
            )}">+${hidden.length}</span>`
          : ''
      }
    </button>
  `
}

/* ------------------------------------------------------------------ *
 * Lista de llegadas reutilizable                                       *
 * ------------------------------------------------------------------ */

/**
 * ¿Hay que enseñar que se está trabajando en esta parada?
 *
 * Sí en dos casos, y los dos significan lo mismo para quien mira: lo que hay en
 * pantalla no es lo definitivo.
 *
 *  - La parada está en la cola de consultas (esperando turno o ya pidiendo).
 *    Las consultas van de una en una contra una fuente que admite una cada dos
 *    segundos, así que "esperando turno" puede durar bastante y sin decirlo
 *    parece que la app se ha quedado colgada.
 *  - El dato en pantalla ya tiene más de un minuto. Un tiempo de hace minuto y
 *    medio ya no es el tiempo: toca refresco, y avisarlo antes de que llegue
 *    evita leer como bueno un número que está a punto de cambiar.
 */
function arrivalsBusy(stopId: string, feed: StopFeed | undefined): boolean {
  if (state.stopSync[stopId] !== undefined) {
    return true
  }

  return Boolean(feed) && Date.now() - (feed as StopFeed).fetchedAt >= ARRIVALS_STALE_MS
}

function renderArrivals(stopId: string, feed: StopFeed | undefined): string {
  const busy = arrivalsBusy(stopId, feed)

  // Sin dato y sin red: no hay consulta que esperar, asi que se ofrece ya el
  // horario precargado.
  if (!feed && !navigator.onLine) {
    return `
      <p class="text-tiny arrivals-none">Todavía no hay información en tiempo real de esta parada.</p>
      ${renderScheduleFallback(stopId)}
    `
  }

  if (!feed) {
    return `
      <div class="arrivals-loading" role="status" aria-live="polite">
        <span class="arrivals-loading-bar"></span>
        ${skeletonRow()}
        ${skeletonRow()}
        <p class="text-tiny">${esc(
          state.stopSync[stopId] === 'queued'
            ? 'Esperando turno en la cola de consultas…'
            : 'Consultando los tiempos de esta parada…',
        )}</p>
      </div>
    `
  }

  if (feed.status === 'error') {
    return `
      ${notice('error', feed.message ?? 'No se pudo consultar la fuente del operador.')}
      ${renderScheduleFallback(stopId)}
    `
  }

  // Saturada y sin ningun dato anterior que enseñar es lo mismo que un fallo:
  // no hay tiempos, y el horario es lo unico que se puede ofrecer.
  if (feed.status === 'throttled' && feed.arrivals.length === 0) {
    return `
      ${notice('warn', feed.message ?? 'La fuente del operador está limitando las consultas.')}
      ${renderScheduleFallback(stopId)}
    `
  }

  if (feed.arrivals.length === 0) {
    return emptyState(
      'clock',
      'Sin autobuses ahora',
      feed.message ?? 'La fuente del operador no devuelve llegadas para esta parada en este momento.',
    )
  }

  const staleClass = feed.status === 'throttled' ? ' stale' : ''

  // Solo las primeras ARRIVALS_PREVIEW, y la vista compacta VUELVE SOLA: hay un
  // único hueco de "desplegada" en todo el estado, así que desplegar una parada
  // no deja desplegadas las que se abran después.
  const expanded = state.arrivalsExpandedStopId === stopId
  const hidden = feed.arrivals.length - ARRIVALS_PREVIEW
  const visible = expanded ? feed.arrivals : feed.arrivals.slice(0, ARRIVALS_PREVIEW)

  return `
    <div class="arrivals${staleClass}${busy ? ' is-busy' : ''}">
      ${busy ? '<span class="arrivals-loading-bar" role="status" aria-label="Actualizando los tiempos"></span>' : ''}
      ${visible.map((arrival) => renderArrivalRow(arrival, stopId, false)).join('')}
    </div>
    ${
      hidden > 0
        ? `<button class="btn btn-secondary btn-block btn-sm" type="button" data-action="${
            expanded ? 'collapse-arrivals' : 'expand-arrivals'
          }" data-stop="${esc(stopId)}">
             ${icon(expanded ? 'up' : 'down')} ${
              expanded ? 'Ver menos' : `Ver más (${hidden})`
            }
           </button>`
        : ''
    }
    ${
      // Lo de arriba es el ultimo dato bueno, no el actual: tambien aqui se
      // ofrece el horario precargado hasta que vuelva el tiempo real.
      feed.status === 'throttled' ? renderScheduleFallback(stopId) : ''
    }
  `
}

/**
 * Lo que se ofrece cuando no hay tiempos reales: un boton para ver los pasos del
 * horario GTFS y, una vez pulsado, esos pasos marcados como estimados.
 *
 * No se cargan solos. Un horario puede parecer un tiempo real y no lo es —el
 * GTFS incluido es teorico y puede ir varios minutos desviado—, asi que tiene
 * que pedirlo quien mira y leer el aviso. Y tampoco se quedan: en cuanto la
 * fuente vuelve a contestar, `renderArrivals` enseña los datos reales y el
 * resto de la app olvida la peticion (`applyFeed`).
 *
 * Se calculan al dibujar, con el reloj de ese momento, para que la cuenta atras
 * avance sola sin guardar nada.
 */
function renderScheduleFallback(stopId: string): string {
  const schedule = state.schedule
  if (!schedule) {
    // El horario aun se esta leyendo: se avisa en vez de callar, porque en unos
    // segundos aparecera el boton y quien mira no sabria por que faltaba.
    return state.scheduleLoading
      ? `<div class="schedule-fallback"><p class="text-tiny schedule-loading-note" role="status">Cargando el horario para poder ofrecer tiempos estimados…</p></div>`
      : ''
  }

  if (!state.scheduleFallbackStops[stopId]) {
    return `
      <div class="schedule-fallback">
        <button class="btn btn-secondary btn-block btn-sm" type="button" data-action="show-schedule-estimate" data-stop="${esc(
          stopId,
        )}">
          ${icon('clock')} Ver tiempos estimados por horario
        </button>
      </div>
    `
  }

  const lineIds = (state.network?.getLinesForStop(stopId) ?? []).map((line) => line.lineId)
  const estimates = estimateArrivalsFromSchedule(schedule, stopId, lineIds).slice(0, ARRIVALS_PREVIEW * 2)
  const warning = notice(
    'warn',
    `Tiempos estimados por el horario programado (GTFS), no en tiempo real: pueden desviarse ±${SCHEDULE_ESTIMATE_ERROR_MINUTES} min. Se sustituirán solos cuando vuelva la información actualizada.`,
  )

  if (estimates.length === 0) {
    return `
      <div class="schedule-fallback">
        ${warning}
        ${emptyState('clock', 'Sin pasos programados', 'El horario no trae ningún paso por esta parada en la próxima hora y media.')}
      </div>
    `
  }

  return `
    <div class="schedule-fallback">
      ${warning}
      <div class="arrivals is-estimated">
        ${estimates.map((arrival) => renderEstimatedRow(arrival, stopId)).join('')}
      </div>
    </div>
  `
}

function renderEstimatedRow(arrival: Arrival, stopId: string): string {
  return `
    <article class="arrival is-estimated">
      ${lineChip(arrival.lineId, lineColor(arrival.lineId))}
      <div class="arrival-copy">
        <p class="arrival-dest">${esc(arrivalDirection(stopId, arrival.lineId))}</p>
        <p class="arrival-meta">${esc(`Según horario · ${arrival.estimatedClock}`)}</p>
      </div>
      <div class="arrival-eta"><span class="eta-value">≈${arrival.minutesUntil}</span><span class="eta-unit"> min</span></div>
    </article>
  `
}

function renderArrivalRow(arrival: Arrival, stopId: string, showStop: boolean): string {
  const meta = showStop
    ? `${stopName(stopId)} · ${arrival.estimatedClock}`
    : `Llega a las ${arrival.estimatedClock}`
  const extra = renderArrivalExtra(arrival)

  // Los chips van en su propia fila, bajo el texto Y bajo la cifra: en la
  // columna del texto solo cabia uno por renglon en un movil estrecho.
  return `
    <article class="arrival${arrivalTone(arrival)}${extra ? ' has-extra' : ''}">
      ${cutMark(lineChip(arrival.lineId, lineColor(arrival.lineId)), !showStop && cutAtSavedStop(stopId, arrival.lineId))}
      <div class="arrival-copy">
        <p class="arrival-dest">${esc(
          showStop ? describeArrival(stopId, arrival.lineId) : arrivalDirection(stopId, arrival.lineId),
        )}</p>
        <p class="arrival-meta">${esc(meta)}</p>
      </div>
      <div class="arrival-eta">${renderEta(arrival)}</div>
      ${extra}
    </article>
  `
}

/**
 * Chips de "Funciones avanzadas": retraso, distancia y velocidad del autobus. Sin el ajuste, o sin ningun dato extra
 * (llegadas del servicio nativo o del horario), no pinta nada.
 */
function renderArrivalExtra(arrival: Arrival): string {
  if (!state.settings.advancedFeatures) {
    return ''
  }

  // Sin la hora programada («Prog. hh:mm»): Iván la quitó de las paradas.
  const detail = describeArrivalDetail(arrival)?.filter((chip) => chip.kind !== 'aimed')
  if (!detail || detail.length === 0) {
    return ''
  }

  // Una pastilla por dato; si la fila no cabe, parte entre pastillas, nunca
  // dentro de una.
  return infoChips(
    detail.map((chip) => ({ ...chip, icon: ARRIVAL_CHIP_ICONS[chip.kind] })),
    'arrival-extra',
  )
}

const ARRIVAL_CHIP_ICONS: Record<ArrivalDetailKind, string> = {
  delay: 'clock',
  aimed: 'timetable',
  distance: 'pin',
  speed: 'gauge',
}

/* ================================================================== *
 * 4 · SEGUIMIENTO                                                     *
 * ================================================================== */

/**
 * Seguir un autobus.
 *
 * La pantalla se ha vaciado de explicaciones a proposito: antes abria con un
 * parrafo, seguia con un aviso de cuantas funciones estaban activas y cada
 * tarjeta cerraba con otro parrafo sobre el ritmo de consulta. Con cuatro
 * tarjetas en pantalla era mas texto que datos. Lo que habia que saber (los
 * limites, como funciona) esta en Ajustes; aqui solo estan las funciones.
 */
function renderSeguimiento(): string {
  // Mientras hay una franja de puntualidad abierta esta pestaña está apagada.
  // No es una restricción de adorno: medir a qué hora pasa de verdad un autobús
  // obliga a no perderse una sola consulta de ESA parada, y dibujar el recorrido
  // pide ocho paradas por ciclo contra una fuente que admite una cada dos
  // segundos. El aviso NO se pausa —es una notificación que alguien espera— pero
  // sí deja de rastrear el recorrido mientras dura la franja.
  const measuring = state.monitors.filter((monitor) => isWithinWindow(monitor))
  const header = renderTabHeader(
    'route',
    'Seguimiento del autobús',
    'Minutos que faltan, por dónde viene el autobús y un aviso cuando esté llegando a tu parada.',
    'Crea el widget «Accesos directos» en tu pantalla de inicio y sigue tus líneas favoritas con un toque.',
  )

  if (state.trackings.length === 0) {
    return `
      ${header}
      <section class="card"><div class="card-body">
        ${emptyState(
          'bell',
          'Sin avisos',
          'Toca la campana de una parada guardada (Avisos y seguimiento): verás los minutos que faltan y por dónde viene el autobús.',
          '<button class="btn btn-primary" type="button" data-action="tab" data-tab="inicio">Ir a mis paradas</button>',
        )}
      </div></section>
    `
  }

  return `
    ${header}
    ${
      measuring.length > 0
        ? notice(
            'warn',
            `Hay ${measuring.length === 1 ? 'un control' : `${measuring.length} controles`} de puntualidad midiendo hasta las ${formatMinutesClock(
              Math.max(...measuring.map((monitor) => monitor.endMinutes)),
            )}. El aviso sigue dando la hora, pero hasta entonces no rastrea por dónde viene: esas consultas van a la parada que se está midiendo.`,
          )
        : ''
    }

    <section class="job-group">${state.trackings.map((job) => renderTrackingCard(job)).join('')}</section>
  `
}

/* ================================================================== *
 * 5 · PUNTUALIDAD (monitorización)                                    *
 * ================================================================== */

function renderMonitor(): string {
  if (state.monitors.length === 0) {
    return `
      <div class="screen-intro">
        <h2>Puntualidad</h2>
        <p>Compara el horario del operador con la hora real a la que pasa tu autobús.</p>
      </div>
      ${renderMonitorCostNotice()}
      <section class="card"><div class="card-body">
        ${emptyState(
          'chart',
          'Sin controles de puntualidad',
          'Elige una parada guardada, una línea y una franja horaria; la app irá anotando a qué hora pasa realmente.',
          '<button class="btn btn-primary" type="button" data-action="tab" data-tab="inicio">Ir a mis paradas</button>',
        )}
      </div></section>
    `
  }

  return `
    <div class="screen-intro">
      <h2>Puntualidad</h2>
      <p>Media de paso real observada frente al horario programado.</p>
    </div>
    ${renderMonitorCostNotice()}
    ${state.scheduleLoading && !state.schedule ? notice('info', 'Cargando el horario del operador: las salidas programadas aparecerán en unos segundos.') : ''}
    ${state.schedule?.stale ? renderScheduleOrigin() : ''}
    ${state.monitors.map((monitor) => renderMonitorCard(monitor)).join('')}
  `
}

/**
 * Lo que MEDIR le cuesta al resto de la aplicación.
 *
 * No es una advertencia de cortesía: dentro de su franja, un control se queda
 * con el turno de la cola de consultas, que es una sola y admite una petición
 * cada dos segundos contra la fuente oficial. Mientras dura, los tiempos de las
 * demás paradas tardan más en refrescarse y el seguimiento de próximo bus deja
 * de rastrear por dónde viene el autobús —sigue dando la hora, eso no se toca—.
 *
 * Callarlo convertía una regla en un fallo aparente: quien tenía un control a
 * las ocho veía la app "lenta" a las ocho y no tenía forma de relacionar las dos
 * cosas. Dicho aquí, en la pantalla que lo provoca, es una decisión informada.
 */
function renderMonitorCostNotice(): string {
  const open = state.monitors.filter((monitor) => isWithinWindow(monitor))

  if (open.length > 0) {
    const until = Math.max(...open.map((monitor) => monitor.endMinutes))
    return notice(
      'warn',
      `Midiendo hasta las ${formatMinutesClock(until)}. Mientras dure, los tiempos del resto de líneas y paradas se actualizan más despacio y el seguimiento no rastrea por dónde viene el autobús: la cola de consultas es una sola y ahora la ocupa la parada que se está midiendo.`,
    )
  }

  return notice(
    'info',
    'Mientras un control está dentro de su franja, se queda con el turno de consultas: los tiempos del resto de líneas y paradas se actualizan más despacio y el seguimiento deja de rastrear por dónde viene el autobús, aunque siga avisando de los minutos que faltan.',
  )
}

/**
 * De donde sale el horario y para que fechas vale: «Horario oficial del 15 al
 * 30 de noviembre · actualizado hace 2 h». Si no cubre hoy, en ambar y con el
 * aviso de que las horas son orientativas.
 */
function renderScheduleOrigin(): string {
  const origin = state.scheduleOrigin
  const now = new Date()

  if (!origin) {
    // Horario sin fechas declaradas: no hay rango que enseñar.
    return state.schedule?.stale
      ? `<div class="schedule-origin is-warn" role="status">${icon('warn')}<div class="schedule-origin-copy"><strong>Horario sin fechas de validez</strong><span>Las horas programadas son orientativas.</span></div></div>`
      : ''
  }

  const warning = scheduleOriginWarning(origin, now)
  return `
    <div class="schedule-origin${warning ? ' is-warn' : ''}" role="status">
      ${icon(warning ? 'warn' : 'clock')}
      <div class="schedule-origin-copy">
        <strong>${esc(describeScheduleOrigin(origin, now))}</strong>
        ${warning ? `<span>${esc(warning)}</span>` : ''}
      </div>
    </div>
  `
}

function renderMonitorCard(monitor: MonitorJob): string {
  const dayType = state.monitorDayView[monitor.id] ?? currentDayType()
  const summary = summariseMonitor(monitor, dayType)
  const active = isWithinWindow(monitor)
  const seenAt = state.monitorSeenAt[monitor.id] ?? null
  const runtime = state.monitorRuntime[monitor.id]
  const directions = state.network?.getDirectionsThroughStop(monitor.stopId, monitor.lineId) ?? []
  const direction = monitor.directionKey
    ? state.network?.directionByKey.get(monitor.directionKey) ?? null
    : null

  const statusPill = active
    ? runtime?.armed
      ? '<span class="pill is-warn is-live">Autobús entrando</span>'
      : `<span class="pill is-ok is-live">Observando · ${esc(formatAge(seenAt))}</span>`
    : `<span class="pill">Empieza a las ${esc(formatMinutesClock(monitor.startMinutes))}</span>`

  return `
    <section class="card" data-key="monitor-${esc(monitor.id)}">
      <div class="card-head">
        ${lineChip(monitor.lineId, lineColor(monitor.lineId), 'lg')}
        <div class="card-head-copy">
          <h2 class="card-title">${esc(monitor.stopName)}</h2>
          <p class="card-sub is-wrap">${esc(formatMinutesClock(monitor.startMinutes))} – ${esc(
            formatMinutesClock(monitor.endMinutes),
          )} · ${esc(direction ? `hacia ${direction.destination}` : 'todos los sentidos')}</p>
        </div>
        <div class="card-actions">
          ${statusPill}
          <button class="mini-btn is-danger" type="button" data-action="remove-monitor" data-monitor="${esc(
            monitor.id,
          )}" aria-label="Quitar control">${icon('trash')}</button>
        </div>
      </div>
      <div class="card-body">
        <label class="field">
          <span>Tipo de día</span>
          <select class="select" data-action="monitor-day" data-monitor="${esc(monitor.id)}">
            <option value="weekday" ${dayType === 'weekday' ? 'selected' : ''}>Laborable (L–V)</option>
            <option value="saturday" ${dayType === 'saturday' ? 'selected' : ''}>Sábado</option>
            <option value="sunday" ${dayType === 'sunday' ? 'selected' : ''}>Domingo y festivos</option>
          </select>
        </label>

        ${
          !monitor.directionKey && directions.filter((item) => !item.partial).length > 1
            ? notice(
                'warn',
                'Por esta parada pasan varios sentidos de la línea y este control no fijó ninguno: el horario programado los mezcla. Crea otro control eligiendo el sentido para una medición fiable.',
              )
            : ''
        }

        ${
          summary.rows.length === 0
            ? emptyState(
                'clock',
                'Sin pasos programados',
                'El horario del operador no recoge salidas de esta línea por esta parada en la franja elegida. Los pasos que se detecten se guardarán igualmente más abajo.',
              )
            : `
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr><th>Programado</th><th>Real medio</th><th>Desvío</th></tr>
              </thead>
              <tbody>
                ${summary.rows.map((row) => renderMonitorRow(row)).join('')}
              </tbody>
            </table>
          </div>
        `
        }

        ${renderMonitorPasses(summary.unmatched)}

        ${renderMonitorTrace(monitor)}

        <p class="text-tiny">
          ${esc(monitorFootnote(monitor, summary.passes.length, summary.days, active))}
        </p>
      </div>
    </section>
  `
}

/** Explica en una línea qué se ha recogido y qué falta para que la tabla se llene. */
function monitorFootnote(monitor: MonitorJob, passes: number, days: number, active: boolean): string {
  if (passes === 0) {
    return active
      ? 'Todavía sin pasos registrados. La app está consultando esta parada cada 30 s; abre el registro para ver qué está encontrando.'
      : `Todavía sin pasos registrados. La medición ocurre entre las ${formatMinutesClock(
          monitor.startMinutes,
        )} y las ${formatMinutesClock(
          monitor.endMinutes,
        )}; fuera de esa franja no se consulta nada.`
  }

  return `${passes} paso${passes === 1 ? '' : 's'} registrado${passes === 1 ? '' : 's'} en ${days} día${
    days === 1 ? '' : 's'
  }. Cada día cuenta una sola vez por salida programada.`
}

function renderMonitorRow(row: MonitorRow): string {
  if (row.average === null || row.delta === null) {
    return `<tr data-key="slot-${esc(row.slot)}"><td class="is-num">${esc(
      row.slot,
    )}</td><td class="text-muted">sin datos</td><td>—</td></tr>`
  }

  const deltaClass = row.delta > 1 ? 'is-late' : row.delta < -1 ? 'is-early' : 'is-ontime'
  const deltaText = row.delta === 0 ? 'en hora' : `${row.delta > 0 ? '+' : ''}${row.delta} min`

  return `
    <tr data-key="slot-${esc(row.slot)}">
      <td class="is-num">${esc(row.slot)}</td>
      <td class="is-num">${esc(formatMinutesClock(row.average))}<span class="sample-count">${
        row.samples
      }</span></td>
      <td><span class="delta ${deltaClass}">${esc(deltaText)}</span></td>
    </tr>
  `
}

/**
 * Registro de un control: qué ha visto y qué ha decidido con ello.
 *
 * Es la respuesta a la única pregunta que se hace mirando una tabla vacía: por
 * qué no se está apuntando ninguna hora. La fuente oficial no publica "el
 * autobús ha pasado" —solo cuántos minutos faltan—, así que el paso se deduce, y
 * una deducción que no llega a producirse no deja rastro por sí sola. Los
 * motivos reales son varios y ninguno se ve desde fuera: la línea no figura en
 * el panel de esa parada, la fuente está limitando por IP, el móvil se durmió
 * entre consulta y consulta, o el paso sí se detectó pero el horario oficial no
 * tenía ninguna salida cerca a la que atribuirlo.
 *
 * Va cerrado de fábrica: quien mira la pantalla quiere ver la tabla, no el
 * registro. Se abre cuando la tabla no cuenta lo que se esperaba.
 */
function renderMonitorTrace(monitor: MonitorJob): string {
  const trace = state.monitorTrace[monitor.id] ?? []
  const open = state.monitorTraceOpen[monitor.id] === true

  if (trace.length === 0 && !open) {
    return ''
  }

  const warnings = trace.filter((entry) => entry.level !== 'info').length

  return `
    <div class="stack-sm">
      <button class="btn btn-secondary btn-block btn-sm" type="button"
        data-action="toggle-monitor-trace" data-monitor="${esc(monitor.id)}">
        ${icon(open ? 'up' : 'down')} Registro de la medición (${trace.length}${
          warnings > 0 ? ` · ${warnings} con aviso` : ''
        })
      </button>
      ${
        open
          ? `<div class="trace-list">${[...trace]
              .reverse()
              .map((entry) => renderMonitorTraceRow(entry))
              .join('')}</div>
             <button class="btn btn-secondary btn-block btn-sm" type="button"
               data-action="clear-monitor-trace" data-monitor="${esc(monitor.id)}">
               ${icon('trash')} Vaciar el registro
             </button>`
          : ''
      }
    </div>
  `
}

function renderMonitorTraceRow(entry: MonitorTrace): string {
  return `
    <div class="trace-item is-${entry.level}" data-key="trace-${entry.at}">
      <span class="trace-time">${esc(formatClock(new Date(entry.at)))}</span>
      <span class="trace-copy">
        <span class="trace-note">${esc(entry.note)}</span>
        <span class="trace-meta">${esc(
          entry.minutes === null ? 'sin dato de esa línea' : `${entry.minutes} min`,
        )}${entry.armed ? ' · autobús entrando' : ''}</span>
      </span>
    </div>
  `
}

/**
 * Pasos detectados que no encajan con ninguna salida programada de la franja.
 * Se enseñan en vez de descartarlos: son la prueba de que la app está midiendo y
 * la señal más clara de que el horario oficial se ha quedado atrás.
 */
function renderMonitorPasses(passes: Array<{ at: number, minutes: number }>): string {
  if (passes.length === 0) {
    return ''
  }

  return `
    <div class="stack-sm">
      <h4 class="section-title">Pasos sin horario programado</h4>
      <ul class="chip-list">
        ${passes
          .map(
            (pass) =>
              `<li class="chip" data-key="pass-${pass.at}">${esc(
                formatMinutesClock(pass.minutes),
              )}<span class="chip-note">${esc(
                new Date(pass.at).toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit' }),
              )}</span></li>`,
          )
          .join('')}
      </ul>
    </div>
  `
}

/* ================================================================== *
 * Tour de bienvenida                                                  *
 * ================================================================== */

interface TourStep {
  iconName: string
  title: string
  body: string
}

/**
 * Recorrido mínimo por las pestañas inferiores, sin animaciones: un icono, un
 * título y dos frases por paso. Las infografías animadas no van aquí; cada
 * pestaña tiene la suya en el botón de información del banner superior.
 *
 * Se abre solo una vez por persona (ver `markTourSeen`) y desde Ajustes > Ayuda
 * las veces que se quiera. Termina en los permisos porque sin ellos el aviso de
 * próximo bus no funciona con la pantalla apagada, y nada en la pantalla
 * principal lo delata.
 */
const TOUR: TourStep[] = [
  {
    iconName: 'home',
    title: 'Inicio',
    body: 'El reloj, tus paradas guardadas y tres accesos: tus paradas, los cortes de tráfico y si hoy es laborable, sábado o festivo. Toca una parada para ver sus llegadas; la campana empieza el seguimiento. Mantén pulsada una parada para cambiarla de sitio.',
  },
  {
    iconName: 'search',
    title: 'Buscar',
    body: 'Encuentra una parada por su nombre o eligiendo una línea, entre las que tienes cerca (con la ubicación activada) o en el mapa, con el recorrido de cada línea, sus autobuses ubicados en el mapa y un botón para centrarlo.',
  },
  {
    iconName: 'route',
    title: 'Seguir',
    body: 'El seguimiento del autobús: los minutos que faltan y por cuántas paradas viene. La notificación dice la línea, la dirección y la hora de la última actualización, y sigue aunque cierres la app. También puedes empezarlo desde el widget de accesos directos.',
  },
  {
    iconName: 'warn',
    title: 'Tráfico',
    body: 'Los cortes de tráfico del Ayuntamiento, en curso y de los próximos días, con las líneas de autobús a las que afectan.',
  },
  {
    iconName: 'timetable',
    title: 'Horarios',
    body: 'Los horarios oficiales de cada línea, por sentido y tipo de día, con su frecuencia, las tres salidas más próximas encendidas y la primera y la última señaladas.',
  },
  {
    iconName: 'settings',
    title: 'Ajustes y ayuda',
    body: 'Arriba, el botón de actualizar dice hace cuánto llegaron los datos. El engranaje abre Ajustes: permisos, avisos de seguimiento, apariencia, frecuencias, datos, actualizaciones y ayuda. El botón de información enseña, en cada pestaña, una animación de cómo se usa.',
  },
  {
    iconName: 'bell',
    title: 'Permisos que hay que conceder',
    body: 'Notificaciones, para que el seguimiento pueda mostrarse; y sin optimización de batería, para que siga actualizándose con la pantalla apagada. La ubicación es opcional: solo sirve para la parada más cercana.',
  },
]

/** Pasos del tour; `main.ts` lo necesita para saber cuándo se ha acabado. */
export const TOUR_STEPS = TOUR.length

function renderTour(): string {
  if (!state.tour.open || !state.ready) {
    return ''
  }

  const index = Math.min(state.tour.step, TOUR.length - 1)
  const step = TOUR[index]
  const last = index === TOUR.length - 1

  return `
    <div class="tour-backdrop"></div>
    <section class="tour" role="dialog" aria-modal="true" aria-label="Cómo se usa SALBUS">
      <header class="tour-head">
        <span class="tour-badge">${esc(APP_VERSION)}</span>
        <button class="mini-btn" type="button" data-action="tour-close" aria-label="Cerrar el tour">
          ${icon('close')}
        </button>
      </header>

      <div class="tour-body">
        <div class="tour-icon">${icon(step.iconName)}</div>
        <h3>${esc(step.title)}</h3>
        <p>${esc(step.body)}</p>
      </div>

      ${
        last
          ? `<div class="tour-perms">
              ${renderPermissionRow(
                'Notificaciones',
                'Permite mostrar el aviso con los minutos que faltan.',
                state.permissions.notifications,
                'request-notifications',
              )}
              ${renderPermissionRow(
                'Sin optimización de batería',
                'Evita que Android detenga las actualizaciones.',
                state.permissions.battery,
                'request-battery',
              )}
            </div>`
          : ''
      }

      <div class="tour-dots" aria-hidden="true">
        ${TOUR.map(
          (_, position) =>
            `<span class="tour-dot${position === index ? ' is-current' : ''}"></span>`,
        ).join('')}
      </div>

      <div class="btn-row">
        <button class="btn btn-secondary" type="button" data-action="tour-back" ${
          index === 0 ? 'disabled' : ''
        }>Atrás</button>
        <button class="btn btn-primary" type="button" data-action="tour-next">
          ${last ? 'Empezar' : 'Siguiente'}
        </button>
      </div>
    </section>
  `
}

/**
 * Ayuda de una sola pestaña: su infografía y dos frases, sin el resto del
 * recorrido. La abre el botón de información del banner superior de cada pestaña.
 */
function renderHelpDialog(): string {
  if (!state.help || !state.ready || state.tour.open) {
    return ''
  }

  const guide = igGuide(state.help)

  return `
    <button class="tour-backdrop" type="button" data-action="help-close" aria-label="Cerrar la ayuda"></button>
    <section class="tour" role="dialog" aria-modal="true" aria-labelledby="help-title">
      <header class="tour-head">
        <span class="tour-badge">Ayuda</span>
        <button class="mini-btn" type="button" data-action="help-close" aria-label="Cerrar la ayuda">
          ${icon('close')}
        </button>
      </header>
      <div class="tour-body">
        <div class="help-step" data-key="help-step-${guide.tab}">
          ${renderInfographic(guide.tab)}
          <h3 id="help-title">Cómo se usa ${esc(guide.label)}</h3>
          <p>${esc(guide.summary)}</p>
        </div>
      </div>
      <button class="btn btn-primary btn-block" type="button" data-action="help-close">Entendido</button>
    </section>
  `
}

/* ================================================================== *
 * 6 · MAPAS (experimental)                                            *
 * ================================================================== */

/**
 * Pestaña experimental: el planificador de rutas.
 *
 * Vive aparte del resto a propósito. No consulta la fuente oficial de llegadas
 * (esa fuente limita por IP y su cola es para el aviso de próximo bus), no
 * guarda nada en disco y no toca el estado de ninguna otra pantalla. Lo único
 * que comparte es la red de líneas ya cargada y la ubicación.
 *
 * Las paradas cercanas ya no están aquí: se buscan en Buscar, junto al resto de
 * formas de encontrar una parada.
 */
/**
 * La pestaña Info: dos apartados, uno debajo del selector.
 *
 * Lo que tienen en común no es la tecnología —uno calcula rutas y el otro lee un
 * GTFS— sino el momento en que se usan: son las dos preguntas que se hacen ANTES
 * de salir de casa, no las que se hacen en la marquesina. Por eso viven juntas y
 * lejos de Inicio, Buscar y Seguir, que son las tres pantallas de "estoy
 * esperando el autobús ahora mismo".
 */
function renderInfo(): string {
  const header = renderTabHeader(
    'timetable',
    'Horarios de las líneas',
    'Salidas programadas de cada línea, por sentido y por tipo de día.',
  )

  // Sin "Cómo llegar" no hay apartados que elegir: Info son los horarios.
  if (!ROUTE_PLANNER_ENABLED) {
    return `${header}${renderLineInfo()}${renderScheduleFoot()}`
  }

  const section = state.info.section

  return `
    ${header}
    <div class="segmented" role="tablist" aria-label="Apartados de información">
      ${renderInfoSegment('llegar', 'Cómo llegar', 'route')}
      ${renderInfoSegment('lineas', 'Información de líneas', 'clock')}
    </div>

    ${section === 'llegar' ? renderComoLlegar() : renderLineInfo()}
  `
}

/**
 * Encabezado de pestaña: icono, título y una línea que dice qué hay debajo.
 *
 * Lo llevan las pestañas de consulta (Tráfico e Info), que no tienen el reloj
 * de Inicio ni un buscador arriba: sin él, la pantalla empezaba directamente
 * por una lista y no quedaba claro de qué era.
 */
function renderTabHeader(iconName: string, title: string, subtitle: string, tip = ''): string {
  return `
    <header class="tab-header">
      <span class="tab-header-icon">${icon(iconName)}</span>
      <div class="tab-header-copy">
        <h2 class="tab-header-title">${esc(title)}</h2>
        <p class="tab-header-sub">${esc(tip ? `${subtitle} ${tip}` : subtitle)}</p>
      </div>
    </header>
  `
}

/**
 * La pestaña Tráfico: el informe de cortes de tráfico del Ayuntamiento, en
 * curso y de los próximos días, con las líneas a las que afecta cada uno.
 */
function renderTrafico(): string {
  return `
    ${renderTabHeader(
      'warn',
      'Cortes de tráfico',
      'Calles cortadas hoy y en los próximos días que afectan a alguna línea de autobús.',
    )}
    ${renderTrafficCutsSection(DESIGN.traffic)}
  `
}

function renderInfoSegment(section: InfoSection, label: string, iconName: string): string {
  return `
    <button
      class="segmented-item"
      type="button"
      role="tab"
      aria-selected="${state.info.section === section}"
      data-action="info-section"
      data-section="${section}"
    >${icon(iconName)}<span>${esc(label)}</span></button>
  `
}

/**
 * "Cómo llegar": el planificador de rutas, que sigue siendo experimental.
 *
 * Apagado en Ajustes NO se dibuja el mapa ni se pide la ubicación ni se calcula
 * nada: lo experimental no puede gastar recursos de quien no lo ha pedido. Lo
 * que sí queda es una explicación de qué hay aquí y cómo encenderlo, porque una
 * pestaña con un apartado que no dice nada se lee como una app rota.
 */
function renderComoLlegar(): string {
  if (!state.settings.experimentalMaps) {
    return `
      <section class="card"><div class="card-body">
        ${emptyState(
          'route',
          'Cómo llegar está apagado',
          'Calcula la ruta en autobús entre dos puntos. Está en pruebas, así que viene apagado: encendido consulta tu ubicación y dibuja un mapa.',
          '<button class="btn btn-primary" type="button" data-action="tab" data-tab="ajustes">Abrir Ajustes</button>',
        )}
      </div></section>
    `
  }

  return renderMapas()
}

function renderMapas(): string {
  const maps = state.maps

  return `
    <div class="lab-banner">
        ${icon('info')}
        <div>
          <strong>Función experimental</strong>
          <span>Los tiempos de ruta son estimaciones a partir del recorrido publicado, no horarios en firme.</span>
        </div>
      </div>

      <!-- El contenedor es SIEMPRE el mismo nodo, encajado o a pantalla
           completa: solo cambia cómo se coloca. Moverlo de sitio en el árbol
           obligaría a reconstruir Leaflet en cada apertura. -->
      <div class="map-shell maps-shell${maps.expanded ? ' is-expanded' : ''}">
        <!-- data-morph="skip": dentro manda Leaflet. Sin esto, el repintado
             incremental le borraba los hijos en cada latido del reloj y el mapa
             se quedaba en un rectangulo vacio. -->
        <div id="maps-map" data-morph="skip"></div>
        ${
          maps.expanded
            ? `<button class="map-close" type="button" data-action="maps-collapse" aria-label="Cerrar el mapa">
                 ${icon('close')}
               </button>`
            : `<button class="map-expand" type="button" data-action="maps-expand">
                 ${icon('map')} Ampliar
               </button>`
        }
      </div>

    ${renderRoutePanel()}
  `
}

/* ---------------------- Información de líneas -------------------------- */

/**
 * Un hueco a partir del cual dejamos de hablar de "frecuencia" y empezamos a
 * hablar de "descanso".
 *
 * Cuarenta y cinco minutos: la línea urbana más floja de Salamanca pasa cada 30,
 * así que por debajo de ese hueco lo que se está viendo es una frecuencia mala,
 * no una parada del servicio. Por encima, el autobús ha dejado de circular un
 * rato —la comida, o el vacío de media tarde— y eso SÍ cambia lo que hace quien
 * lo lee: significa que no merece la pena bajar a la parada.
 */
const BREAK_GAP_MINUTES = 45

/** Los tres tipos de día, en el orden en que se leen. */
const DAY_TYPES: Array<{ dayType: ServiceDayType, label: string }> = [
  { dayType: 'weekday', label: 'lunes a viernes' },
  { dayType: 'saturday', label: 'sábados' },
  { dayType: 'sunday', label: 'domingos y festivos' },
]

/**
 * Horarios oficiales de una línea, por sentido y por tipo de día.
 *
 * Es el horario de CABECERA —a qué hora sale cada expedición del principio del
 * recorrido—, que es lo que se publica en las marquesinas y lo que se busca
 * cuando la pregunta es "¿a qué hora es el último?". No se mezcla con los
 * tiempos en vivo: esos son de una parada concreta y de ahora mismo, y viven en
 * Inicio y en Buscar.
 */
function renderLineInfo(): string {
  const network = state.network
  if (!network) {
    return notice('error', 'La red de líneas no está disponible.')
  }

  // Sin horario Y sin que se este cargando es un fallo; mientras carga, la
  // pantalla se enseña igual (los selectores salen de la red, que ya esta) y
  // solo el hueco de las horas dice que esta en camino.
  if (!state.schedule && !state.scheduleLoading) {
    return notice(
      'warn',
      state.scheduleError
        ?? 'El horario del operador no se ha podido cargar, así que no hay horarios de línea que enseñar.',
    )
  }

  const line = state.info.lineId ? network.lineById.get(state.info.lineId) ?? null : null
  const direction = state.info.directionKey
    ? network.directionByKey.get(state.info.directionKey) ?? null
    : null

  return `
    <section class="card search-panel" aria-label="Elegir línea y sentido">
      <div class="search-panel-pickers">
        ${renderPicker({
          id: 'info-line',
          action: 'info-line',
          label: 'Línea',
          title: 'Elige la línea',
          iconName: 'route',
          value: state.info.lineId,
          placeholder: 'Elige una línea',
          options: lineOptions(network.lines),
        })}

        ${
          line
            ? renderPicker({
                id: 'info-direction',
                action: 'info-direction',
                label: 'Sentido',
                title: 'Elige el sentido',
                iconName: 'chevron',
                value: state.info.directionKey,
                placeholder: 'Elige un sentido',
                options: directionOptions(line.directions),
              })
            : ''
        }
      </div>
    </section>

    ${
      !state.schedule
        ? renderScheduleLoading()
        : line && direction
        ? renderDirectionSchedule(line, direction)
        : `<section class="card"><div class="card-body">${emptyState(
            'clock',
            'Elige una línea y un sentido',
            'Verás las horas de salida de cabecera para cada día, con el primero, el último y los descansos señalados.',
          )}</div></section>`
    }
  `
}

/**
 * El hueco del horario mientras se lee en segundo plano.
 *
 * Tarda unos segundos desde que la app esta lista. Un hueco en blanco, o peor un
 * "sin horario", se leeria como un fallo; esto dice que viene en camino y
 * reserva el sitio con la misma silueta que tendra la tabla.
 */
function renderScheduleLoading(): string {
  return `
    <section class="card schedule-loading" role="status" aria-live="polite">
      <div class="card-body">
        <p class="text-muted">Cargando el horario del operador…</p>
        ${skeletonRow()}
        ${skeletonRow()}
        ${skeletonRow()}
      </div>
    </section>
  `
}

/**
 * El horario de UN sentido, con los días de horario idéntico agrupados.
 *
 * Agruparlos no es un adorno: en la mayoría de líneas el horario de lunes a
 * viernes y el del sábado son el mismo, y pintar dos tablas gemelas una debajo
 * de otra obliga a compararlas hora a hora para descubrir que no hacía falta
 * compararlas. Cuando de verdad se diferencian, cada bloque se lee solo.
 */
function renderDirectionSchedule(line: TransitLine, direction: LineDirection): string {
  const schedule = state.schedule
  if (!schedule) {
    return ''
  }

  const byDayType = DAY_TYPES.map((entry) => ({
    ...entry,
    times: schedule.getDirectionDepartures(direction.key, entry.dayType),
  }))

  if (byDayType.every((entry) => entry.times.length === 0)) {
    return `
      <section class="card"><div class="card-body">
        ${emptyState(
          'clock',
          'Sin horario para este sentido',
          'El GTFS del operador no trae expediciones de este trayecto. Suele pasar con las variantes parciales, que solo circulan algunos días.',
        )}
      </div></section>
    `
  }

  // Días con exactamente el mismo horario van juntos. La firma es la lista de
  // horas: dos días con las mismas horas son, para quien lee, el mismo día.
  const groups = new Map<string, { labels: string[], dayTypes: ServiceDayType[], times: string[] }>()

  for (const entry of byDayType) {
    if (entry.times.length === 0) {
      continue
    }

    const signature = entry.times.join(',')
    const group = groups.get(signature)

    if (group) {
      group.labels.push(entry.label)
      group.dayTypes.push(entry.dayType)
    } else {
      groups.set(signature, { labels: [entry.label], dayTypes: [entry.dayType], times: entry.times })
    }
  }

  const today = currentDayType()
  // Hoy primero: es el bloque que se viene a mirar.
  const ordered = Array.from(groups.values()).sort(
    (left, right) => Number(right.dayTypes.includes(today)) - Number(left.dayTypes.includes(today)),
  )

  return `
    <section class="card sched-card">
      <div class="sched-card-head">
        ${lineChip(line.lineId, line.color, 'lg')}
        <div class="card-head-copy">
          <h2 class="card-title">${esc(direction.label)}</h2>
          <p class="card-sub is-wrap">Salidas desde ${esc(direction.origin)} · ${direction.stopCount} paradas</p>
        </div>
      </div>
      <div class="sched-card-body">
        ${ordered.map((group) => renderScheduleGroup(group, group.dayTypes.includes(today), `${direction.key}|${group.dayTypes.join(',')}`)).join('')}
        ${renderScheduleLegend()}
      </div>
    </section>
  `
}

/**
 * Un bloque de días con el mismo horario.
 *
 * Se resaltan tres cosas y solo tres, porque son las tres que cambian una
 * decisión: la primera salida, la última y los bordes de un descanso. El resto
 * de horas son la frecuencia, y la frecuencia se lee de un vistazo sin ayuda.
 */
function renderScheduleGroup(
  group: { labels: string[], times: string[] },
  isToday: boolean,
  key: string,
): string {
  const marks = markSchedule(group.times)
  const frequency = scheduleFrequency(group.times)
  const next = isToday ? nextDepartureIndexes(group.times, new Date(), 3) : new Set<number>()
  const open = openScheduleGroups.has(key)
  const days = joinDayLabels(group.labels)

  // Diseño B: el horario (qué días) de título y dos casillas, frecuencia y
  // salidas. Plegado por defecto; al tocarlo se despliegan las horas, con la
  // misma animación de altura que las paradas guardadas.
  return `
    <div class="schedule-group${isToday ? ' is-today' : ''}${open ? ' is-open' : ''}">
      <button class="schedule-toggle" type="button" data-action="toggle-schedule-group" data-key="${esc(key)}"
        aria-expanded="${open}" aria-label="${esc(`${days}: ${frequency ? `cada ${frequency} min` : 'sin frecuencia fija'}, ${group.times.length} salidas. ${open ? 'Plegar' : 'Ver las horas'}`)}">
        <span class="schedule-head">
          <strong>${esc(days)}</strong>
          ${isToday ? '<span class="pill is-ok">Hoy</span>' : ''}
          ${icon('chevronDown')}
        </span>
        <span class="schedule-stats">
          <span><small>Frecuencia</small><strong>${frequency ? `${esc(frequency)}<i>min</i>` : '—'}</strong></span>
          <span><small>Salidas</small><strong>${group.times.length}</strong></span>
        </span>
      </button>
      <div class="schedule-body"${open ? '' : ' inert'}>
      <div class="schedule-body-inner">
      <div class="schedule-times">
        ${group.times
          .map((clock, index) => {
            const mark = marks[index]
            const isNext = next.has(index)
            const title = [isNext ? 'Próxima salida' : '', mark.title].filter(Boolean).join('. ')
            return `<span class="schedule-time${mark.className}${isNext ? ' is-next' : ''}"${
              title ? ` title="${esc(title)}" aria-label="${esc(`${clock}. ${title}`)}"` : ''
            }>${esc(clock)}</span>`
          })
          .join('')}
      </div>
      </div>
      </div>
    </div>
  `
}

/** Paneles de horario desplegados (sentido|días). Plegados por defecto. */
const openScheduleGroups = new Set<string>()

export function toggleScheduleGroup(key: string): void {
  if (!openScheduleGroups.delete(key)) {
    openScheduleGroups.add(key)
  }
}

/**
 * Frecuencia de paso en servicio (sin contar los descansos), en minutos: «12»
 * o «10–15» cuando varía a lo largo del día.
 */
function scheduleFrequency(times: string[]): string {
  const gaps: number[] = []
  for (let index = 1; index < times.length; index += 1) {
    const gap = parseClockToMinutes(times[index]) - parseClockToMinutes(times[index - 1])
    if (gap > 0 && gap < BREAK_GAP_MINUTES) {
      gaps.push(gap)
    }
  }
  if (gaps.length === 0) {
    return ''
  }
  gaps.sort((left, right) => left - right)
  const at = (share: number) => gaps[Math.min(gaps.length - 1, Math.floor(share * gaps.length))]
  const low = Math.round(at(0.2))
  const high = Math.round(at(0.8))
  return low === high ? `${low}` : `${low}–${high}`
}

/** Las `count` salidas siguientes a la hora actual (posiciones en la lista). */
function nextDepartureIndexes(times: string[], now: Date, count: number): Set<number> {
  const nowMinutes = now.getHours() * 60 + now.getMinutes()
  const result = new Set<number>()
  for (let index = 0; index < times.length && result.size < count; index += 1) {
    if (parseClockToMinutes(times[index]) >= nowMinutes) {
      result.add(index)
    }
  }
  return result
}

/** Aviso del pie de Horarios: de dónde salen. */
let scheduleDisclaimerOpen = false

export function toggleScheduleDisclaimer(): void {
  scheduleDisclaimerOpen = !scheduleDisclaimerOpen
}

/**
 * Pie de Horarios, como el de Tráfico: de cuándo es el horario y, en el icono
 * de información, de dónde sale.
 */
function renderScheduleFoot(): string {
  const origin = state.scheduleOrigin
  const now = new Date()
  const warning = origin ? scheduleOriginWarning(origin, now) : state.schedule?.stale ? 'Horario sin fechas de validez: las horas son orientativas.' : null
  const text = origin ? describeScheduleOrigin(origin, now) : state.schedule ? 'Horario programado incluido en la app' : 'Cargando el horario…'
  const open = scheduleDisclaimerOpen

  return `
    <footer class="traffic-foot${warning ? ' is-warn' : ''}">
      <div class="traffic-foot-row" role="status">
        ${icon(warning ? 'warn' : 'clock')}
        <span class="traffic-foot-text">${esc(text)}</span>
        <button class="traffic-foot-info" type="button" data-action="toggle-schedule-disclaimer"
          aria-expanded="${open}" aria-label="${open ? 'Ocultar' : 'Ver'} de dónde salen los horarios">${icon('info')}</button>
      </div>
      <div class="traffic-foot-more${open ? ' is-open' : ''}"${open ? '' : ' inert'}>
        <div class="traffic-foot-more-inner">
          ${warning ? `<p>${esc(warning)}</p>` : ''}
          <p>Los horarios se obtienen del Punto de Acceso Nacional del Ministerio de Transportes y Movilidad Sostenible (GTFS del operador).</p>
          <p>Son las salidas de cabecera programadas, no tiempos en vivo: por una parada intermedia el autobús pasa más tarde.</p>
        </div>
      </div>
    </footer>
  `
}

/**
 * Qué es cada hora dentro de su jornada.
 *
 * Se calcula sobre la lista ya ordenada: la primera es el inicio, la última la
 * finalización, y un hueco de más de BREAK_GAP_MINUTES parte la jornada en dos,
 * de modo que la hora anterior al hueco es "última antes del descanso" y la
 * siguiente es "vuelta del descanso".
 *
 * Una misma hora puede ser dos cosas a la vez (la primera del día y también la
 * vuelta de un descanso en una línea que solo circula en dos franjas sueltas);
 * gana el papel más informativo, que es el del descanso.
 */
function markSchedule(times: string[]): Array<{ className: string, title: string }> {
  const marks = times.map(() => ({ className: '', title: '' }))
  if (times.length === 0) {
    return marks
  }

  marks[0] = { className: ' is-first', title: 'Primera salida del día' }
  const last = times.length - 1
  marks[last] = { className: ' is-last', title: 'Última salida del día' }

  for (let index = 1; index < times.length; index += 1) {
    const gap = parseClockToMinutes(times[index]) - parseClockToMinutes(times[index - 1])
    if (gap < BREAK_GAP_MINUTES) {
      continue
    }

    const length = formatGap(Math.round(gap))
    marks[index - 1] = {
      className: ' is-break-out',
      title: `Última salida antes de un descanso de ${length}`,
    }
    marks[index] = {
      className: ' is-break-in',
      title: `Primera salida tras el descanso de ${length}`,
    }
  }

  return marks
}

/**
 * La duración de un descanso, dicha como se dice.
 *
 * En minutos sueltos funciona para el hueco de la comida, pero los trayectos
 * parciales tienen dos salidas al día —una por la mañana y otra de noche— y ahí
 * salía "un descanso de 880 min", que nadie convierte mentalmente a catorce
 * horas y media. A partir de la hora se cuenta en horas.
 */
function formatGap(minutes: number): string {
  if (minutes < 60) {
    return `${minutes} min`
  }

  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

function renderScheduleLegend(): string {
  const items: Array<[string, string]> = [
    ['is-first', 'Primera'],
    ['is-last', 'Última'],
    ['is-break-out', 'Antes del descanso'],
    ['is-break-in', 'Tras el descanso'],
    ['is-next', 'Próximas'],
  ]

  return `
    <div class="schedule-legend">
      ${items
        .map(
          ([tone, label]) =>
            `<span class="schedule-legend-item"><span class="schedule-time ${tone}">00:00</span>${esc(
              label,
            )}</span>`,
        )
        .join('')}
    </div>
  `
}

/** "lunes a viernes" + "sábados" → "Lunes a viernes y sábados". */
function joinDayLabels(labels: string[]): string {
  if (labels.length === DAY_TYPES.length) {
    return 'Todos los días'
  }

  // Caso frecuente y con nombre propio: de lunes a sábado, festivos aparte.
  if (labels.length === 2 && labels[0] === 'lunes a viernes' && labels[1] === 'sábados') {
    return 'De lunes a sábado'
  }

  const joined =
    labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(', ')} y ${labels[labels.length - 1]}`

  return joined.charAt(0).toUpperCase() + joined.slice(1)
}

/* -------------------------------- Rutas ------------------------------- */

function renderRoutePanel(): string {
  const maps = state.maps

  if (maps.picking) {
    return renderRoutePicker(maps.picking)
  }

  return `
    <section class="card">
      <div class="card-body">
        <div class="route-form">
          ${renderRouteField('origin', 'Desde', maps.origin)}
          <button class="mini-btn route-swap" type="button" data-action="maps-swap"
            aria-label="Intercambiar origen y destino">${icon('swap')}</button>
          ${renderRouteField('destination', 'Hasta', maps.destination)}
        </div>

        <button
          class="btn btn-primary btn-block"
          type="button"
          data-action="maps-plan"
          ${!maps.origin || !maps.destination || maps.planning ? 'disabled' : ''}
        >${icon('route')} ${maps.planning ? 'Calculando…' : 'Calcular ruta'}</button>
      </div>
    </section>

    ${renderPlanResult()}
  `
}

function renderRouteField(field: 'origin' | 'destination', label: string, point: RoutePoint | null): string {
  return `
    <button class="route-field" type="button" data-action="maps-pick" data-field="${field}">
      <span class="route-field-dot${field === 'destination' ? ' is-end' : ''}"></span>
      <span class="route-field-copy">
        <span class="route-field-label">${esc(label)}</span>
        <span class="route-field-value${point ? '' : ' is-empty'}">${esc(
          point ? point.label : 'Elegir en la lista de paradas',
        )}</span>
      </span>
      ${icon('chevron')}
    </button>
  `
}

/**
 * Buscador de un extremo de la ruta.
 *
 * Se abre DENTRO de la pestaña y no en la hoja inferior compartida: así esta
 * función experimental no toca la maquinaria que usan el resto de pantallas.
 */
function renderRoutePicker(field: 'origin' | 'destination'): string {
  const results = state.network?.findStops(state.maps.query, 25) ?? []

  return `
    <section class="card">
      <div class="card-head">
        <div class="card-head-copy">
          <h2 class="card-title">${field === 'origin' ? 'Punto de salida' : 'Punto de llegada'}</h2>
          <p class="card-sub">Tu ubicación o una parada de la red</p>
        </div>
        <button class="mini-btn" type="button" data-action="maps-pick-cancel" aria-label="Cerrar">
          ${icon('close')}
        </button>
      </div>
      <div class="card-body">
        <button class="btn btn-secondary btn-block" type="button" data-action="maps-pick-here">
          ${icon('crosshair')} Mi ubicación
        </button>

        <input
          class="input"
          id="maps-query"
          type="search"
          placeholder="Buscar una parada por su nombre"
          value="${esc(state.maps.query)}"
          autocomplete="off"
        />

        <div class="result-list">
          ${
            results.length === 0
              ? emptyState('search', 'Sin resultados', 'Ninguna parada coincide con lo que has escrito.')
              : results
                  .map(
                    (stop) => `
                      <button class="result-item" type="button" data-action="maps-pick-stop" data-stop="${esc(
                        stop.stopId,
                      )}">
                        <span class="stop-code">${esc(stop.stopId)}</span>
                        <span class="result-copy">
                          <span class="result-name is-wrap">${esc(stop.stopName)}</span>
                        </span>
                        ${icon('chevron')}
                      </button>
                    `,
                  )
                  .join('')
          }
        </div>
      </div>
    </section>
  `
}

function renderPlanResult(): string {
  const plan = state.maps.plan

  if (!plan) {
    return ''
  }

  if (plan.status === 'unreachable') {
    return `<section class="card"><div class="card-body">${notice('warn', plan.reason)}</div></section>`
  }

  if (plan.status === 'walk') {
    return `
      <section class="card">
        <div class="card-head"><div class="card-head-copy">
          <h2 class="card-title">Se llega antes andando</h2>
          <p class="card-sub">${esc(formatWalk(plan.walking.totalMinutes))} · ${esc(
            formatMeters(walkingMeters(plan.walking)),
          )}</p>
        </div></div>
        <div class="card-body">
          <p class="text-tiny">Ningún autobús te deja antes que tus pies para esa distancia.</p>
        </div>
      </section>
    `
  }

  return `
    <div id="ruta-resultado" class="stack-sm">
      ${renderItinerary(plan.best, true)}
      ${plan.alternatives.map((itinerary) => renderItinerary(itinerary, false)).join('')}
    </div>
  `
}

function renderItinerary(itinerary: Itinerary, best: boolean): string {
  const lines = itinerary.legs.filter((leg): leg is BusLeg => leg.kind === 'bus')

  return `
    <section class="card itinerary${best ? ' is-best' : ''}">
      <div class="card-head">
        <div class="card-head-copy">
          <h2 class="card-title">${esc(formatWalk(itinerary.totalMinutes))}${
            best ? ' · la más rápida' : ''
          }</h2>
          <p class="card-sub is-wrap">${esc(
            `${itinerary.transfers === 0 ? 'Sin transbordos' : itinerary.transfers === 1 ? 'Un transbordo' : `${itinerary.transfers} transbordos`} · ${formatWalk(
              itinerary.walkMinutes,
            )} a pie · espera ${formatWalk(itinerary.waitMinutes)}`,
          )}</p>
        </div>
        <span class="itinerary-lines">
          ${lines.map((leg) => lineChip(leg.lineId, lineColor(leg.lineId), 'sm')).join('')}
        </span>
      </div>
      <div class="card-body">
        <ol class="itinerary-legs">
          ${itinerary.legs.map((leg, index) => renderLeg(leg, index)).join('')}
        </ol>
      </div>
    </section>
  `
}

function renderLeg(leg: RouteLeg, index: number): string {
  if (leg.kind === 'walk') {
    // Un transbordo de treinta metros no es "andar", es cruzar; decirlo así
    // evita que parezca una caminata y, sobre todo, deja claro que la parada
    // de subida NO es la misma en la que te has bajado.
    const verb = leg.meters < 80 ? 'Cruzar a' : 'Andar hasta'

    return `
      <li class="leg is-walk">
        <span class="leg-mark">${icon('walk')}</span>
        <div class="leg-copy">
          <strong>${esc(verb)} ${esc(leg.toName)}</strong>
          <span>${esc(formatMeters(leg.meters))} · ${esc(formatWalk(leg.minutes))}${
            // Sin callejero el paseo se mide en linea recta y se queda corto
            // siempre. Decirlo es la diferencia entre un dato y una promesa.
            leg.onStreets ? '' : ' · en línea recta'
          }</span>
        </div>
      </li>
    `
  }

  const color = lineColor(leg.lineId)

  return `
    <li class="leg is-bus">
      <span class="leg-mark" style="--leg:${esc(color)}">${lineChip(leg.lineId, color, 'sm')}</span>
      <div class="leg-copy">
        <strong>Hacia ${esc(leg.headsign)}</strong>
        <span>Sube en ${esc(leg.from.stopName)}</span>
        <span>Baja en ${esc(leg.to.stopName)}</span>
        <span class="leg-meta">${leg.stops.length - 1} paradas · ${esc(
          formatWalk(leg.minutes),
        )} · espera ~${esc(formatWalk(leg.waitMinutes))}</span>
      </div>
      <button class="mini-btn" type="button" data-action="maps-focus-leg" data-leg="${index}"
        aria-label="Ver este tramo en el mapa">${icon('eye')}</button>
    </li>
  `
}

/* ---------------------------- Ayudas de la pestaña -------------------- */

export function nearestStopsForView(): NearbyStop[] {
  const location = state.geo.location
  if (!location || !state.network) {
    return []
  }

  return nearestStops(location.point, state.network.stops, 8)
}

function locationAgeLabel(): string {
  const location = state.geo.location
  if (!location) {
    return ''
  }

  const accuracy = Number.isFinite(location.accuracy) ? Math.round(location.accuracy) : null
  return accuracy ? `Precisión aproximada de ${accuracy} m` : 'Ubicación aproximada'
}

function walkingMeters(itinerary: Itinerary): number {
  return itinerary.legs.reduce((total, leg) => (leg.kind === 'walk' ? total + leg.meters : total), 0)
}

export function formatMeters(meters: number): string {
  if (meters < 1000) {
    return `${Math.round(meters / 10) * 10} m`
  }
  return `${(meters / 1000).toFixed(1).replace('.', ',')} km`
}

/** Minutos redondeados hacia arriba: prometer menos de lo que se tarda molesta. */
export function formatWalk(minutes: number): string {
  const total = Math.max(1, Math.ceil(minutes))
  if (total < 60) {
    return `${total} min`
  }
  return `${Math.floor(total / 60)} h ${total % 60} min`
}

/* ================================================================== *
 * 7 · AJUSTES                                                         *
 * ================================================================== */

/**
 * Ajustes, en paneles desplegables por tema.
 *
 * La lista plegada hace de índice: cada panel dice en su cabecera cómo está
 * ahora lo suyo (permisos concedidos, tema, versión…), así que muchas visitas se
 * resuelven sin abrir nada. Abrir uno no cierra los demás.
 */
interface SettingsPanelDefinition {
  id: SettingsPanel
  iconName: string
  title: string
  summary: () => string
  body: () => string
}

function settingsPanels(): SettingsPanelDefinition[] {
  return [
    {
      id: 'permisos',
      iconName: 'shield',
      title: 'Permisos',
      summary: () => {
        const required = state.permissions.notifications === 'granted' && state.permissions.battery === 'granted'
        return required ? 'Obligatorios concedidos' : 'Faltan permisos obligatorios'
      },
      body: renderPermissionSettings,
    },
    {
      id: 'avisos',
      iconName: 'bell',
      title: 'Avisos de seguimiento',
      summary: () => {
        const target = trackingBusTarget()
        return `${target === 1 ? 'Solo el próximo bus' : `${target} autobuses por aviso`} · ${
          state.settings.vibrateOnApproach ? `vibra a ${state.settings.warnMinutes} min` : 'sin vibración'
        }`
      },
      body: renderTrackingSettings,
    },
    {
      id: 'apariencia',
      iconName: 'sun',
      title: 'Apariencia',
      summary: () => (state.settings.theme === 'system' ? 'Como el teléfono' : `Tema ${THEME_LABELS[state.settings.theme].toLowerCase()}`),
      body: renderAppearanceSettings,
    },
    {
      id: 'frecuencias',
      iconName: 'refresh',
      title: 'Frecuencias de actualización',
      summary: () => {
        const changed = REFRESH_DEFINITIONS.filter((definition) => !isRecommended(definition.id)).length
        return changed === 0
          ? 'Valores recomendados'
          : `${changed} ${changed === 1 ? 'cambiada' : 'cambiadas'} · no recomendado`
      },
      body: renderRefreshSettings,
    },
    {
      id: 'datos',
      iconName: 'download',
      title: 'Datos',
      summary: () => 'Cortes de tráfico, horarios y festivos',
      body: renderDataSettings,
    },
    {
      id: 'legal',
      iconName: 'info',
      title: 'Aviso legal y privacidad',
      summary: () => 'App no oficial · privacidad · licencias',
      body: () => `${renderLegalNotice()}${renderLegalSettings()}`,
    },
    {
      id: 'actualizaciones',
      iconName: 'phone',
      title: 'Actualizaciones de la app',
      summary: () =>
        state.update.release
          ? `Disponible v${state.update.release.versionName}`
          : `v${state.installed.versionName} · al día`,
      body: renderUpdateCard,
    },
    {
      id: 'ayuda',
      iconName: 'help',
      title: 'Ayuda',
      summary: () => 'Tour de la app y contacto',
      body: renderHelpSettings,
    },
  ]
}

/* ---- Ajustes › Permisos ---- */

function renderPermissionSettings(): string {
  const geo = state.geo
  const location = geo.blocked === 'permission'
    ? 'denied'
    : geo.homeEnabled || geo.location
      ? 'granted'
      : 'unknown'

  return `
    <div class="set-group">
      ${renderPermissionRow(
        'Notificaciones',
        'El aviso con los minutos que faltan para tu autobús.',
        state.permissions.notifications,
        'request-notifications',
        'Obligatorio',
      )}
      ${renderPermissionRow(
        'Sin optimización de batería',
        'Que Android no pare los avisos con la pantalla apagada.',
        state.permissions.battery,
        'request-battery',
        'Obligatorio',
      )}
      ${renderPermissionRow(
        'Ubicación',
        geo.blocked === 'service'
          ? 'La ubicación del teléfono está apagada.'
          : 'Para la parada más cercana y las paradas de Cerca.',
        location,
        geo.blocked === 'service' ? 'open-system-location' : 'open-app-settings',
        'Opcional',
      )}
    </div>
  `
}

/* ---- Ajustes › Avisos de seguimiento ---- */

function renderTrackingSettings(): string {
  return `
    <div class="set-pickers">
      ${renderPicker({
        id: 'bus-target',
        action: 'pick-bus-target',
        label: 'Autobuses por aviso',
        iconName: 'bus',
        value: String(trackingBusTarget()),
        placeholder: 'Elige',
        options: Array.from({ length: TRACKING_BUS_TARGET_MAX }, (_, index) => index + 1).map((value) => ({
          value: String(value),
          label: value === 1 ? 'Solo el próximo' : `${value} autobuses seguidos`,
        })),
      })}
      ${renderPicker({
        id: 'warn-minutes',
        action: 'pick-warn-minutes',
        label: 'Avisar al faltar',
        iconName: 'clock',
        value: String(state.settings.warnMinutes),
        placeholder: 'Elige',
        options: TRACKING_WARN_OPTIONS.map((value) => ({ value: String(value), label: `${value} minutos` })),
        disabled: !state.settings.vibrateOnApproach,
      })}
    </div>
    ${renderSettingRow(
      'vibrate',
      'Vibración',
      `Tres toques cortos cuando faltan ${state.settings.warnMinutes} minutos, una vez por autobús.`,
      state.settings.vibrateOnApproach,
      'toggle-vibration',
    )}
  `
}

/* ---- Ajustes › Datos ---- */

function renderDataSettings(): string {
  const traffic = trafficCutsInfo()
  const origin = state.scheduleOrigin
  const check = state.scheduleCheck
  const scheduleAt = origin?.kind === 'downloaded' ? origin.downloadedAt : origin?.lastModified ?? null

  return `
    <div class="data-list">
      ${renderDataRow(
        'warn',
        'Cortes de tráfico',
        'Ayuntamiento de Salamanca (datos abiertos)',
        traffic.fetchedAt,
        'force-traffic',
        traffic.loading,
      )}
      ${renderDataRow(
        'timetable',
        'Horarios programados (GTFS)',
        'Punto de Acceso Nacional, Ministerio de Transportes',
        scheduleAt,
        'check-schedule-feed',
        check.checking || state.scheduleLoading,
      )}
      ${renderDataRow(
        'calendar',
        'Festivos',
        HOLIDAY_SOURCES,
        holidaysUpdatedAt(),
        'refresh-holidays',
        holidaysRefreshing(),
      )}
    </div>
    ${check.message ? notice(check.message.tone, check.message.text) : ''}
  `
}

function renderDataRow(iconName: string, title: string, source: string, at: number | null, action: string, busy: boolean): string {
  const when = at ? formatDataDate(at) : 'sin datos'
  return `
    <div class="data-row">
      <span class="data-row-icon">${icon(iconName)}</span>
      <div class="data-row-copy">
        <strong>${esc(title)}</strong>
        <span>${esc(source)}</span>
        <span class="data-row-when">${icon('clock')}${esc(when)}</span>
      </div>
      <button class="mini-btn data-row-btn${busy ? ' is-spinning' : ''}" type="button" data-action="${action}"
        aria-label="${esc(`Actualizar ${title.toLowerCase()}`)}" ${busy ? 'disabled' : ''}>${icon('refresh')}</button>
    </div>
  `
}

/** «6 dic, 19:42»: fecha y hora cortas de la última actualización. */
function formatDataDate(at: number): string {
  const date = new Date(at)
  const day = date.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }).replace('.', '')
  return `${day}, ${formatClock(date)}`
}

/* ---- Ajustes › Frecuencias de actualización ---- */

function renderRefreshSettings(): string {
  const changed = REFRESH_DEFINITIONS.some((definition) => !isRecommended(definition.id))

  const rows = REFRESH_DEFINITIONS.map((definition) => {
    const current = refreshIntervalMs(definition.id)
    const options: PickerOption[] = definition.options.map((value) => ({
      value: String(value),
      label: formatInterval(value),
      hint: value === definition.recommended ? 'Recomendado' : undefined,
    }))
    return `
      <div class="refresh-row${isRecommended(definition.id) ? '' : ' is-changed'}">
        <div class="refresh-copy">
          <strong>${esc(definition.label)}${
            isRecommended(definition.id) ? '' : ' <span class="refresh-badge">Cambiado</span>'
          }</strong>
          <span>${esc(definition.description)}</span>
          <span class="refresh-rec">Recomendado: ${esc(formatInterval(definition.recommended))}</span>
        </div>
        ${renderPicker({
          id: `refresh-${definition.id}`,
          action: 'refresh-change',
          label: 'Cada',
          value: String(current),
          placeholder: formatInterval(current),
          options,
          iconName: 'refresh',
          attrs: `data-refresh="${esc(definition.id)}"`,
          title: definition.label,
        })}
      </div>
    `
  }).join('')

  return `
    ${notice(
      'warn',
      'Son los valores medidos para que la app vaya fluida sin saturar la web del operador. Cambiarlos no es recomendable y puede causar fallos: si se pide más deprisa, la web puede dejar a la app sin datos durante unos minutos.',
    )}
    <div class="refresh-list">${rows}</div>
    ${
      changed
        ? `<button class="btn btn-ghost btn-block" type="button" data-action="refresh-reset">${icon('refresh')} Volver a los valores recomendados</button>`
        : ''
    }
  `
}

/** Ventana de confirmación al elegir una frecuencia distinta de la recomendada. */
function renderRefreshDialog(): string {
  const pending = pendingRefreshChange()
  if (!pending) {
    return ''
  }
  const definition = refreshDefinition(pending.id)
  const faster = pending.value < definition.recommended

  return `
    <div class="modal-backdrop"></div>
    <section class="modal refresh-dialog" role="alertdialog" aria-modal="true" aria-labelledby="refresh-dialog-title" aria-describedby="refresh-dialog-text">
      <div class="refresh-dialog-icon">${icon('warn')}</div>
      <h2 id="refresh-dialog-title">No es recomendable</h2>
      <p id="refresh-dialog-text">
        Vas a cambiar <strong>${esc(definition.label)}</strong> de
        ${esc(formatInterval(refreshIntervalMs(pending.id)))} a <strong>${esc(formatInterval(pending.value))}</strong>
        (lo recomendado es ${esc(formatInterval(definition.recommended))}).
        ${
          faster
            ? 'Pedir datos más a menudo puede causar fallos: la web del operador limita las consultas y la app podría quedarse sin tiempos ni posiciones durante unos minutos, además de gastar más batería y datos.'
            : 'Con una frecuencia más lenta la información que ves puede estar desfasada y los avisos pueden llegar tarde.'
        }
      </p>
      <div class="refresh-dialog-actions">
        <button class="btn btn-ghost" type="button" data-action="refresh-cancel">Cancelar</button>
        <button class="btn btn-danger" type="button" data-action="refresh-confirm">Cambiar igualmente</button>
      </div>
    </section>
  `
}

const THEME_LABELS: Record<'system' | 'light' | 'dark', string> = {
  system: 'Sistema',
  light: 'Claro',
  dark: 'Oscuro',
}

function renderAjustes(): string {
  return `
    <div class="set-list">
      ${settingsPanels().map(renderSettingsPanel).join('')}
    </div>

    <p class="text-tiny" style="text-align:center">SALBUS ${esc(APP_VERSION)} · aplicación no oficial</p>
  `
}

/**
 * Un panel: cabecera que es un botón (`aria-expanded`) y región que se abre.
 *
 * La región no se quita del DOM al plegarse —así puede animarse la altura con
 * grid-template-rows de 0fr a 1fr— pero queda `inert`: plegada no recibe foco
 * ni la leen los lectores de pantalla.
 */
function renderSettingsPanel(panel: SettingsPanelDefinition): string {
  const open = state.settingsOpen.includes(panel.id)
  const headId = `set-${panel.id}-head`
  const bodyId = `set-${panel.id}-body`

  return `
    <section class="set-panel${open ? ' is-open' : ''}" data-key="set-${panel.id}">
      <h2 class="set-panel-h">
        <button
          class="set-panel-head"
          type="button"
          id="${headId}"
          aria-expanded="${open}"
          aria-controls="${bodyId}"
          data-action="settings-panel"
          data-panel="${panel.id}"
        >
          <span class="set-panel-icon">${icon(panel.iconName)}</span>
          <span class="set-panel-copy">
            <strong>${esc(panel.title)}</strong>
            <span>${esc(panel.summary())}</span>
          </span>
          <span class="set-panel-chev">${icon('chevronDown')}</span>
        </button>
      </h2>
      <div class="set-panel-body" id="${bodyId}" role="region" aria-labelledby="${headId}"${open ? '' : ' inert'}>
        <div class="set-panel-clip">
          <div class="set-panel-content">${panel.body()}</div>
        </div>
      </div>
    </section>
  `
}


function renderAppearanceSettings(): string {
  const current = state.settings.theme
  const options: Array<['system' | 'light' | 'dark', string]> = [
    ['system', 'phone'],
    ['light', 'sun'],
    ['dark', 'moon'],
  ]

  return `
    <div class="segmented set-theme" role="radiogroup" aria-label="Tema">
      ${options
        .map(
          ([value, iconName]) => `
            <button
              class="segmented-item"
              type="button"
              role="radio"
              aria-checked="${value === current}"
              aria-selected="${value === current}"
              data-action="set-theme"
              data-value="${value}"
            >${icon(iconName)}<span>${esc(THEME_LABELS[value])}</span></button>
          `,
        )
        .join('')}
    </div>
    <p class="text-tiny">
      «Sistema» sigue al modo claro u oscuro del teléfono y cambia con él. La barra azul
      de arriba es la misma en los dos temas.
    </p>
  `
}


/**
 * Ayuda: el tour. Las animaciones de cada pestaña están en el botón de
 * información del banner superior, no aquí.
 */
function renderHelpSettings(): string {
  const subject = encodeURIComponent(`SALBUS ${APP_VERSION} · error o mejora`)
  const body = encodeURIComponent('Describe el error o la mejora:\n\n\nPasos para reproducirlo (si es un error):\n\n\nTeléfono y versión de Android:\n')
  return `
    <button class="btn btn-primary btn-block" type="button" data-action="tour-open">
      ${icon('play')} Ver el tour de la aplicación
    </button>
    <a class="btn btn-secondary btn-block" href="mailto:${SUPPORT_EMAIL}?subject=${subject}&amp;body=${body}">
      ${icon('mail')} Escribir para contar un error o una mejora
    </a>
    <p class="text-muted">En cada pestaña, el botón <span class="inline-icon">${icon('info')}</span> de arriba enseña una animación de cómo se usa. Para errores y mejoras: <strong>${SUPPORT_EMAIL}</strong>.</p>
  `
}




/**
 * Comprobacion MANUAL. La automatica del arranque se calla los errores para no
 * molestar, y el precio de ese diseno es que un fallo real (repositorio
 * privado, sin cobertura, GitHub limitando) se ve exactamente igual que «no hay
 * novedades». Esta es la unica forma de distinguir «no hay nada» de «está roto».
 */
function renderUpdateCard(): string {
  const update = state.update
  const message = update.manualMessage
  const available = update.release

  return `
    <div class="upd-card${available ? ' is-available' : ''}">
      <span class="upd-icon">${icon(available ? 'download' : 'check')}</span>
      <div class="upd-copy">
        <strong>${available ? `Nueva versión v${esc(available.versionName)}` : 'Tienes la última versión'}</strong>
        <span>Instalada v${esc(state.installed.versionName)} · compilación ${state.installed.versionCode}</span>
      </div>
      <button class="btn btn-secondary btn-sm" type="button" data-action="check-update" ${update.manualChecking ? 'disabled' : ''}>
        ${update.manualChecking ? 'Buscando…' : 'Buscar'}
      </button>
    </div>
    ${message ? notice(message.tone, message.text) : ''}
    ${
      update.canInstall
        ? ''
        : `<div class="perm-row">
             <div class="perm-copy">
               <strong>Permiso de instalación</strong>
               <span>Necesario para instalar las versiones nuevas desde la app.</span>
             </div>
             <button class="btn btn-secondary btn-sm" type="button" data-action="open-install-settings">Permitir</button>
           </div>`
    }
    <p class="text-tiny">La app avisa sola de cada versión nueva; el último paso de la instalación lo confirmas tú en Android.</p>
  `
}


function renderSettingRow(
  iconName: string,
  title: string,
  description: string,
  enabled: boolean,
  action: string,
): string {
  return `
    <div class="perm-row">
      <div class="perm-copy">
        <strong>${esc(title)}</strong>
        <span>${esc(description)}</span>
      </div>
      <button
        class="switch${enabled ? ' is-on' : ''}"
        type="button"
        role="switch"
        aria-checked="${enabled}"
        data-action="${action}"
        aria-label="${esc(title)}"
      ><span class="switch-knob">${icon(iconName, 'switch-icon')}</span></button>
    </div>
  `
}

function renderPermissionRow(title: string, description: string, granted: string, action: string, badge = ''): string {
  const pill =
    granted === 'granted'
      ? '<span class="pill is-ok">Concedido</span>'
      : granted === 'denied'
        ? '<span class="pill is-error">Denegado</span>'
        : '<span class="pill is-warn">Pendiente</span>'

  return `
    <div class="perm-row">
      <div class="perm-copy">
        <strong>${esc(title)}${badge ? ` <span class="perm-badge${badge === 'Opcional' ? ' is-optional' : ''}">${esc(badge)}</span>` : ''}</strong>
        <span>${esc(description)}</span>
      </div>
      ${
        granted === 'granted'
          ? pill
          : `<button class="btn btn-secondary btn-sm" type="button" data-action="${action}">Permitir</button>`
      }
    </div>
  `
}

/* ================================================================== *
 * Hojas inferiores                                                    *
 * ================================================================== */

function renderSheet(): string {
  const sheet = state.sheet
  if (!sheet) {
    return ''
  }

  if (sheet.kind === 'legal') {
    return `
      <button class="sheet-backdrop" type="button" data-action="close-sheet" aria-label="Cerrar"></button>
      <section class="sheet sheet-legal" role="dialog" aria-modal="true" aria-labelledby="legal-title">
        <div class="sheet-grip"></div>
        ${renderLegalSheet(sheet.view)}
      </section>
    `
  }

  const body =
    sheet.kind === 'stop-actions'
      ? renderStopActionsSheet(sheet.stopId)
      : sheet.kind === 'pick-line'
        ? renderPickLineSheet(sheet.stopId, sheet.purpose)
        : renderRenameSheet(sheet.stopId)

  return `
    <button class="sheet-backdrop" type="button" data-action="close-sheet" aria-label="Cerrar"></button>
    <section class="sheet" role="dialog" aria-modal="true">
      <div class="sheet-grip"></div>
      ${body}
    </section>
  `
}

function renderStopActionsSheet(stopId: string): string {
  return `
    <div class="sheet-head">
      <h3>${esc(stopName(stopId))}</h3>
      <p>Parada ${esc(stopId)}</p>
    </div>
    <div class="sheet-options">
      <button class="sheet-option" type="button" data-action="pick-line" data-stop="${esc(
        stopId,
      )}" data-purpose="tracking">
        ${icon('bell')}
        <span class="sheet-option-copy">
          <strong>Avisarme del próximo bus</strong>
          <span>Notificación fija con los minutos que faltan y por dónde viene.${
            state.trackings.length > 0 ? ' Sustituye al aviso que tienes en marcha.' : ''
          }</span>
        </span>
      </button>
      ${PUNCTUALITY_ENABLED ? `<button class="sheet-option" type="button" data-action="pick-line" data-stop="${esc(
        stopId,
      )}" data-purpose="monitor">
        ${icon('chart')}
        <span class="sheet-option-copy">
          <strong>Medir puntualidad</strong>
          <span>Anota a qué hora pasa realmente en una franja horaria.</span>
        </span>
      </button>` : ''}
    </div>
  `
}

/** Lo que le falta ahora al autobús número `skip` (desde 0) de la línea en la parada. */
function draftBusEta(stopId: string, lineId: string, skip: number): string {
  const feed = feedOf(stopId)
  if (!feed) {
    return 'consultando…'
  }

  const arrival = (feed.arrivals ?? [])
    .filter((item) => item.lineId === lineId)
    .sort((left, right) => liveMinutes(left) - liveMinutes(right))[skip]

  if (!arrival) {
    return 'sin hora todavía'
  }

  const minutes = liveMinutes(arrival)
  return arrival.status === 'arriving' || minutes <= 0 ? 'llegando' : `${minutes} min`
}

function renderPickLineSheet(stopId: string, purpose: 'tracking' | 'monitor'): string {
  const network = state.network
  const lines = network?.getLinesForStop(stopId) ?? []
  const selectedLineId = state.draft.lineId || lines[0]?.lineId || ''
  const directions = selectedLineId ? network?.getDirectionsThroughStop(stopId, selectedLineId) ?? [] : []

  const title = purpose === 'tracking' ? 'Avisarme del próximo bus' : 'Medir puntualidad'

  if (lines.length === 0) {
    return `
      <div class="sheet-head"><h3>${esc(title)}</h3></div>
      ${notice('warn', 'La red de líneas no registra líneas para esta parada.')}
    `
  }

  return `
    <div class="sheet-head">
      <h3>${esc(title)}</h3>
      <p>${esc(stopName(stopId))}</p>
    </div>

    ${renderPicker({
      id: 'draft-line',
      action: 'draft-line',
      label: 'Línea',
      title: 'Elige la línea',
      iconName: 'route',
      value: selectedLineId,
      placeholder: 'Elige una línea',
      options: lineOptions(lines),
      attrs: `data-stop="${esc(stopId)}"`,
    })}

    ${
      // El sentido se pregunta cuando de verdad hay algo que elegir. En un
      // aviso no sirve para filtrar —la fuente no distingue sentidos, así que
      // sonará con cualquier autobús de la línea— sino para saber por dónde
      // viene y poder contar las paradas que faltan. Por el 93 % de las paradas
      // pasa un solo sentido de cada línea: ahí preguntar sería una pregunta
      // sin respuestas.
      purpose === 'tracking' && trackingDirectionOptions(stopId, selectedLineId).length < 2
        ? ''
        : `
      ${renderPicker({
        id: 'draft-direction',
        action: 'draft-direction',
        label: 'Sentido',
        title: 'Elige el sentido',
        iconName: 'chevron',
        value: state.draft.directionKey,
        placeholder: purpose === 'monitor' ? 'Todos los sentidos' : 'Elige un sentido',
        options: directionOptions(purpose === 'tracking' ? trackingDirectionOptions(stopId, selectedLineId) : directions),
      })}
      ${
        purpose === 'monitor'
          ? '<span class="text-tiny">El horario programado se filtra por el sentido elegido; sin él las salidas de ida y vuelta se mezclan.</span>'
          : purpose === 'tracking'
            ? '<span class="text-tiny">Por esta parada pasa la línea en los dos sentidos. Sirve para decirte a cuántas paradas viene el autobús: el aviso sonará igual con cualquiera de los dos, porque la fuente del operador no los distingue.</span>'
            : ''
      }
    `
    }

    ${
      // Qué autobús: el 1º disponible, o el de detrás para quien ya sabe que no
      // llega al primero. Cada opción dice cuánto le falta ahora a ese autobús,
      // que es justo el dato con el que se decide.
      purpose === 'tracking'
        ? `
      ${renderPicker({
        id: 'draft-skip',
        action: 'draft-skip',
        label: 'Autobús',
        iconName: 'bus',
        value: String(state.draft.skip),
        placeholder: 'Elige',
        // El tiempo de ahora también en el campo cerrado: se refresca solo
        // mientras la hoja está abierta (la parada entra en el plan de refresco).
        hintInValue: true,
        options: [0, 1].map((skip) => ({
          value: String(skip),
          label: `${skip + 1}º autobús disponible`,
          hint: draftBusEta(stopId, selectedLineId, skip),
        })),
      })}
    `
        : ''
    }

    ${
      purpose === 'monitor'
        ? `
      <div class="field">
        <span>Franja horaria</span>
        <div class="input-group">
          <input class="input" type="time" step="900" value="${esc(
            formatMinutesClock(state.draft.startMinutes),
          )}" data-action="draft-start" />
          <input class="input" type="time" step="900" value="${esc(
            formatMinutesClock(state.draft.endMinutes),
          )}" data-action="draft-end" />
        </div>
        <span class="text-tiny">Entre 15 minutos y 2 horas.</span>
      </div>
    `
        : ''
    }

    <button class="btn btn-primary btn-block" type="button" data-action="confirm-sheet" data-stop="${esc(
      stopId,
    )}" data-purpose="${purpose}">
      ${icon('check')} Confirmar
    </button>
  `
}

function renderRenameSheet(stopId: string): string {
  return `
    <div class="sheet-head">
      <h3>Nombre de la parada</h3>
      <p>${esc(stopName(stopId))}</p>
    </div>
    <label class="field">
      <span>Nombre personalizado</span>
      <input class="input" id="alias-input" type="text" maxlength="40" placeholder="${esc(
        stopName(stopId),
      )}" value="${esc(state.draft.alias)}" />
      <span class="text-tiny">Déjalo vacío para usar el nombre original.</span>
    </label>
    <button class="btn btn-primary btn-block" type="button" data-action="confirm-rename" data-stop="${esc(stopId)}">
      ${icon('check')} Guardar
    </button>
  `
}

