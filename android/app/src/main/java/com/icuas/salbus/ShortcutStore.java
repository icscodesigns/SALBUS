package com.icuas.salbus;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Datos del widget de accesos directos, donde el lanzador pueda leerlos.
 *
 * Dos cosas distintas:
 *
 *  - Las OPCIONES: las paradas guardadas con sus lineas y sentidos. Viven en la
 *    WebView (favoritas en localStorage, red oficial en la parte web), asi que
 *    la app deja aqui una copia cada vez que cambian ({@link WidgetPlugin#sync}).
 *    El selector del widget elige SOLO entre ellas.
 *
 *  - Los ACCESOS de cada widget colocado: hueco a hueco, que parada, linea y
 *    sentido lleva. Son del widget, no de la app: quitar una parada guardada no
 *    borra el acceso ya creado.
 */
final class ShortcutStore {

    private static final String PREFS = "salbus.widget";
    private static final String KEY_OPTIONS = "options";
    private static final String KEY_SLOTS = "slots.";

    /** Huecos como maximo en el widget mas ancho (4 celdas). */
    static final int MAX_SLOTS = 4;

    private ShortcutStore() {
    }

    /** Un sentido de una linea en una parada. */
    static final class Direction {
        final String key;
        final String destination;

        Direction(String key, String destination) {
            this.key = key;
            this.destination = destination;
        }
    }

    /** Una linea que para en una parada guardada. */
    static final class Line {
        final String id;
        final String color;
        final List<Direction> directions = new ArrayList<>();

        Line(String id, String color) {
            this.id = id;
            this.color = color;
        }
    }

    /** Una parada guardada, con el nombre que se ve en la app. */
    static final class Stop {
        final String id;
        final String label;
        final List<Line> lines = new ArrayList<>();

        Stop(String id, String label) {
            this.id = id;
            this.label = label;
        }
    }

    /** Un acceso directo ya colocado en un hueco. */
    static final class Shortcut {
        final String stopId;
        final String stopLabel;
        final String lineId;
        final String color;
        final String directionKey;
        final String destination;

        Shortcut(String stopId, String stopLabel, String lineId, String color, String directionKey, String destination) {
            this.stopId = stopId;
            this.stopLabel = stopLabel;
            this.lineId = lineId;
            this.color = color;
            this.directionKey = directionKey;
            this.destination = destination;
        }

        JSONObject toJson() throws Exception {
            JSONObject item = new JSONObject();
            item.put("stopId", stopId);
            item.put("stopLabel", stopLabel);
            item.put("lineId", lineId);
            item.put("color", color);
            item.put("directionKey", directionKey);
            item.put("destination", destination);
            return item;
        }

        static Shortcut fromJson(JSONObject item) {
            if (item == null || item.optString("stopId", "").isEmpty() || item.optString("lineId", "").isEmpty()) {
                return null;
            }
            return new Shortcut(
                item.optString("stopId"),
                item.optString("stopLabel", item.optString("stopId")),
                item.optString("lineId"),
                item.optString("color", "#0D47C8"),
                item.optString("directionKey", ""),
                item.optString("destination", "")
            );
        }
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Sustituye la copia entera de las opciones (JSON tal como llega de la web). */
    static void writeOptions(Context context, JSONArray stops) {
        prefs(context).edit().putString(KEY_OPTIONS, stops.toString()).apply();
    }

    static List<Stop> readOptions(Context context) {
        List<Stop> stops = new ArrayList<>();
        try {
            JSONArray array = new JSONArray(prefs(context).getString(KEY_OPTIONS, "[]"));
            for (int i = 0; i < array.length(); i++) {
                JSONObject item = array.optJSONObject(i);
                if (item == null || item.optString("id", "").isEmpty()) {
                    continue;
                }
                Stop stop = new Stop(item.optString("id"), item.optString("label", item.optString("id")));
                JSONArray lines = item.optJSONArray("lines");
                for (int j = 0; lines != null && j < lines.length(); j++) {
                    JSONObject rawLine = lines.optJSONObject(j);
                    if (rawLine == null || rawLine.optString("id", "").isEmpty()) {
                        continue;
                    }
                    Line line = new Line(rawLine.optString("id"), rawLine.optString("color", "#0D47C8"));
                    JSONArray directions = rawLine.optJSONArray("directions");
                    for (int k = 0; directions != null && k < directions.length(); k++) {
                        JSONObject rawDirection = directions.optJSONObject(k);
                        if (rawDirection != null) {
                            line.directions.add(new Direction(
                                rawDirection.optString("key", ""),
                                rawDirection.optString("destination", "")
                            ));
                        }
                    }
                    if (line.directions.isEmpty()) {
                        line.directions.add(new Direction("", ""));
                    }
                    stop.lines.add(line);
                }
                stops.add(stop);
            }
        } catch (Exception ignored) {
            // Copia ilegible: el selector dice que no hay paradas y lleva a la app.
        }
        return stops;
    }

    /** Los huecos de un widget, siempre MAX_SLOTS posiciones (null = libre). */
    static Shortcut[] readSlots(Context context, int widgetId) {
        Shortcut[] slots = new Shortcut[MAX_SLOTS];
        try {
            JSONArray array = new JSONArray(prefs(context).getString(KEY_SLOTS + widgetId, "[]"));
            for (int i = 0; i < array.length() && i < MAX_SLOTS; i++) {
                slots[i] = Shortcut.fromJson(array.optJSONObject(i));
            }
        } catch (Exception ignored) {
            // Huecos ilegibles: el widget sale vacio y se vuelve a rellenar.
        }
        return slots;
    }

    static void writeSlot(Context context, int widgetId, int slot, Shortcut shortcut) {
        Shortcut[] slots = readSlots(context, widgetId);
        if (slot < 0 || slot >= MAX_SLOTS) {
            return;
        }
        slots[slot] = shortcut;

        JSONArray array = new JSONArray();
        for (Shortcut item : slots) {
            try {
                array.put(item == null ? JSONObject.NULL : item.toJson());
            } catch (Exception error) {
                array.put(JSONObject.NULL);
            }
        }
        prefs(context).edit().putString(KEY_SLOTS + widgetId, array.toString()).apply();
    }

    static void deleteWidget(Context context, int widgetId) {
        prefs(context).edit().remove(KEY_SLOTS + widgetId).apply();
    }
}
