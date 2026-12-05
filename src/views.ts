import { getClientHealth, MIN_REQUEST_SPACING_MS } from './services/arrivals'
import { describeArrivalDetail } from './services/arrival-parser'
import {
  nearestStops,
  type BusLeg,
  type Itinerary,
  type NearbyStop,
  type RouteLeg,
} from './services/routing'
import {
  describeStopsAway,
  locateBus,
  ROUTE_SCAN_MAX_MINUTES,
  ROUTE_FIX_MAX_AGE_MS,
  ROUTE_WINDOW_STOPS,
  stopsAwayFrom,
} from './services/bus-position'
import {
  currentDayType,
  estimateArrivalsFromSchedule,
  SCHEDULE_ESTIMATE_ERROR_MINUTES,
} from './services/schedule'
import {
  describeScheduleOrigin,
  formatAge as formatFeedAge,
  MIN_DAYS_LEFT,
  REFRESH_EVERY_MS,
  scheduleOriginWarning,
} from './services/gtfs-feed'
import {
  APP_VERSION,
  AUTO_CYCLE_MS,
  FRESHNESS,
  ARRIVALS_PREVIEW,
  ARRIVALS_STALE_MS,
  favouriteLabel,
  formatMinutesClock,
  isFavourite,
  isWithinWindow,
  MAX_TRACKING_JOBS,
  MAX_TRACKING_SKIP,
  parseClockToMinutes,
  PUNCTUALITY_ENABLED,
  ROUTE_PLANNER_ENABLED,
  state,
  TRACKING_INTERVAL_SECONDS,
  type MonitorTrace,
  summariseMonitor,
  trackingBusTarget,
  TRACKING_BUS_TARGET_MAX,
  TRACKING_WARN_MINUTES,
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
import { renderTrafficCutsNotice, renderTrafficCutsSection } from './traffic-view'
import {
  arrivalTone,
  emptyState,
  esc,
  feedPill,
  formatAge,
  formatClock,
  formatLongDate,
  icon,
  lineChip,
  liveMinutes,
  notice,
  renderEta,
  syncDot,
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
  // El que se deja pasar es el más adelantado, y es a ese al que encuentra la
  // búsqueda: contar paradas diría dónde está el autobús que NO se sigue.
  if (job.skip > 0) {
    return null
  }

  // Con la app cerrada quien mira las paradas anteriores es el servicio nativo,
  // así que al volver a abrirla su recuento es más nuevo que cualquier cosa que
  // se pueda deducir aquí. Se descarta en cuanto envejece: un autobús en marcha
  // deja de estar donde estaba, y repetir "a dos paradas" pasado ese tiempo es
  // afirmar algo que ya no consta.
  const fromService = state.trackingStopsAway[job.id]
  if (fromService && Date.now() - fromService.at <= ROUTE_FIX_MAX_AGE_MS) {
    return fromService.stopsAway
  }

  if (!job.directionKey || !state.network) {
    return null
  }

  const window = state.network.getDirectionWindow(
    job.directionKey,
    job.stopId,
    ROUTE_WINDOW_STOPS + 1,
  )

  if (window.length === 0) {
    return null
  }

  return stopsAwayFrom(window.length, locateBusInWindow(window, job.lineId))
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
  { id: 'info', label: 'Info', iconName: 'info' },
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
  info: 'Info',
  ajustes: 'Ajustes',
}

export function renderApp(): string {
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
    ${renderToast()}
  `
}

function renderTopbar(): string {
  const health = getClientHealth()
  const busy = state.refreshing || health.queued > 0

  const subtitle = state.refreshQueueLabel
    ?? (state.lastRefreshAt ? `Actualizado ${formatAge(state.lastRefreshAt)}` : 'Sin datos todavía')

  return `
    <header class="topbar">
      <div class="topbar-mark"><img src="/favicon.svg" alt="" /></div>
      <div class="topbar-copy">
        <h1 class="topbar-title">${esc(TAB_TITLES[state.tab] ?? 'SALBUS')}</h1>
        <p class="topbar-sub">${esc(subtitle)}</p>
      </div>
      <div class="topbar-actions">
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
          class="icon-btn${busy ? ' is-spinning' : ''}"
          type="button"
          data-action="refresh"
          aria-label="Actualizar ahora"
          ${busy ? 'disabled' : ''}
        >${icon('refresh')}</button>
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

function renderTabbar(): string {
  const trackingActive = state.trackings.some((job) => job.active)

  return `
    <nav class="tabbar" aria-label="Secciones">
      ${visibleTabs().map((tab) => {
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

  return `
    <div class="modal-backdrop"></div>
    <section class="modal" role="dialog" aria-modal="true" aria-label="Hay una versión nueva">
      <div class="update-head">
        ${icon('refresh')}
        <div class="update-copy">
          <strong>${mandatory ? 'Actualización obligatoria' : 'Hay una versión nueva'}</strong>
          <span>SALBUS v${esc(update.release.versionName)} · compilación ${update.release.versionCode}</span>
          <span>Tienes la v${esc(state.installed.versionName)} · compilación ${state.installed.versionCode}</span>
        </div>
        ${
          mandatory
            ? ''
            : `<button class="mini-btn" type="button" data-action="dismiss-update" aria-label="Ahora no" ${
                busy ? 'disabled' : ''
              }>${icon('close')}</button>`
        }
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
          ? `<p class="update-hint">Android pide tu permiso para instalar aplicaciones fuera de Play Store.
             Se concede una sola vez, desde los ajustes del sistema.</p>`
          : `<p class="update-hint">Al instalar, Android enseña una pantalla de advertencia: pulsa
             <strong>Instalar de todos modos</strong>. Es segura, va firmada con la misma clave.
             Tus paradas, avisos e historial se conservan.</p>`
      }

      ${update.error ? notice('error', update.error) : ''}

      <div class="update-actions">
        ${
          needsPermission
            ? `<button class="btn btn-primary btn-block" type="button" data-action="open-install-settings">
                 Conceder permiso
               </button>`
            : `<button class="btn btn-primary btn-block" type="button" data-action="run-update" ${
                busy ? 'disabled' : ''
              }>${esc(updateButtonLabel())}</button>`
        }
      </div>

      ${
        !closable
          ? ''
          : `<button class="btn btn-secondary btn-block" type="button" data-action="dismiss-update">
               Ahora no
             </button>`
      }

      ${
        update.phase === 'downloading'
          ? `<div class="update-bar"><span style="width:${
              update.percent >= 0 ? update.percent : 100
            }%" class="${update.percent < 0 ? 'is-indeterminate' : ''}"></span></div>`
          : ''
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
    <div class="skeleton skeleton-row"></div>
    <div class="skeleton skeleton-row"></div>
    <div class="skeleton skeleton-row"></div>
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
  const now = new Date()
  const favourites = state.favourites

  return `
    <section class="hero">
      <div class="hero-top">
        <div>
          <p class="hero-clock" data-live-clock>${esc(formatClock(now))}</p>
          <p class="hero-date">${esc(formatLongDate(now))}</p>
        </div>
        ${icon('bus')}
      </div>
      <div class="hero-stats">
        <div class="hero-stat"><strong>${favourites.length}</strong><span>Paradas</span></div>
        <div class="hero-stat"><strong>${state.trackings.length}</strong><span>Seguimientos</span></div>
        ${PUNCTUALITY_ENABLED ? `<div class="hero-stat"><strong>${state.monitors.length}</strong><span>Monitorizaciones</span></div>` : ''}
      </div>
    </section>

    ${renderTrafficCutsNotice()}

    ${state.trackings
      .filter((job) => job.active)
      .map((job) => renderTrackingBanner(job))
      .join('')}

    ${renderNearestStop()}

    ${renderFavourites()}
  `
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
    <div class="section-head">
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
 * Un aviso de proximo bus.
 *
 * Lleva el botón de saltar (pasar a seguir al siguiente autobús de la línea) y
 * el de cerrar. Ya no hay pausa: solo puede haber un aviso, y uno en reposo no
 * servía más que para ocupar el hueco.
 */
function renderTrackingBanner(tracking: TrackingJob): string {
  const arrival = trackingArrival(tracking)
  const target = trackingBusTarget()

  // Con un solo autobus por aviso el contador no dice nada: sobra.
  const progress = skipLabel(tracking) + (target > 1
    ? `Autobús ${Math.min(tracking.busesSeen + 1, target)} de ${target} · `
    : '')

  // Dónde viene el autobús, con la misma detección que dibuja el recorrido.
  const stopsAway = describeStopsAway(trackingStopsAway(tracking))

  return `
    <section class="card" data-key="tracking-${esc(tracking.id)}">
      ${renderTrackingHead(tracking, arrival, progress, stopsAway)}
    </section>
  `
}

/**
 * Cabecera de un aviso: parada, sentido, tiempo que falta y los dos botones.
 *
 * La comparten la tarjeta compacta de Inicio y la completa de Seguir. Inicio es
 * un vistazo —cuánto falta— y no dibuja el recorrido; la pestaña Seguir es donde
 * se va a mirar por dónde viene, y ahí sí.
 */
function renderTrackingHead(
  tracking: TrackingJob,
  arrival: Arrival | null,
  progress: string,
  stopsAway: string,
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
        ${
          // Por dónde viene va en su propia línea, no pegado al final del
          // sentido. Como cola de un texto que puede ocupar dos líneas, acababa
          // colgando solo en una tercera y a media altura: parecía un cartel
          // suelto en medio de la tarjeta. En su línea se alinea con el título y
          // el sentido, y cada tarjeta lo lleva en el mismo sitio.
          stopsAway ? `<span class="stops-away">${icon('bus')}${esc(stopsAway)}</span>` : ''
        }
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
 * Un aviso entero, tal y como se ve en la pestaña Seguir.
 *
 * Es la fusión de lo que antes eran dos funciones: el aviso decía cuánto falta y
 * "ver por dónde viene" dibujaba el recorrido. Eran la misma pregunta partida en
 * dos, y encima competían por el único turno disponible en la cola de consultas.
 */
function renderTrackingCard(tracking: TrackingJob): string {
  const arrival = trackingArrival(tracking)
  const target = trackingBusTarget()
  const progress = skipLabel(tracking) + (target > 1
    ? `Autobús ${Math.min(tracking.busesSeen + 1, target)} de ${target} · `
    : '')
  const stopsAway = describeStopsAway(trackingStopsAway(tracking))

  return `
    <section class="card" data-key="tracking-${esc(tracking.id)}">
      ${renderTrackingHead(tracking, arrival, progress, stopsAway, true)}
      <div class="card-body">
        ${
          (tracking.skip > 0
            ? `<p class="text-tiny">Sigues al ${tracking.skip + 1}º autobús: el que se ve en el recorrido es el primero, que dejarás pasar.</p>`
            : '') + renderTrackingRoute(tracking)
        }
      </div>
    </section>
  `
}

/**
 * Las paradas anteriores, con el autobús situado en una de ellas.
 *
 * Solo se puede dibujar sabiendo el sentido, porque las paradas anteriores solo
 * existen dentro de un recorrido concreto. Un aviso creado antes de la fusión en
 * una parada por la que la línea pasa en los dos sentidos puede no tenerlo:
 * entonces se dice, en vez de dejar un hueco que parece un fallo.
 */
function renderTrackingRoute(tracking: TrackingJob): string {
  const network = state.network
  if (!network) {
    return ''
  }

  if (!tracking.directionKey) {
    return notice(
      'info',
      'Por esta parada pasa la línea en los dos sentidos y este aviso no fijó ninguno, así que no se puede saber por dónde viene. Vuelve a crearlo para elegir el sentido.',
    )
  }

  const windowStops = network.getDirectionWindow(
    tracking.directionKey,
    tracking.stopId,
    ROUTE_WINDOW_STOPS,
  )

  if (windowStops.length === 0) {
    return notice('warn', 'No se pudo reconstruir el recorrido de esta línea.')
  }

  // Misma regla que usa la notificación para contar paradas: una sola
  // implementación, o la tarjeta y el aviso situarían el autobús en sitios
  // distintos con los mismos datos delante.
  const busIndex = locateBusInWindow(windowStops, tracking.lineId)

  return `
    <div class="timeline">
      ${windowStops
        .map((stop, index) => {
          const feed = feedOf(stop.stopId)
          const arrival = feed?.arrivals
            .filter((item) => item.lineId === tracking.lineId)
            .sort((left, right) => liveMinutes(left) - liveMinutes(right))[0]

          const isTarget = stop.stopId === tracking.stopId
          const isBus = index === busIndex
          const classes = [isTarget ? 'is-target' : '', isBus ? 'is-bus' : ''].filter(Boolean).join(' ')

          // Un hueco en el recorrido puede significar dos cosas MUY distintas, y
          // hasta ahora las dos se pintaban con la misma raya:
          //
          //  - «todavía no se ha mirado esa parada», que es un dato que falta;
          //  - «ya se ha mirado y por ahí no viene ningún autobús de esta línea
          //    ahora mismo», que es una respuesta completa.
          //
          // Confundirlas hace leer un recorrido correcto como una app rota: de
          // noche, o en una línea con poca frecuencia, lo normal es que casi
          // todas las paradas estén miradas y vacías. La raya se queda para eso
          // —hay respuesta, no hay paso— y lo no consultado se marca aparte.
          const consultada = feed !== undefined && feed.status !== 'error'
          const eta = arrival
            ? liveMinutes(arrival) <= 0
              ? 'aquí'
              : `${liveMinutes(arrival)} min`
            : consultada
              ? '—'
              : '·'
          const porQue = arrival
            ? ''
            : consultada
              ? 'Consultada: ahora mismo no consta ningún autobús de esta línea'
              : 'Todavía sin consultar'

          return `
            <div class="timeline-stop ${classes}">
              <div class="timeline-rail"><span class="timeline-dot"></span></div>
              <span class="timeline-name">${esc(stop.stopName)}</span>
              <span class="timeline-eta${arrival ? '' : consultada ? ' is-none' : ' is-pending'}"${
                porQue ? ` title="${esc(porQue)}" aria-label="${esc(porQue)}"` : ''
              }>${esc(eta)}</span>
              ${syncDot(feed, state.stopSync[stop.stopId])}
            </div>
          `
        })
        .join('')}
    </div>
    ${renderSyncLegend()}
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
    <div class="screen-intro">
      <h2>Buscar parada</h2>
      <p>Por su nombre o su línea, por cercanía a donde estás, o señalándola en el mapa.</p>
    </div>

    <div class="segmented" role="tablist">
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
 * El buscador de paradas, con el texto y la línea en la MISMA pantalla.
 *
 * Antes eran dos modos separados, "Nombre" y "Línea", y había que decidir cuál
 * antes de escribir nada: quien sabía el nombre no podía acotar por línea, y
 * quien elegía línea se comía el recorrido entero sin poder filtrarlo. Son la
 * misma búsqueda —encontrar una parada— así que ahora es una sola y los dos
 * campos se combinan:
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

  return `
    <label class="field">
      <span class="sr-only">Nombre o código de parada</span>
      <input
        class="input"
        id="stop-query"
        type="search"
        inputmode="search"
        placeholder="Ej. Gran Vía, Canalejas, 103…"
        value="${esc(state.search.query)}"
        autocomplete="off"
      />
    </label>

    ${renderLineFilter(line, direction)}
    ${renderSearchResults(query, line, direction)}
  `
}

/**
 * El filtro de línea, plegado mientras no se use.
 *
 * Desplegado siempre eran dos desplegables ocupando sitio por delante de los
 * resultados para la búsqueda más común, que es escribir un nombre. Plegado
 * ocupa una línea y dice en ella qué filtro hay puesto, así que nunca se filtra
 * sin saberlo.
 *
 * Que esté abierto o cerrado lo lleva el estado y no un `<details>` del
 * navegador: el repintado es incremental y quita los atributos que ya no están
 * en el HTML nuevo, así que un `open` puesto por el navegador se perdía en el
 * siguiente latido del reloj y el panel se cerraba solo cada segundo.
 */
function renderLineFilter(line: TransitLine | null, direction: LineDirection | null): string {
  const open = state.search.lineFilterOpen || Boolean(line)
  const summary = direction
    ? `Línea ${line?.lineId ?? ''} · ${directionLabel(direction)}`
    : line
      ? `Línea ${line.lineId} · elige sentido`
      : 'Acotar por línea'

  return `
    <div class="line-filter${open ? ' is-open' : ''}">
      <button class="line-filter-head" type="button" data-action="toggle-line-filter" aria-expanded="${open}">
        ${icon('route')}
        <span class="line-filter-label${line ? ' is-on' : ''}">${esc(summary)}</span>
        ${icon('chevronDown')}
      </button>
      ${
        open
          ? `<div class="line-filter-body">
              ${renderLineSelect()}
              ${renderDirectionSelect()}
              ${
                line
                  ? `<button class="btn btn-secondary btn-sm btn-block" type="button" data-action="clear-line-filter">
                       ${icon('close')} Quitar el filtro de línea
                     </button>`
                  : ''
              }
            </div>`
          : ''
      }
    </div>
  `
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
    return `
      <section class="card"><div class="card-body">
        <div class="skeleton skeleton-row"></div>
        <p class="text-tiny">Comprobando el servicio de ubicación del dispositivo…</p>
      </div></section>
    `
  }

  if (geo.locating && !geo.location) {
    return `
      <section class="card"><div class="card-body">
        <div class="skeleton skeleton-row"></div>
        <div class="skeleton skeleton-row"></div>
        <p class="text-tiny">Buscando tu ubicación…</p>
      </div></section>
    `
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
        .map((entry, index) => {
          const lines = state.network?.getLinesForStop(entry.stop.stopId) ?? []
          return `
            <button class="result-item" type="button" data-action="select-stop" data-stop="${esc(
              entry.stop.stopId,
            )}" aria-selected="${state.search.selectedStopId === entry.stop.stopId}">
              <span class="nearby-rank">${index + 1}</span>
              <span class="result-copy">
                <span class="result-name">${esc(entry.stop.stopName)}</span>
                <span class="result-meta">${esc(formatMeters(entry.meters))} · ${esc(
                  formatWalk(entry.minutes),
                )} andando · parada ${esc(entry.stop.stopId)}</span>
                <span class="chip-row">
                  ${lines
                    .slice(0, 8)
                    .map((line) => lineChip(line.lineId, line.color, 'sm'))
                    .join('')}
                </span>
              </span>
              ${icon('chevron')}
            </button>
          `
        })
        .join('')}
    </div>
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
    return `
      <section class="card"><div class="card-body">
        ${notice(
          'warn',
          geo.error
            ?? 'La ubicación del teléfono está apagada. Es un interruptor del sistema, no de SALBUS: hasta que se encienda no hay forma de saber qué paradas tienes al lado.',
        )}
        <button class="btn btn-primary btn-block" type="button" data-action="open-location-settings">
          ${icon('pin')} Activar la ubicación del teléfono
        </button>
        <button class="btn btn-secondary btn-block" type="button" data-action="locate">
          ${icon('crosshair')} Ya está activada, buscar paradas
        </button>
        <p class="text-tiny">
          Al volver a SALBUS con la ubicación encendida, la búsqueda empieza sola.
        </p>
      </div></section>
    `
  }

  return `
    <section class="card"><div class="card-body">
      ${
        geo.error
          ? notice('error', geo.error)
          : `<p class="card-sub is-wrap">Para enseñarte las paradas que tienes al lado, la aplicación
               necesita saber dónde estás. La ubicación no sale del teléfono ni se guarda.</p>`
      }
      ${
        blocked === 'permission'
          ? `<button class="btn btn-primary btn-block" type="button" data-action="open-location-settings">
               ${icon('pin')} Abrir los permisos de SALBUS
             </button>
             <button class="btn btn-secondary btn-block" type="button" data-action="locate">
               ${icon('crosshair')} Volver a intentarlo
             </button>`
          : `<button class="btn btn-primary btn-block" type="button" data-action="locate">
               ${icon('crosshair')} Usar mi ubicación
             </button>`
      }
    </div></section>
  `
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

  return `
    <label class="field">
      <span>Línea</span>
      <select class="select" data-action="pick-search-line">
        <option value="" ${state.search.lineId ? '' : 'selected'}>Seleccionar</option>
        ${network.lines
          .map(
            (line) =>
              `<option value="${esc(line.lineId)}" ${
                line.lineId === state.search.lineId ? 'selected' : ''
              }>${esc(line.name)}</option>`,
          )
          .join('')}
      </select>
    </label>
  `
}

function renderDirectionSelect(): string {
  const line = state.network?.lineById.get(state.search.lineId) ?? null

  return `
    <label class="field">
      <span>Sentido</span>
      <select class="select" data-action="pick-search-direction" ${line ? '' : 'disabled'}>
        <option value="" ${state.search.directionKey ? '' : 'selected'}>Seleccionar</option>
        ${(line?.directions ?? [])
          .map(
            (item) =>
              `<option value="${esc(item.key)}" ${
                item.key === state.search.directionKey ? 'selected' : ''
              }>${esc(directionLabel(item))}</option>`,
          )
          .join('')}
      </select>
    </label>
  `
}

function renderSearchByMap(): string {
  const network = state.network
  if (!network) {
    return ''
  }

  const direction = network.directionByKey.get(state.search.directionKey) ?? null
  const ready = Boolean(state.search.lineId && state.search.directionKey && direction)
  const expanded = state.search.mapExpanded

  return `
    ${renderLineSelect()}
    ${renderDirectionSelect()}

    ${renderMapShell(direction ? directionLabel(direction) : 'Todas las paradas de la red')}
    <p class="text-tiny">
      ${
        !ready
          ? 'Las paradas de la red van AGRUPADAS: cada círculo dice cuántas hay dentro y se abre al tocarlo o al acercar el mapa. Dibujar las 349 de golpe dejaba el mapa arrastrándose al moverlo.'
          : expanded
            ? 'Toca una parada para ver su ficha; cierra el mapa con la ✕ para volver al buscador.'
            : 'Toca una parada del mapa para ver su ficha, o pulsa “Ampliar” para verlo a pantalla completa.'
      }
    </p>
  `
}

/**
 * El contenedor del mapa es SIEMPRE el mismo nodo, tanto encajado como a
 * pantalla completa: Leaflet vive dentro (`data-morph="skip"`) y moverlo de
 * sitio obligaria a reconstruir el mapa entero en cada cambio.
 */
function renderMapShell(caption: string): string {
  const expanded = state.search.mapExpanded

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
        <div class="map-caption">${esc(caption)}</div>
        <button class="map-close" type="button" data-action="collapse-map" aria-label="Cerrar el mapa">
          ${icon('close')}
        </button>
      `
          : `<button class="map-expand" type="button" data-action="expand-map">${icon(
              'map',
            )} Ampliar</button>`
      }
    </div>
  `
}

export function directionLabel(direction: LineDirection): string {
  if (direction.circular) {
    return `${direction.origin} · circular`
  }

  const suffix = direction.partial ? ' · recorrido parcial' : ''
  return `${direction.origin} → ${direction.destination}${suffix}`
}

function renderStopResult(stop: NetworkStop, order?: number): string {
  const lines = state.network?.getLinesForStop(stop.stopId) ?? []

  return `
    <button
      class="result-item"
      type="button"
      data-action="select-stop"
      data-stop="${esc(stop.stopId)}"
      aria-selected="${state.search.selectedStopId === stop.stopId}"
    >
      <span class="stop-code">${esc(order ? String(order) : stop.stopId)}</span>
      <span class="result-copy">
        <span class="result-name">${esc(stop.stopName)}</span>
        <span class="chip-row">
          ${order ? `<span class="result-meta">Parada ${esc(stop.stopId)}</span>` : ''}
          ${lines
            .slice(0, 7)
            .map((line) => lineChip(line.lineId, line.color, 'sm'))
            .join('')}
          ${lines.length > 7 ? `<span class="result-meta">+${lines.length - 7}</span>` : ''}
        </span>
      </span>
      ${icon('chevron')}
    </button>
  `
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
  // El nombre oficial solo aporta algo si la parada se ha renombrado.
  const official = label === stopName(stopId) ? '' : stopName(stopId)
  const stop = esc(stopId)

  return `
    <section class="card stop-card${expanded ? ' is-expanded' : ''}${nearest ? ' is-nearest' : ''}" data-key="stop-${stop}"${reorderable ? ` data-reorder="${stop}"` : ''}>
      <div class="stop-cols">
        <button class="stop-col stop-col-num${reorderable ? ' is-grip' : ''}" type="button" data-action="expand-stop" data-stop="${stop}" tabindex="-1" aria-hidden="true"${reorderable ? ' title="Arrastra para reordenar"' : ''}><span class="stop-code">${stop}</span></button>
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
        </button>
        ${renderStopLines(stopId, lines)}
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
function renderStopLines(stopId: string, lines: TransitLine[]): string {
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
      ${visible.map((line) => lineChip(line.lineId, line.color, 'sm')).join('')}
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

  if (!feed) {
    return `
      <div class="arrivals-loading" role="status" aria-live="polite">
        <span class="arrivals-loading-bar"></span>
        <div class="skeleton skeleton-row"></div>
        <div class="skeleton skeleton-row"></div>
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
        <p class="arrival-dest">${esc(lineOf(arrival.lineId)?.title ?? `Línea ${arrival.lineId}`)}</p>
        <p class="arrival-meta">${esc(`${describeArrival(stopId, arrival.lineId)} · horario ${arrival.estimatedClock}`)}</p>
      </div>
      <div class="arrival-eta"><span class="eta-value">≈${arrival.minutesUntil}</span><span class="eta-unit"> min</span></div>
    </article>
  `
}

function renderArrivalRow(arrival: Arrival, stopId: string, showStop: boolean): string {
  const meta = showStop
    ? `${stopName(stopId)} · ${arrival.estimatedClock}`
    : `${describeArrival(stopId, arrival.lineId)} · ${arrival.estimatedClock}`

  return `
    <article class="arrival${arrivalTone(arrival)}">
      ${lineChip(arrival.lineId, lineColor(arrival.lineId))}
      <div class="arrival-copy">
        <p class="arrival-dest">${esc(
          showStop ? describeArrival(stopId, arrival.lineId) : lineOf(arrival.lineId)?.title ?? `Línea ${arrival.lineId}`,
        )}</p>
        <p class="arrival-meta">${esc(meta)}</p>
        ${renderArrivalExtra(arrival)}
      </div>
      <div class="arrival-eta">${renderEta(arrival)}</div>
    </article>
  `
}

/**
 * Linea secundaria de "Funciones avanzadas": retraso, hora programada,
 * distancia y velocidad del autobus. Sin el ajuste, o sin ningun dato extra
 * (llegadas del servicio nativo o del horario), no pinta nada.
 */
function renderArrivalExtra(arrival: Arrival): string {
  if (!state.settings.advancedFeatures) {
    return ''
  }

  const detail = describeArrivalDetail(arrival)
  if (!detail) {
    return ''
  }

  const pieces: Array<{ text: string, className: string }> = []
  if (detail.delay) {
    pieces.push({ text: detail.delay, className: `arrival-delay${detail.late ? ' is-late' : ''}` })
  }
  for (const part of detail.rest) {
    pieces.push({ text: part, className: '' })
  }

  // El separador va DENTRO de la pieza anterior y sin partir: si el renglon no
  // da para mas, se corta despues del punto y el siguiente no empieza con "·".
  const html = pieces
    .map((piece, index) => {
      const sep = index < pieces.length - 1 ? '<span class="arrival-extra-sep" aria-hidden="true"> ·</span>' : ''
      return `<span class="arrival-extra-part"><span${piece.className ? ` class="${piece.className}"` : ''}>${esc(piece.text)}</span>${sep}</span>`
    })
    .join(' ')

  return `<p class="arrival-extra">${html}</p>`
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

  if (state.trackings.length === 0) {
    return `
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

    ${renderJobGroup(
      'Avisos de próximo bus',
      'Uno a la vez',
      'bell',
      state.trackings.map((job) => renderTrackingCard(job)).join(''),
      '',
    )}
  `
}

/** Agrupa las funciones por modalidad, con el margen que queda en el titulo. */
function renderJobGroup(
  title: string,
  subtitle: string,
  iconName: string,
  body: string,
  emptyMessage: string,
): string {
  return `
    <section class="job-group">
      <header class="job-group-head">
        ${icon(iconName)}
        <div class="job-group-copy">
          <h3>${esc(title)}</h3>
        </div>
        <span class="job-group-count">${esc(subtitle)}</span>
      </header>
      ${emptyMessage ? `<p class="job-group-empty">${esc(emptyMessage)}</p>` : body}
    </section>
  `
}

/**
 * Los tiempos de una parada y de la siguiente pueden llevar medio minuto de
 * diferencia porque no se piden todos a la vez. La leyenda explica el codigo de
 * color para que esa diferencia no se lea como un error.
 *
 * Y explica tambien la raya, que es la duda que de verdad trae a la gente aqui:
 * un recorrido lleno de rayas parece la app rota, y casi siempre es la
 * respuesta correcta —de noche, o en una linea de poca frecuencia, por casi
 * ninguna parada viene nada—.
 */
function renderSyncLegend(): string {
  const items: Array<[string, string]> = [
    ['loading', 'Consultando'],
    ['queued', 'En cola'],
    ['fresh', 'Al día'],
    ['aged', 'Dato antiguo'],
    ['error', 'Sin datos'],
  ]

  return `
    <div class="sync-legend">
      ${items
        .map(([tone, label]) => `<span class="sync-legend-item"><span class="sync-dot is-${tone}"></span>${esc(
          label,
        )}</span>`)
        .join('')}
    </div>
    <p class="text-tiny">
      <strong>—</strong> es una respuesta: esa parada está consultada y ahora mismo no consta
      ningún autobús de esta línea por ahí. <strong>·</strong> es que todavía no se ha mirado.
    </p>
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
    body: 'El reloj, tus seguimientos en marcha y tus paradas guardadas. Toca una parada para ver sus llegadas. Sus botones: la campana abre «Avisarme del próximo bus», las flechas actualizan, el lápiz cambia el nombre y la papelera la quita.',
  },
  {
    iconName: 'search',
    title: 'Buscar',
    body: 'Encuentra una parada por su nombre o su línea, por las que tienes más cerca, o tocándola en el mapa.',
  },
  {
    iconName: 'bell',
    title: 'Seguir',
    body: 'El aviso de próximo bus: te dice los minutos que faltan, por cuántas paradas viene y te llega aunque cierres la app.',
  },
  {
    iconName: 'warn',
    title: 'Tráfico',
    body: 'Los cortes de tráfico del Ayuntamiento, en curso y de los próximos días, con las líneas de autobús a las que afectan.',
  },
  {
    iconName: 'info',
    title: 'Info',
    body: 'Los horarios publicados por el operador de cada línea, por sentido y por día, con la primera salida, la última y los descansos señalados.',
  },
  {
    iconName: 'settings',
    title: 'Ajustes y ayuda',
    body: 'El engranaje de arriba abre Ajustes: avisos, apariencia, ubicación, actualizaciones y este tour. El botón de información del banner enseña, en cada pestaña, una animación de cómo se usa.',
  },
  {
    iconName: 'bell',
    title: 'Permisos que hay que conceder',
    body: 'Notificaciones, para que el aviso pueda mostrarse; y sin optimización de batería, para que siga actualizándose con la pantalla apagada.',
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
    'clock',
    'Horarios de las líneas',
    'Salidas publicadas por el operador de cada línea, por sentido y por tipo de día.',
  )

  // Sin "Cómo llegar" no hay apartados que elegir: Info son los horarios.
  if (!ROUTE_PLANNER_ENABLED) {
    return `${header}${renderLegalNotice()}${renderLineInfo()}`
  }

  const section = state.info.section

  return `
    ${header}
    ${renderLegalNotice()}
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
function renderTabHeader(iconName: string, title: string, subtitle: string): string {
  return `
    <header class="tab-header">
      <span class="tab-header-icon">${icon(iconName)}</span>
      <div class="tab-header-copy">
        <h2 class="tab-header-title">${esc(title)}</h2>
        <p class="tab-header-sub">${esc(subtitle)}</p>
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
      'Calles cortadas hoy y en los próximos días, y las líneas a las que afectan.',
    )}
    ${renderTrafficCutsSection()}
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
    <section class="card">
      <div class="card-body">
        <label class="field">
          <span>Línea</span>
          <select class="select" data-action="info-line">
            <option value="" ${line ? '' : 'selected'}>Seleccionar línea</option>
            ${network.lines
              .map(
                (item) =>
                  `<option value="${esc(item.lineId)}" ${
                    item.lineId === state.info.lineId ? 'selected' : ''
                  }>${esc(item.shortName)} · ${esc(item.title)}</option>`,
              )
              .join('')}
          </select>
        </label>

        ${
          line
            ? `<label class="field">
                 <span>Sentido</span>
                 <select class="select" data-action="info-direction">
                   <option value="" ${direction ? '' : 'selected'}>Seleccionar sentido</option>
                   ${line.directions
                     .map(
                       (item) =>
                         `<option value="${esc(item.key)}" ${
                           item.key === state.info.directionKey ? 'selected' : ''
                         }>${esc(directionLabel(item))}</option>`,
                     )
                     .join('')}
                 </select>
               </label>`
            : ''
        }
      </div>
    </section>

    ${renderScheduleOrigin()}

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
        <div class="skeleton skeleton-row"></div>
        <div class="skeleton skeleton-row"></div>
        <div class="skeleton skeleton-row"></div>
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

  return `
    <section class="card">
      <div class="card-head">
        ${lineChip(line.lineId, line.color, 'lg')}
        <div class="card-head-copy">
          <h2 class="card-title">${esc(direction.label)}</h2>
          <p class="card-sub is-wrap">Salidas desde ${esc(direction.origin)} · ${direction.stopCount} paradas</p>
        </div>
      </div>
      <div class="card-body">
        ${Array.from(groups.values())
          .map((group) => renderScheduleGroup(group, group.dayTypes.includes(today)))
          .join('')}
        ${renderScheduleLegend()}
        <p class="text-tiny">
          Son las salidas de cabecera del horario del operador, no tiempos en vivo: por una parada
          intermedia el autobús pasa más tarde, y el retraso real no está aquí. Para eso están los
          tiempos de Inicio y Buscar.
        </p>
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
): string {
  const marks = markSchedule(group.times)

  return `
    <div class="schedule-group${isToday ? ' is-today' : ''}">
      <div class="schedule-head">
        <strong>${esc(joinDayLabels(group.labels))}</strong>
        <span class="pill">${group.times.length} ${group.times.length === 1 ? 'salida' : 'salidas'}</span>
        ${isToday ? '<span class="pill is-ok">Hoy</span>' : ''}
      </div>
      <div class="schedule-times">
        ${group.times
          .map((clock, index) => {
            const mark = marks[index]
            return `<span class="schedule-time${mark.className}"${
              mark.title ? ` title="${esc(mark.title)}" aria-label="${esc(`${clock}. ${mark.title}`)}"` : ''
            }>${esc(clock)}</span>`
          })
          .join('')}
      </div>
    </div>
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
  const panels: SettingsPanelDefinition[] = [
    {
      id: 'avisos',
      iconName: 'bell',
      title: 'Avisos y notificaciones',
      summary: () => {
        const granted = state.permissions.notifications === 'granted' && state.permissions.battery === 'granted'
        const target = trackingBusTarget()
        return `${granted ? 'Permisos concedidos' : 'Faltan permisos'} · ${
          target === 1 ? 'solo el próximo bus' : `${target} autobuses por aviso`
        }`
      },
      body: renderNotificationSettings,
    },
    {
      id: 'apariencia',
      iconName: 'sun',
      title: 'Apariencia',
      summary: () => (state.settings.theme === 'system' ? 'Como el teléfono' : `Tema ${THEME_LABELS[state.settings.theme].toLowerCase()}`),
      body: renderAppearanceSettings,
    },
    {
      id: 'ubicacion',
      iconName: 'pin',
      title: 'Ubicación y permisos',
      summary: () =>
        state.geo.blocked === 'permission'
          ? 'SALBUS no tiene permiso de ubicación'
          : state.geo.blocked === 'service'
            ? 'La ubicación del teléfono está apagada'
            : 'Para las paradas cercanas',
      body: renderLocationSettings,
    },
    {
      id: 'actualizaciones',
      iconName: 'download',
      title: 'Actualizaciones',
      summary: () =>
        state.update.release
          ? `Disponible v${state.update.release.versionName}`
          : `v${state.installed.versionName} · compilación ${state.installed.versionCode}`,
      body: renderUpdateCard,
    },
  ]

  // Siempre presente: aloja "Funciones avanzadas" aunque "Cómo llegar" este
  // deshabilitado en esta compilacion.
  panels.push({
    id: 'experimental',
    iconName: 'map',
    title: 'Experimental',
    summary: () => {
      const advanced = state.settings.advancedFeatures
      const maps = ROUTE_PLANNER_ENABLED && state.settings.experimentalMaps
      if (advanced && maps) {
        return 'Funciones avanzadas y Cómo llegar'
      }
      if (advanced) {
        return 'Funciones avanzadas encendidas'
      }
      return maps ? 'Cómo llegar encendido' : 'En pruebas'
    },
    body: renderExperimentalCard,
  })

  panels.push(
    {
      id: 'ayuda',
      iconName: 'help',
      title: 'Ayuda',
      summary: () => 'El tour de la aplicación',
      body: renderHelpSettings,
    },
    {
      id: 'datos',
      iconName: 'chart',
      title: 'Acerca de y datos',
      summary: () => 'Origen de los datos, frecuencias y consultas',
      body: renderSettingsFacts,
    },
    {
      id: 'legal',
      iconName: 'shield',
      title: 'Aviso legal y privacidad',
      summary: () => 'App no oficial · privacidad · licencias',
      body: renderLegalSettings,
    },
    {
      id: 'registro',
      iconName: 'list',
      title: 'Registro',
      summary: () =>
        state.logs.length === 0
          ? 'Sin eventos'
          : `${state.logs.length} ${state.logs.length === 1 ? 'evento' : 'eventos'}`,
      body: renderLogSettings,
    },
  )

  return panels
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

function renderNotificationSettings(): string {
  return `
    <div class="set-group">
      ${renderPermissionRow(
        'Notificaciones',
        'Permite mostrar el aviso persistente con los minutos que faltan.',
        state.permissions.notifications,
        'request-notifications',
      )}
      ${renderPermissionRow(
        'Sin optimización de batería',
        'Evita que Android detenga las actualizaciones con la pantalla apagada.',
        state.permissions.battery,
        'request-battery',
      )}
    </div>
    ${renderTrackingRulesCard()}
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

function renderLocationSettings(): string {
  return `
    <div class="set-group">
      <div class="perm-row">
        <div class="perm-copy">
          <strong>Ubicación del teléfono</strong>
          <span>El interruptor general de Android. Sin él no se pueden buscar las paradas cercanas.</span>
        </div>
        <button class="btn btn-secondary btn-sm" type="button" data-action="open-system-location">Abrir</button>
      </div>
      <div class="perm-row">
        <div class="perm-copy">
          <strong>Permisos de SALBUS</strong>
          <span>Ubicación, notificaciones y demás permisos de la app, en los ajustes de Android.</span>
        </div>
        <button class="btn btn-secondary btn-sm" type="button" data-action="open-app-settings">Abrir</button>
      </div>
    </div>
    ${state.geo.error ? notice('warn', state.geo.error) : ''}
    <p class="text-tiny">
      La ubicación solo se usa en el momento de buscar paradas cercanas (en Inicio y en Buscar)
      y nunca sale del teléfono.
    </p>
  `
}

/**
 * Ayuda: el tour. Las animaciones de cada pestaña están en el botón de
 * información del banner superior, no aquí.
 */
function renderHelpSettings(): string {
  return `
    <button class="btn btn-primary btn-block" type="button" data-action="tour-open">
      ${icon('play')} Ver el tour de la aplicación
    </button>
    <p class="text-muted">En cada pestaña, el botón <span class="inline-icon">${icon('info')}</span> de arriba enseña una animación de cómo se usa.</p>
  `
}

function renderLogSettings(): string {
  return `
    ${
      state.logs.length === 0
        ? '<p class="text-muted">Sin eventos registrados.</p>'
        : `<div class="log-list">${state.logs
            .slice(0, 60)
            .map(
              (entry) => `
                <div class="log-item is-${entry.level}">
                  <span class="log-time">${esc(formatClock(new Date(entry.at)))}</span>
                  <span><span class="log-scope">${esc(entry.scope)}</span> · ${esc(entry.message)}</span>
                </div>
              `,
            )
            .join('')}</div>`
    }
    ${
      state.logs.length === 0
        ? ''
        : `<button class="btn btn-secondary btn-sm set-inline-btn" type="button" data-action="clear-logs">${icon('trash')} Vaciar registro</button>`
    }
  `
}

/** Lo que solo se LEE: origen de los datos, consultas y frecuencias. */
function renderSettingsFacts(): string {
  const health = getClientHealth()
  const network = state.network

  return `
    <p class="text-tiny">
      Cómo funciona por dentro: de dónde salen los datos, cada cuánto se piden y cuántas
      consultas lleva la app.
    </p>

    <section class="set-sub">
      <h3 class="set-sub-title">Origen de los datos</h3>
      <p class="set-sub-lead">Datos de terceros: SALBUS no es una app oficial</p>
      <div class="set-sub-body">
        <dl class="kv">
          <dt>Llegadas en tiempo real</dt><dd>Web del operador</dd>
          <dt>Líneas y recorridos</dt><dd>${network?.lineCount ?? 0} líneas · ${network?.directionCount ?? 0} sentidos</dd>
          <dt>Red descargada</dt><dd>${esc(network ? new Date(network.generatedAt).toLocaleDateString('es-ES') : '—')}</dd>
        </dl>
        ${state.scheduleError ? notice('warn', state.scheduleError) : ''}
      </div>
    </section>

    ${renderScheduleFeedCard()}

    <section class="set-sub">
      <h3 class="set-sub-title">Consultas a la fuente</h3>
      <p class="set-sub-lead">La app espacia las peticiones para no ser bloqueada</p>
      <div class="set-sub-body">
        <dl class="kv">
          <dt>Espaciado sostenido</dt><dd>${(health.spacingMs / 1000).toFixed(1)} s</dd>
          <dt>Consultas listas ya</dt><dd>${health.tokens}</dd>
          <dt>En cola</dt><dd>${health.queued}</dd>

          <dt>Consultas realizadas</dt><dd>${health.requestCount}</dd>
          <dt>Bloqueos recibidos</dt><dd>${health.throttleEvents}</dd>
          <dt>Errores de red</dt><dd>${health.errorCount}</dd>
        </dl>
        <p class="text-tiny">
          La web del operador no limita con un cronómetro sino con un cupo: admite unas 6–8 consultas
          seguidas y luego va reponiendo. SALBUS lleva su propia cuenta, más corta que la medida,
          para poder aprovechar esa ráfaga sin llegar al bloqueo: las primeras salen enseguida y
          después se sostiene el ritmo de una cada ${(MIN_REQUEST_SPACING_MS / 1000).toFixed(0)} s.
          Siempre queda una consulta apartada para la parada que estés mirando, que nunca hace cola.
        </p>

      </div>
    </section>

    ${renderRefreshRulesCard()}

  `
}

/**
 * Horario programado: de donde sale, que fechas cubre y el boton para buscar
 * uno nuevo a mano (la busqueda automatica no dice nada si falla).
 */
function renderScheduleFeedCard(): string {
  const origin = state.scheduleOrigin
  const check = state.scheduleCheck
  const now = new Date()

  return `
    <section class="set-sub">
      <h3 class="set-sub-title">Horario programado</h3>
      <p class="set-sub-lead">Se descarga solo el vigente cada pocos días</p>
      <div class="set-sub-body">
        ${state.schedule ? renderScheduleOrigin() : ''}
        <dl class="kv">
          <dt>Origen</dt><dd>${
            !origin
              ? state.scheduleLoading ? 'cargando…' : 'no disponible'
              : origin.kind === 'downloaded'
                ? 'Descargado'
                : 'Incluido en la app (reserva)'
          }</dd>
          ${
            origin?.kind === 'downloaded' && origin.downloadedAt !== null
              ? `<dt>Descargado</dt><dd>${esc(formatFeedAge(origin.downloadedAt, now))}</dd>`
              : ''
          }
          ${
            origin?.lastModified
              ? `<dt>Publicado</dt><dd>${esc(new Date(origin.lastModified).toLocaleDateString('es-ES'))}</dd>`
              : ''
          }
        </dl>
        ${check.message ? notice(check.message.tone, check.message.text) : ''}
        <div class="btn-row">
          <button class="btn btn-secondary" type="button" data-action="check-schedule-feed" ${
            check.checking || state.scheduleLoading ? 'disabled' : ''
          }>
            ${icon('refresh')} ${
              check.checking ? 'Buscando…' : state.scheduleLoading ? 'Cargando el horario…' : 'Buscar horario nuevo'
            }
          </button>
        </div>
        <p class="text-tiny">
          Es el GTFS que publica Salamanca de Transportes, replicado a diario por Mobility Database.
          Cada versión cubre unas dos semanas. La app busca una nueva al abrirse si la
          guardada caduca en menos de ${MIN_DAYS_LEFT} días o tiene más de ${Math.round(REFRESH_EVERY_MS / 86_400_000)} días;
          sin conexión sigue con la que tenga y, en último caso, con la incluida en la app.
        </p>
      </div>
    </section>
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

  return `
    <section class="set-sub">
      <h3 class="set-sub-title">Versión de la app</h3>
      <p class="set-sub-lead">Se publican solas en cada cambio del proyecto</p>
      <div class="set-sub-body">
        <dl class="kv">
          <dt>Versión instalada</dt><dd>v${esc(state.installed.versionName)} · compilación ${state.installed.versionCode}</dd>
          <dt>Instalar apps desconocidas</dt><dd>${update.canInstall ? 'concedido' : 'sin conceder'}</dd>
        </dl>
        ${message ? notice(message.tone, message.text) : ''}
        <div class="btn-row">
          <button class="btn btn-secondary" type="button" data-action="check-update" ${
            update.manualChecking ? 'disabled' : ''
          }>
            ${icon('refresh')} ${update.manualChecking ? 'Comprobando…' : 'Buscar actualización'}
          </button>
          ${
            update.canInstall
              ? ''
              : `<button class="btn btn-secondary" type="button" data-action="open-install-settings">
                   ${icon('settings')} Permiso de instalación
                 </button>`
          }
        </div>
        <p class="text-tiny">
          Android no permite que una aplicación se instale sola: SALBUS comprueba, descarga y prepara
          la versión nueva, y el último paso lo confirmas tú en el diálogo del sistema.
        </p>
        <p class="text-tiny">
          La app avisa sola de una versión nueva seis horas después de publicarse. Con
          «Buscar actualización» la ves al momento.
        </p>
      </div>
    </section>
  `
}

/**
 * Cada cuánto se actualiza cada cosa, y con qué condición.
 *
 * Ninguna de estas frecuencias es un capricho: todas salen de repartir una sola
 * cola de consultas —una petición cada 2 s, que es el máximo que la fuente
 * oficial sostiene sin bloquear por IP— entre funciones que la necesitan a la
 * vez. Por eso la columna que de verdad importa no es "cada cuánto", sino
 * "cuándo": casi todo lo que aquí aparece está apagado la mayor parte del
 * tiempo, y ese es el motivo de que lo que queda encendido llegue a tiempo.
 */
function renderRefreshRulesCard(): string {
  const seconds = (ms: number) => `${Math.round(ms / 1000)} s`

  const rows: Array<[string, string, string]> = [
    [
      'Paradas guardadas',
      'una vez al abrir la app',
      'Una pasada por todas, en serie, para que la primera que despliegues ya tenga sus tiempos.',
    ],
    [
      'Parada desplegada',
      seconds(FRESHNESS.focused),
      'Solo la que esté abierta, y solo mientras lo esté. Plegada no enseña tiempos: pedirlos sería gastar cola para nada.',
    ],
    [
      'Ficha de una parada',
      seconds(FRESHNESS.focused),
      'La del buscador y la del mapa. Tocar una parada en el mapa ya lanza la consulta, antes de pulsar “Ver tiempos”.',
    ],
    [
      'Aviso de próximo bus',
      seconds(FRESHNESS.focused),
      `Solo si está activo. Con la app cerrada lo lleva el servicio en segundo plano, que consulta cada ${TRACKING_INTERVAL_SECONDS} s.`,
    ],
    [
      'Por dónde viene · mirándolo',
      seconds(FRESHNESS.routeVisible),
      `El recorrido entero (${ROUTE_WINDOW_STOPS} paradas) mientras la pestaña Seguir está delante. Son ${ROUTE_WINDOW_STOPS * 2} s de cola por vuelta: solo se sostiene con la pantalla puesta.`,
    ],
    [
      'Por dónde viene · de fondo',
      seconds(FRESHNESS.routeBackground),
      `Fuera de la pestaña solo se busca el "a N paradas" del aviso: con el autobús a menos de ${ROUTE_SCAN_MAX_MINUTES} min, hasta donde puede estar, y parando en la primera parada que lo tenga encima.`,
    ],
    ...(PUNCTUALITY_ENABLED
      ? [[
        'Puntualidad',
        seconds(FRESHNESS.monitor),
        `Solo dentro de la franja del control. Con un autobús ya entrando se aprieta a ${seconds(
          FRESHNESS.focused,
        )}; fuera de la franja no se consulta nada.`,
      ] as [string, string, string]]
      : []),
  ]

  return `
    <section class="set-sub">
      <h3 class="set-sub-title">Frecuencias de actualización</h3>
      <p class="set-sub-lead">Cada cuánto se pide cada cosa, y con qué condición</p>
      <div class="set-sub-body">
        <div class="rule-list">
          ${rows
            .map(
              ([title, rate, condition]) => `
                <div class="rule-item">
                  <div class="rule-head">
                    <strong>${esc(title)}</strong>
                    <span class="pill">${esc(rate)}</span>
                  </div>
                  <span class="rule-when">${esc(condition)}</span>
                </div>
              `,
            )
            .join('')}
        </div>

        <dl class="kv">
          <dt>Entre peticiones</dt><dd>ráfaga corta y luego ${(MIN_REQUEST_SPACING_MS / 1000).toFixed(0)} s</dd>
          <dt>Lo que estás mirando</dt><dd>tiene consulta reservada: no hace cola</dd>
          <dt>Revisión del plan</dt><dd>cada segundo</dd>
          <dt>Lote automático</dt><dd>como mucho uno cada ${Math.round(AUTO_CYCLE_MS / 1000)} s</dd>
          <dt>“Al día” en pantalla</dt><dd>dato de hace menos de 40 s</dd>
          <dt>App en segundo plano</dt><dd>${PUNCTUALITY_ENABLED ? 'solo siguen el aviso activo y la puntualidad en franja' : 'solo sigue el aviso activo'}</dd>
        </dl>

        <p class="text-tiny">
          Una parada solo se vuelve a pedir cuando su dato pasa del tiempo indicado, así que esos
          segundos son un máximo, no un reloj: si la cola está ocupada por algo más urgente, se
          espera. Lo que nunca ocurre es que dos consultas salgan a la vez.
        </p>
      </div>
    </section>
  `
}

/**
 * Cómo funcionan las funciones de seguimiento, en esquema.
 *
 * Los límites (dos por modalidad, dos activas) se notan al chocar con ellos, y
 * sin explicarlos en alguna parte la ventana que pide sustituir una función
 * parece un fallo en vez de una regla.
 */
function renderTrackingRulesCard(): string {
  return `
    <section class="set-sub">
      <h3 class="set-sub-title">Seguimiento</h3>
      <p class="set-sub-lead">Cuántas funciones puedes tener y cuántas trabajan a la vez</p>
      <div class="set-sub-body">
        <label class="field">
          <span>Autobuses por aviso</span>
          <select class="select" data-action="pick-bus-target">
            ${Array.from({ length: TRACKING_BUS_TARGET_MAX }, (_, index) => index + 1)
              .map(
                (value) =>
                  `<option value="${value}" ${value === trackingBusTarget() ? 'selected' : ''}>${
                    value === 1 ? 'Solo el próximo' : `${value} autobuses seguidos`
                  }</option>`,
              )
              .join('')}
          </select>
        </label>
        <p class="text-tiny">
          El aviso termina solo cuando ha visto pasar esa cantidad. Los avisos ya creados
          siguen con el número que haya elegido aquí.
        </p>

        <dl class="kv">
          <dt>Avisos a la vez</dt><dd>${MAX_TRACKING_JOBS}</dd>
          <dt>Al crear otro</dt><dd>sustituye al que hubiera</dd>
          <dt>Botón saltar</dt><dd>pasa a seguir al siguiente autobús de la línea</dd>
          <dt>Fuera de la pestaña Seguir</dt><dd>sigue avisando, sin dibujar el recorrido</dd>
          ${PUNCTUALITY_ENABLED ? '<dt>Midiendo puntualidad</dt><dd>sigue avisando, sin rastrear por dónde viene</dd>' : ''}
        </dl>

        <p class="text-tiny">
          Un aviso hace las dos cosas que antes estaban separadas: la notificación con los minutos
          que faltan y el recorrido parada a parada con el autobús situado en una de ellas. Para lo
          segundo hace falta saber por qué sentido viene, y la fuente del operador nunca lo dice: cuando
          por tu parada pasa la línea en los dos sentidos, se pregunta al crear el aviso. Por el
          resto de paradas pasa uno solo y no hay nada que elegir.
        </p>

        ${renderSettingRow(
          'vibrate',
          'Vibración al acercarse',
          `Tres toques cortos cuando faltan ${TRACKING_WARN_MINUTES} minutos, una sola vez por autobús.`,
          state.settings.vibrateOnApproach,
          'toggle-vibration',
        )}
      </div>
    </section>
  `
}

/**
 * Funciones en pruebas.
 *
 * Van en su propia tarjeta y no mezcladas con los ajustes de siempre: encender
 * algo experimental tiene que ser una decisión consciente, y apagarlo tiene que
 * ser fácil de encontrar cuando estorbe.
 */
function renderExperimentalCard(): string {
  return `
    <section class="set-sub">
      <h3 class="set-sub-title">Experimental</h3>
      <p class="set-sub-lead">En pruebas: puede cambiar o desaparecer</p>
      <div class="set-sub-body">
        ${renderSettingRow(
          'bus',
          'Funciones avanzadas',
          'Retraso, hora programada, distancia y velocidad en cada llegada, y autobuses en directo con el recorrido oficial en el mapa. Usa datos extra de la web del operador; apagado no consulta nada.',
          state.settings.advancedFeatures,
          'toggle-advanced',
        )}
        ${
          ROUTE_PLANNER_ENABLED
            ? `${renderSettingRow(
                'map',
                'Cómo llegar',
                'Cálculo de rutas en autobús entre dos puntos, dentro de la pestaña Info. Apagado no consume nada.',
                state.settings.experimentalMaps,
                'toggle-maps',
              )}
        <p class="text-tiny">
          Las rutas se calculan con el recorrido publicado de las líneas, así que los minutos son
          estimaciones y no horarios en firme. No consulta los tiempos de llegada en tiempo real:
          esa cola es para los seguimientos de próximo bus. El otro apartado de Info, los horarios
          de cada línea, no depende de este interruptor: sale del horario del operador que ya viaja
          dentro de la aplicación.
        </p>`
            : ''
        }
      </div>
    </section>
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

function renderPermissionRow(title: string, description: string, granted: string, action: string): string {
  const pill =
    granted === 'granted'
      ? '<span class="pill is-ok">Concedido</span>'
      : granted === 'denied'
        ? '<span class="pill is-error">Denegado</span>'
        : '<span class="pill is-warn">Pendiente</span>'

  return `
    <div class="perm-row">
      <div class="perm-copy">
        <strong>${esc(title)}</strong>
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

    <label class="field">
      <span>Línea</span>
      <select class="select" data-action="draft-line" data-stop="${esc(stopId)}">
        ${lines
          .map(
            (line) =>
              `<option value="${esc(line.lineId)}" ${line.lineId === selectedLineId ? 'selected' : ''}>${esc(
                line.name,
              )}</option>`,
          )
          .join('')}
      </select>
    </label>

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
      <label class="field">
        <span>Sentido</span>
        <select class="select" data-action="draft-direction">
          ${(purpose === 'tracking' ? trackingDirectionOptions(stopId, selectedLineId) : directions)
            .map(
              (direction) =>
                `<option value="${esc(direction.key)}" ${
                  direction.key === state.draft.directionKey ? 'selected' : ''
                }>${esc(directionLabel(direction))}</option>`,
            )
            .join('')}
          ${
            purpose === 'monitor'
              ? `<option value="" ${state.draft.directionKey ? '' : 'selected'}>Todos los sentidos</option>`
              : ''
          }
        </select>
      </label>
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
      <label class="field">
        <span>Autobús</span>
        <select class="select" data-action="draft-skip">
          ${[0, 1]
            .map(
              (skip) => `<option value="${skip}" ${state.draft.skip === skip ? 'selected' : ''}>${esc(
                `${skip + 1}º autobús disponible · ${draftBusEta(stopId, selectedLineId, skip)}`,
              )}</option>`,
            )
            .join('')}
        </select>
      </label>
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

