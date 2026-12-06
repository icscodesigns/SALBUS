import { Capacitor, registerPlugin } from '@capacitor/core'

/**
 * Widget de accesos directos parada > línea de la pantalla de inicio.
 *
 * El widget lo dibuja Android, fuera de la WebView: no puede leer ni las
 * paradas guardadas (localStorage) ni la red oficial. Este módulo cubre esa
 * distancia en los dos sentidos:
 *
 *   - `syncWidgetOptions` le baja las paradas guardadas con sus líneas y
 *     sentidos, que es entre lo que su selector deja elegir.
 *
 *   - `takeWidgetShortcut` recoge el acceso que se acaba de tocar, para empezar
 *     a seguir ese autobús.
 *
 * Fuera de Android todo es inocuo: en el navegador no hay widgets.
 */

export interface WidgetDirectionOption {
  key: string
  destination: string
}

export interface WidgetLineOption {
  id: string
  color: string
  directions: WidgetDirectionOption[]
}

export interface WidgetStopOption {
  id: string
  /** Lo que se lee en la app: el alias si lo tiene, si no el nombre oficial. */
  label: string
  lines: WidgetLineOption[]
}

export interface WidgetShortcut {
  stopId: string
  lineId: string
  directionKey: string
}

interface WidgetPlugin {
  sync(options: { stops: WidgetStopOption[] }): Promise<void>
  pendingShortcut(): Promise<{ shortcut: WidgetShortcut | null }>
  addListener(event: 'openShortcut', handler: () => void): Promise<{ remove: () => Promise<void> }>
}

const Widget = registerPlugin<WidgetPlugin>('Widget')

/** Huecos del widget más ancho; el mismo número vive en `ShortcutStore.MAX_SLOTS`. */
export const WIDGET_MAX_SLOTS = 4

function supported(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
}

/** Baja al widget las paradas guardadas, con sus líneas y sentidos. */
export async function syncWidgetOptions(stops: WidgetStopOption[]): Promise<void> {
  if (!supported()) {
    return
  }

  try {
    await Widget.sync({ stops })
  } catch {
    // Es una copia de conveniencia: que falle no puede impedir guardar una parada.
  }
}

/** El acceso tocado en el widget, si hay alguno sin atender. Se lee una sola vez. */
export async function takeWidgetShortcut(): Promise<WidgetShortcut | null> {
  if (!supported()) {
    return null
  }

  try {
    const { shortcut } = await Widget.pendingShortcut()
    return shortcut && shortcut.stopId && shortcut.lineId ? shortcut : null
  } catch {
    return null
  }
}

/**
 * Avisa de un toque en el widget con la app ya delante. No trae el acceso: quien
 * lo lee es siempre `takeWidgetShortcut`, que además lo olvida.
 */
export async function onWidgetShortcutTap(handler: () => void): Promise<void> {
  if (!supported()) {
    return
  }

  try {
    await Widget.addListener('openShortcut', () => handler())
  } catch {
    // Sin el oyente queda la consulta al volver a primer plano.
  }
}
