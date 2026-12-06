package com.icuas.salbus;

import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.List;

/**
 * Selector del widget de accesos directos.
 *
 * Se abre de dos formas:
 *  - Tocando «Anadir» en un hueco libre (trae EXTRA_SLOT): parada > linea y
 *    sentido, y el hueco queda relleno.
 *  - Al colocar el widget o con mantener pulsado > Personalizar (sin hueco):
 *    lista de huecos para cambiar o quitar cualquiera.
 *
 * Solo ofrece paradas guardadas en la app: es la copia que deja
 * {@link WidgetPlugin#sync} en {@link ShortcutStore}.
 */
public class ShortcutPickerActivity extends Activity {

    static final String EXTRA_SLOT = "com.icuas.salbus.WIDGET_SLOT";

    private int widgetId = AppWidgetManager.INVALID_APPWIDGET_ID;
    /** Hueco pedido desde el widget; -1 si se abrio la lista de huecos. */
    private int fixedSlot = -1;
    private boolean dark;

    private int ink;
    private int inkSoft;
    private int surface;
    private int row;
    private int brand;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        dark = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;

        super.onCreate(savedInstanceState);

        ink = dark ? 0xFFEAF0FB : 0xFF0F1B33;
        inkSoft = dark ? 0xFFA9B7D4 : 0xFF5A6A8A;
        surface = dark ? 0xFF141C30 : 0xFFFFFFFF;
        row = dark ? 0xFF1C2540 : 0xFFF1F5FD;
        brand = dark ? 0xFF4D8BFF : 0xFF0D47C8;

        Bundle extras = getIntent().getExtras();
        if (extras != null) {
            widgetId = extras.getInt(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID);
            fixedSlot = extras.getInt(EXTRA_SLOT, -1);
        }

