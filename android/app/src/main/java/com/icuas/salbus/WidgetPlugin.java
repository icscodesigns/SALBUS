package com.icuas.salbus;

import android.content.Intent;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;

/**
 * Puente entre la interfaz web y {@link ShortcutWidget}.
 *
 *  - {@code sync} baja las paradas guardadas con sus lineas y sentidos: es lo
 *    unico entre lo que el selector del widget deja elegir.
 *
 *  - {@code pendingShortcut} sube el acceso que se acaba de tocar, para que la
 *    web empiece a seguir ese autobus. Se PREGUNTA en vez de emitirse porque el
 *    toque suele traer la app desde cero, antes de que la pagina tenga oyentes;
 *    el evento {@code openShortcut} solo cubre el caso de la app ya delante.
 */
@CapacitorPlugin(name = "Widget")
public class WidgetPlugin extends Plugin {

    /** Acceso tocado que la web aun no ha recogido (estatico: sobrevive a giros y arranques en frio). */
    private static volatile JSObject pending = null;

    @Override
    public void load() {
        if (getActivity() != null) {
            capture(getActivity().getIntent());
        }
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (capture(intent)) {
            notifyListeners("openShortcut", new JSObject());
        }
    }

    /** Guarda el acceso del intent y borra sus extras para no atenderlo dos veces. */
    private boolean capture(Intent intent) {
        if (intent == null || !ShortcutWidget.ACTION_OPEN_SHORTCUT.equals(intent.getAction())) {
            return false;
        }

        String stopId = intent.getStringExtra(ShortcutWidget.EXTRA_STOP_ID);
        String lineId = intent.getStringExtra(ShortcutWidget.EXTRA_LINE_ID);
        String directionKey = intent.getStringExtra(ShortcutWidget.EXTRA_DIRECTION_KEY);
        intent.removeExtra(ShortcutWidget.EXTRA_STOP_ID);
        intent.removeExtra(ShortcutWidget.EXTRA_LINE_ID);
        intent.removeExtra(ShortcutWidget.EXTRA_DIRECTION_KEY);

        if (stopId == null || stopId.isEmpty() || lineId == null || lineId.isEmpty()) {
            return false;
        }

        JSObject shortcut = new JSObject();
        shortcut.put("stopId", stopId);
        shortcut.put("lineId", lineId);
        shortcut.put("directionKey", directionKey == null ? "" : directionKey);
        pending = shortcut;
        return true;
    }

    /** Entrega el acceso tocado Y lo olvida: se lee una sola vez. */
    @PluginMethod
    public void pendingShortcut(PluginCall call) {
        if (pending == null && getActivity() != null) {
            capture(getActivity().getIntent());
        }
        JSObject ret = new JSObject();
        ret.put("shortcut", pending);
        pending = null;
        call.resolve(ret);
    }

    /** Sustituye la lista de paradas que ofrece el selector y repinta los widgets. */
    @PluginMethod
    public void sync(PluginCall call) {
        JSArray incoming = call.getArray("stops");
        try {
            ShortcutStore.writeOptions(getContext(), incoming == null ? new JSONArray() : incoming);
            ShortcutWidget.renderAll(getContext());
        } catch (Exception error) {
            call.reject("No se pudo actualizar el widget: " + error.getMessage());
            return;
        }
        call.resolve();
    }
}
