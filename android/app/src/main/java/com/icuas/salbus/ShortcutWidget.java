package com.icuas.salbus;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.widget.RemoteViews;

/**
 * Widget de accesos directos parada > linea.
 *
 * Cada hueco es un acceso: tocarlo abre SALBUS, empieza a seguir el proximo
 * autobus de esa linea en esa parada, va a la pestana Seguir y lanza la
 * notificacion, igual que si se hubiera pedido desde la app. Un hueco libre
 * ensena «Anadir» y abre {@link ShortcutPickerActivity}, que elige entre las
 * paradas guardadas.
 *
 * CUANTOS HUECOS: uno por celda de ancho, de 2 (2x1) a 4 (4x1 o 4x2). Estirarlo
 * a lo alto solo agranda los botones.
 */
public class ShortcutWidget extends AppWidgetProvider {

    /** Diseno elegido para el widget: "A" botones de color, "B" pildoras oscuras. */
    static final String DESIGN = "A";

    static final String ACTION_OPEN_SHORTCUT = "com.icuas.salbus.WIDGET_OPEN_SHORTCUT";
    static final String EXTRA_STOP_ID = "com.icuas.salbus.WIDGET_STOP_ID";
    static final String EXTRA_LINE_ID = "com.icuas.salbus.WIDGET_LINE_ID";
    static final String EXTRA_DIRECTION_KEY = "com.icuas.salbus.WIDGET_DIRECTION_KEY";

    /** Menos huecos que esto no tiene sentido: el widget mas pequeno es 2x1. */
    static final int MIN_SLOTS = 2;