        if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
            finish();
            return;
        }

        // Al colocarlo, el lanzador quita el widget si la configuracion se
        // cancela. Aqui es opcional (los huecos se rellenan desde el propio
        // widget), asi que el widget se queda pase lo que pase.
        Intent result = new Intent();
        result.putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId);
        setResult(RESULT_OK, result);

        if (fixedSlot >= 0) {
            showStops(fixedSlot);
        } else {
            showSlots();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        ShortcutWidget.render(this, AppWidgetManager.getInstance(this), widgetId);
    }

    /* ---------------------------------------------------------------- */

    private void showSlots() {
        LinearLayout list = frame("Accesos directos", "Toca un hueco para elegir su parada y línea.");
        ShortcutStore.Shortcut[] slots = ShortcutStore.readSlots(this, widgetId);

        for (int index = 0; index < ShortcutStore.MAX_SLOTS; index++) {
            final int slot = index;
            ShortcutStore.Shortcut shortcut = slots[index];
            if (shortcut == null) {
                list.addView(option(null, "#" + (index + 1), "Hueco " + (index + 1) + " · libre", "Añadir un acceso",
                    v -> showStops(slot)));
            } else {
                list.addView(option(shortcut.color, shortcut.lineId, shortcut.stopLabel,
                    destinationText(shortcut.destination, shortcut.lineId), v -> showStops(slot)));
            }
        }

        list.addView(note("Los huecos que no quepan en el ancho del widget se guardan para cuando lo estires."));
        list.addView(button("Listo", true, v -> finish()));
    }

    private void showStops(int slot) {
        List<ShortcutStore.Stop> stops = ShortcutStore.readOptions(this);
        ShortcutStore.Shortcut current = ShortcutStore.readSlots(this, widgetId)[slot];
        LinearLayout list = frame("Elige una parada", "Tus paradas guardadas en SALBUS.");

        if (stops.isEmpty()) {
            list.addView(note("Todavía no tienes paradas guardadas. Guárdalas en SALBUS y aparecerán aquí."));
            list.addView(button("Abrir SALBUS", true, v -> {
                Intent open = new Intent(this, MainActivity.class);
                open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(open);
                finish();
            }));
        }

        for (ShortcutStore.Stop stop : stops) {
            list.addView(option(null, stop.id, stop.label,
                stop.lines.size() == 1 ? "1 línea" : stop.lines.size() + " líneas",
                v -> showLines(slot, stop)));
        }

        if (current != null) {
            list.addView(button("Quitar este acceso", false, v -> {
                ShortcutStore.writeSlot(this, widgetId, slot, null);
                back();
            }));
        }
        list.addView(button(fixedSlot >= 0 ? "Cancelar" : "Volver", false, v -> back()));
    }

    private void showLines(int slot, ShortcutStore.Stop stop) {
        LinearLayout list = frame(stop.label, "Elige la línea y el sentido que quieres seguir.");

        if (stop.lines.isEmpty()) {
            list.addView(note("Ninguna línea pasa ahora por esta parada."));
        }

        for (ShortcutStore.Line line : stop.lines) {
            for (ShortcutStore.Direction direction : line.directions) {
                list.addView(option(line.color, line.id, "Línea " + line.id,
                    destinationText(direction.destination, line.id), v -> {
                        ShortcutStore.writeSlot(this, widgetId, slot, new ShortcutStore.Shortcut(
                            stop.id, stop.label, line.id, line.color, direction.key, direction.destination));
                        back();
                    }));
            }
        }

        list.addView(button("Volver", false, v -> showStops(slot)));
    }

    /** Desde un hueco del widget se cierra; desde la lista de huecos se vuelve a ella. */
    private void back() {
        if (fixedSlot >= 0) {
            finish();
        } else {
            showSlots();
        }
    }

    private static String destinationText(String destination, String lineId) {
        if (destination == null || destination.isEmpty()) {
            return "Línea " + lineId;
        }
        if ("Circular".equals(destination) || destination.startsWith("Hacia ")) {
            return destination;
        }
        return "Hacia " + destination;
    }

    /* ---------------------------------------------------------------- */

    private int dp(float value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    private GradientDrawable rounded(int color, float radiusDp) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(radiusDp));
        return shape;
    }

    /** Caja del dialogo con titulo y subtitulo; devuelve la lista donde van las filas. */
    private LinearLayout frame(String title, String subtitle) {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(20), dp(20), dp(20), dp(14));
        root.setBackground(rounded(surface, 24));
        root.setMinimumWidth(dp(300));

        TextView heading = new TextView(this);
        heading.setText(title);
        heading.setTextColor(ink);
        heading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 19);
        heading.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(heading);

        TextView sub = new TextView(this);
        sub.setText(subtitle);
        sub.setTextColor(inkSoft);
        sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        sub.setPadding(0, dp(4), 0, dp(12));
        root.addView(sub);

        ScrollView scroll = new ScrollView(this);
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(list);
        root.addView(scroll, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        setContentView(root);
        if (getWindow() != null) {
            getWindow().setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(Color.TRANSPARENT));
        }
        return list;
    }

    /** Fila tocable: insignia (del color de la linea, o neutra), titulo y detalle. */
    private View option(String color, String badge, String title, String detail, View.OnClickListener onClick) {
        LinearLayout item = new LinearLayout(this);
        item.setOrientation(LinearLayout.HORIZONTAL);
        item.setGravity(Gravity.CENTER_VERTICAL);
        item.setPadding(dp(10), dp(10), dp(12), dp(10));
        item.setBackground(rounded(row, 16));
        item.setClickable(true);
        item.setFocusable(true);
        item.setOnClickListener(onClick);

        TextView chip = new TextView(this);
        chip.setText(badge);
        chip.setGravity(Gravity.CENTER);
        chip.setTypeface(Typeface.DEFAULT_BOLD);
        chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, badge.length() > 3 ? 11 : 14);
        int chipColor;
        if (color != null) {
            try {
                chipColor = Color.parseColor(color);
            } catch (Exception error) {
                chipColor = brand;
            }
            chip.setTextColor(ShortcutWidget.readableInk(chipColor));
        } else {
            chipColor = dark ? 0xFF1B2C55 : 0xFFE6EFFF;
            chip.setTextColor(brand);
        }
        chip.setBackground(rounded(chipColor, 12));
        item.addView(chip, new LinearLayout.LayoutParams(dp(44), dp(40)));

        LinearLayout texts = new LinearLayout(this);
        texts.setOrientation(LinearLayout.VERTICAL);
        texts.setPadding(dp(12), 0, 0, 0);

        TextView main = new TextView(this);
        main.setText(title);
        main.setTextColor(ink);
        main.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        main.setTypeface(Typeface.DEFAULT_BOLD);
        main.setMaxLines(2);
        texts.addView(main);

        TextView sub = new TextView(this);
        sub.setText(detail);
        sub.setTextColor(inkSoft);
        sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        sub.setMaxLines(1);
        texts.addView(sub);

        item.addView(texts, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.bottomMargin = dp(8);
        item.setLayoutParams(params);
        return item;
    }

    private View note(String text) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextColor(inkSoft);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        view.setPadding(dp(2), dp(4), dp(2), dp(10));
        return view;
    }

    private View button(String label, boolean primary, View.OnClickListener onClick) {
        TextView view = new TextView(this);
        view.setText(label);
        view.setGravity(Gravity.CENTER);
        view.setTypeface(Typeface.DEFAULT_BOLD);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        view.setTextColor(primary ? Color.WHITE : brand);
        view.setBackground(rounded(primary ? brand : Color.TRANSPARENT, 14));
        view.setPadding(dp(12), dp(12), dp(12), dp(12));
        view.setClickable(true);
        view.setFocusable(true);
        view.setOnClickListener(onClick);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(4);
        view.setLayoutParams(params);
        return view;
    }
}