    /**
     * Ancho aproximado de una celda, en dp, con su margen. Con la rejilla
     * clasica (70n-30) y la de los Pixel (unos 90 dp por celda) sale una celda
     * por hueco en vertical.
     */
    static final int CELL_DP = 74;

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] widgetIds) {
        for (int widgetId : widgetIds) {
            render(context, manager, widgetId);
        }
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager, int widgetId, Bundle newOptions) {
        render(context, manager, widgetId);
    }

    @Override
    public void onDeleted(Context context, int[] widgetIds) {
        for (int widgetId : widgetIds) {
            ShortcutStore.deleteWidget(context, widgetId);
        }
    }

    /** Redibuja todos los widgets colocados (la app lo llama al cambiar sus paradas). */
    static void renderAll(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        if (manager == null) {
            return;
        }
        int[] widgetIds = manager.getAppWidgetIds(new ComponentName(context, ShortcutWidget.class));
        if (widgetIds == null) {
            return;
        }
        for (int widgetId : widgetIds) {
            render(context, manager, widgetId);
        }
    }

    /** Cuantos huecos caben en ese ancho: uno por celda, de 2 a 4. */
    static int slotsFor(int widthDp) {
        int cells = Math.round((widthDp + 30f) / CELL_DP);
        return Math.max(MIN_SLOTS, Math.min(ShortcutStore.MAX_SLOTS, cells));
    }

    static void render(Context context, AppWidgetManager manager, int widgetId) {
        boolean designB = "B".equals(DESIGN);
        RemoteViews views = new RemoteViews(
            context.getPackageName(),
            designB ? R.layout.widget_shortcuts_b : R.layout.widget_shortcuts_a
        );
        views.removeAllViews(R.id.widget_slots);

        ShortcutStore.Shortcut[] slots = ShortcutStore.readSlots(context, widgetId);

        // El nombre que se ve es el de la app AHORA: si la parada tiene un nombre
        // personalizado (o se renombra despues de crear el acceso), manda ese.
        java.util.Map<String, String> labels = new java.util.HashMap<>();
        for (ShortcutStore.Stop stop : ShortcutStore.readOptions(context)) {
            labels.put(stop.id, stop.label);
        }
        int count = slotsFor(widthDp(manager, widgetId));

        for (int index = 0; index < count; index++) {
            ShortcutStore.Shortcut shortcut = slots[index];
            RemoteViews slot;

            if (shortcut == null) {
                slot = new RemoteViews(
                    context.getPackageName(),
                    designB ? R.layout.widget_slot_add_b : R.layout.widget_slot_add_a
                );
                slot.setOnClickPendingIntent(R.id.slot, pickSlot(context, widgetId, index));
            } else {
                slot = new RemoteViews(
                    context.getPackageName(),
                    designB ? R.layout.widget_slot_b : R.layout.widget_slot_a
                );
                int color = parseColor(shortcut.color);
                int ink = readableInk(color);
                slot.setInt(R.id.slot_bg, "setColorFilter", color);
                slot.setTextViewText(R.id.slot_line, shortcut.lineId);
                slot.setTextColor(R.id.slot_line, ink);
                String stopLabel = labels.containsKey(shortcut.stopId) ? labels.get(shortcut.stopId) : shortcut.stopLabel;
                slot.setTextViewText(R.id.slot_stop, stopLabel);

                if (designB) {
                    slot.setTextViewText(R.id.slot_dest, shortcut.destination.isEmpty()
                        ? "Línea " + shortcut.lineId
                        : "Circular".equals(shortcut.destination) ? "Circular" : "→ " + shortcut.destination);
                } else {
                    slot.setTextColor(R.id.slot_stop, ink);
                    slot.setInt(R.id.slot_bell, "setColorFilter", ink);
                }

                slot.setContentDescription(R.id.slot,
                    "Seguir la línea " + shortcut.lineId + " en " + stopLabel);
                slot.setOnClickPendingIntent(R.id.slot, openShortcut(context, widgetId, index, shortcut));
            }

            views.addView(R.id.widget_slots, slot);
        }

        manager.updateAppWidget(widgetId, views);
    }

    private static int parseColor(String value) {
        try {
            return Color.parseColor(value);
        } catch (Exception error) {
            return Color.parseColor("#0D47C8");
        }
    }

    /** Blanco sobre colores oscuros y tinta oscura sobre los claros (amarillos, verdes lima). */
    static int readableInk(int color) {
        double r = Color.red(color) / 255.0;
        double g = Color.green(color) / 255.0;
        double b = Color.blue(color) / 255.0;
        double luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        return luminance > 0.62 ? Color.parseColor("#0F1B33") : Color.WHITE;
    }

    private static int widthDp(AppWidgetManager manager, int widgetId) {
        try {
            Bundle options = manager.getAppWidgetOptions(widgetId);
            int value = options == null ? 0 : options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0);
            return value > 0 ? value : 110;
        } catch (Exception error) {
            return 110;
        }
    }

    private static int immutable() {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return flags;
    }

    /**
     * Abre SALBUS con el acceso pulsado. requestCode distinto por hueco y por
     * widget: los extras no cuentan para distinguir dos PendingIntent, y sin
     * esto todos los huecos abririan el primero.
     */
    private static PendingIntent openShortcut(Context context, int widgetId, int slot, ShortcutStore.Shortcut shortcut) {
        Intent intent = new Intent(context, MainActivity.class);
        intent.setAction(ACTION_OPEN_SHORTCUT);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        intent.putExtra(EXTRA_STOP_ID, shortcut.stopId);
        intent.putExtra(EXTRA_LINE_ID, shortcut.lineId);
        intent.putExtra(EXTRA_DIRECTION_KEY, shortcut.directionKey);
        return PendingIntent.getActivity(context, widgetId * 20 + slot, intent, immutable());
    }

    /** Abre el selector para rellenar un hueco libre. */
    private static PendingIntent pickSlot(Context context, int widgetId, int slot) {
        Intent intent = new Intent(context, ShortcutPickerActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        intent.putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId);
        intent.putExtra(ShortcutPickerActivity.EXTRA_SLOT, slot);
        return PendingIntent.getActivity(context, widgetId * 20 + 10 + slot, intent, immutable());
    }
}
