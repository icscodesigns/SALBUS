package com.icuas.salbus;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.text.ParseException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Cliente de llegadas para el servicio en segundo plano.
 *
 * Replica la misma logica que `src/services/arrival-parser.ts`:
 *  - envia un User-Agent de navegador (sin el, la fuente responde 403),
 *  - lee el JSON de la API oficial y calcula los minutos desde la hora prevista,
 *  - descarta la fila repetida que las cabeceras publican por cada sentido,
 *  - distingue "sin servicio" de un error de red, y el muro de verificacion de
 *    Cloudflare de un rechazo de verdad,
 *  - reintenta UNA vez, tras una pausa, ante un fallo de red o un 5xx de
 *    pasarela (nunca ante un 429, un 403 ni el muro: ahi insistir empeora),
 *  - descarta filas con la hora absurda (demasiado lejos o ya pasada), igual
 *    que la web.
 *
 * `fetch` bloquea (red y pausa del reintento): solo se llama desde el hilo de
 * fondo del servicio (`Cycle.get` en `BusTrackingService`).
 *
 * LA FUENTE CAMBIO: hasta 2026 esto raspaba el HTML de `/tiempos-de-llegada/`.
 * El sitio se rehizo en Next.js y ese HTML ya no trae llegadas.
 */
final class ArrivalsClient {

    static final int STATUS_OK = 0;
    static final int STATUS_EMPTY = 1;
    static final int STATUS_THROTTLED = 2;
    static final int STATUS_ERROR = 3;

    private static final String BASE_URL = "https://salamancadetransportes.com/api/siri/arrivals";

    private static final String USER_AGENT =
        "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) "
            + "Chrome/120.0.0.0 Mobile Safari/537.36";

    /** Pausa antes del unico reintento ante un fallo de red o un 5xx. */
    private static final long RETRY_DELAY_MS = 1500;

    /** Una respuesta mayor que esto no es la de la API: se descarta sin leerla entera. */
    private static final int MAX_BODY_BYTES = 2 * 1024 * 1024;

    /** Hora prevista a mas de esto en el futuro: dato absurdo (igual que la web). */
    private static final long MAX_FUTURE_MS = 6L * 60 * 60_000;

    /** Hora prevista pasada hace mas de esto: dato absurdo (igual que la web). */
    private static final long MAX_PAST_MS = 30L * 60_000;

    /** Las fuentes sin huso hablan en hora de Salamanca, no en la del dispositivo. */
    private static final String SOURCE_TIME_ZONE = "Europe/Madrid";

    /**
     * "2026-09-19T12:00", "2026-09-19T12:00:00", "2026-09-19T12:00:00.123456",
     * con huso opcional: "Z", "+02:00", "+0200" o "+02". Acepta espacio en vez
     * de "T" y coma como separador de fracciones.
     */
    private static final Pattern INSTANT_PATTERN = Pattern.compile(
        "^(\\d{4}-\\d{2}-\\d{2})[T ](\\d{2}):(\\d{2})(?::(\\d{2}))?(?:[.,](\\d+))?\\s*"
            + "(Z|[+-]\\d{2}(?::?\\d{2})?)?$");

    /** Codigo de linea razonable ("4", "N1", "C-2"); el mismo filtro que la web. */
    private static final Pattern LINE_CODE_PATTERN =
        Pattern.compile("^[\\p{L}\\p{N}][\\p{L}\\p{N} ._/-]{0,7}$");

    /** Mismo umbral que la web: por debajo de esto el autobus esta entrando. */
    private static final int ARRIVING_DISTANCE_METERS = 200;

    /**
     * Y ademas dentro de este minuto. La distancia sola no basta: en una
     * cabecera el autobus que acaba de llegar esta a veinte metros pero no sale
     * hasta dentro de nueve minutos.
     */
    private static final int ARRIVING_MAX_MINUTES = 1;

    private ArrivalsClient() {
    }

    static final class Arrival {
        final String lineId;
        final int minutes;
        final boolean arriving;
        /** Metros que le faltan al autobús hasta la parada; -1 si no se sabe. */
        final int distanceMeters;
        /** Velocidad del autobús en km/h; -1 si no se sabe. */
        final int speedKmh;
        /** Numero de vehiculo que da la fuente; vacio si no lo da. */
        final String vehicleId;

        Arrival(String lineId, int minutes, boolean arriving) {
            this(lineId, minutes, arriving, -1, -1, "");
        }

        Arrival(String lineId, int minutes, boolean arriving, int distanceMeters, int speedKmh) {
            this(lineId, minutes, arriving, distanceMeters, speedKmh, "");
        }

        Arrival(String lineId, int minutes, boolean arriving, int distanceMeters, int speedKmh, String vehicleId) {
            this.lineId = lineId;
            this.minutes = minutes;
            this.arriving = arriving;
            this.distanceMeters = distanceMeters;
            this.speedKmh = speedKmh;
            this.vehicleId = vehicleId == null ? "" : vehicleId;
        }
    }

    static final class Result {
        final int status;
        final List<Arrival> arrivals = new ArrayList<>();

        /** Error que merece un reintento (red, 5xx de pasarela). Solo lo usa `fetch`. */
        boolean retryable = false;

        Result(int status) {
            this.status = status;
        }

        Arrival findLine(String lineId) {
            Arrival best = null;
            for (Arrival arrival : arrivals) {
                if (!arrival.lineId.equals(lineId)) {
                    continue;
                }
                if (best == null || arrival.minutes < best.minutes) {
                    best = arrival;
                }
            }
            return best;
        }

        /**
         * El autobus numero {@code index} de la linea, contando desde cero y en
         * orden de llegada: 0 es el proximo, 1 el que viene detras. {@code null}
         * si la fuente no publica tantos.
         */
        Arrival findLine(String lineId, int index) {
            if (index <= 0) {
                return findLine(lineId);
            }
            List<Arrival> line = lineArrivals(lineId);
            return index < line.size() ? line.get(index) : null;
        }

        /** Todos los autobuses de la linea, en orden de llegada. */
        List<Arrival> lineArrivals(String lineId) {
            List<Arrival> line = new ArrayList<>();
            for (Arrival arrival : arrivals) {
                if (arrival.lineId.equals(lineId)) {
                    line.add(arrival);
                }
            }
            java.util.Collections.sort(line, (left, right) -> Integer.compare(left.minutes, right.minutes));
            return line;
        }
    }

    /**
     * Consulta la parada. Ante un fallo de red (incluido el tiempo agotado) o un
     * 500/502/503/504 sin muro de Cloudflare reintenta una sola vez tras
     * {@link #RETRY_DELAY_MS}. Un 429, un 403 o el muro no se reintentan: es la
     * fuente pidiendo que se afloje el ritmo.
     */
    static Result fetch(String stopId) {
        Result result = fetchOnce(stopId);

        if (result.retryable) {
            try {
                Thread.sleep(RETRY_DELAY_MS);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                return result;
            }
            result = fetchOnce(stopId);
        }

        return result;
    }

    private static Result fetchOnce(String stopId) {
        HttpURLConnection connection = null;

        try {
            String url = BASE_URL + "?stop=" + URLEncoder.encode(stopId, "UTF-8");
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setRequestProperty("User-Agent", USER_AGENT);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Accept-Language", "es-ES,es;q=0.9");
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(12000);

            int code = connection.getResponseCode();

            if (code == 429) {
                return new Result(STATUS_THROTTLED);
            }

            String body = readBody(connection, code);

            // El muro de verificacion de Cloudflare llega como un 403 con una
            // pagina HTML. Es un limite de ritmo, no un rechazo: hay que
            // esperar y reintentar, no dar la parada por perdida.
            if (looksLikeChallenge(body)) {
                return new Result(STATUS_THROTTLED);
            }

            if (code != 200) {
                Result failed = new Result(STATUS_ERROR);
                failed.retryable = code == 500 || code == 502 || code == 503 || code == 504;
                return failed;
            }

            if (body == null) {
                // Respuesta enorme: no es la de la API.
                return new Result(STATUS_ERROR);
            }

            return parse(body, System.currentTimeMillis());
        } catch (IOException error) {
            // Sin red, DNS, conexion cortada, tiempo agotado: suele pasar solo.
            Result failed = new Result(STATUS_ERROR);
            failed.retryable = true;
            return failed;
        } catch (Exception error) {
            return new Result(STATUS_ERROR);
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    /**
     * Lee el cuerpo como mucho {@link #MAX_BODY_BYTES}. Devuelve null si lo
     * supera, para no cargar en memoria (ni colgarse con) una respuesta enorme.
     */
    private static String readBody(HttpURLConnection connection, int code) throws IOException {
        InputStream stream = code >= 400 ? connection.getErrorStream() : connection.getInputStream();

        if (stream == null) {
            return "";
        }

        try (InputStream input = stream) {
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) != -1) {
                if (body.size() + read > MAX_BODY_BYTES) {
                    return null;
                }
                body.write(buffer, 0, read);
            }
            return body.toString("UTF-8");
        }
    }

    static boolean looksLikeChallenge(String body) {
        return body != null
            && (body.contains("_cf_chl_opt")
                || body.contains("/cdn-cgi/challenge-platform")
                || body.contains("<title>Just a moment...</title>"));
    }

    static Result parse(String body, long observedAt) {
        JSONArray rows;

        try {
            JSONObject payload = new JSONObject(body);
            if (payload.optString("error", "").length() > 0) {
                return new Result(STATUS_ERROR);
            }
            rows = payload.optJSONArray("data");
        } catch (Exception error) {
            return new Result(STATUS_ERROR);
        }

        if (rows == null) {
            return new Result(STATUS_ERROR);
        }

        Result result = new Result(STATUS_OK);

        // Una cabecera publica el mismo vehiculo dos veces, una por sentido.
        // Si las dos caen en el mismo minuto son la misma expedicion.
        Set<String> seen = new HashSet<>();

        for (int index = 0; index < rows.length(); index += 1) {
            JSONObject row = rows.optJSONObject(index);
            if (row == null) {
                continue;
            }

            String lineId = row.optString("lineCode", "").trim();
            if (lineId.isEmpty() || !LINE_CODE_PATTERN.matcher(lineId).matches()) {
                continue;
            }

            long expectedAt = parseInstant(row.optString("expectedArrival", ""));
            if (expectedAt < 0) {
                expectedAt = parseInstant(row.optString("aimedArrival", ""));
            }
            if (expectedAt < 0) {
                continue;
            }

            // Datos absurdos: demasiado lejos en el futuro o ya pasados hace rato.
            if (expectedAt - observedAt > MAX_FUTURE_MS || observedAt - expectedAt > MAX_PAST_MS) {
                continue;
            }

            int minutes = (int) Math.max(0, Math.round((expectedAt - observedAt) / 60000.0));

            String vehicleId = row.optString("vehicleId", "").trim();
            String vehicle = vehicleId;
            if (vehicle.isEmpty()) {
                vehicle = row.optString("directionName", "");
            }
            if (!seen.add(lineId + "|" + vehicle + "|" + minutes)) {
                continue;
            }

            int distance = parseDistance(row.optString("distance", ""));
            boolean arriving = minutes <= 0
                || (distance >= 0 && distance <= ARRIVING_DISTANCE_METERS && minutes <= ARRIVING_MAX_MINUTES);

            result.arrivals.add(new Arrival(lineId, minutes, arriving, distance, speedToKmh(row.opt("speed")), vehicleId));
        }

        if (result.arrivals.isEmpty()) {
            return new Result(STATUS_EMPTY);
        }

        return result;
    }

    /** Velocidad más alta que se da por buena (igual que MAX_SPEED_KMH en la web). */
    private static final int MAX_SPEED_KMH = 130;

    /**
     * La fuente da la velocidad en m/s (número o texto, con punto o coma), lo
     * mismo que lee speedToKmh en arrival-parser.ts. Devuelve km/h redondeados,
     * o -1 si falta o no tiene sentido.
     */
    static int speedToKmh(Object value) {
        double metersPerSecond;
        if (value instanceof Number) {
            metersPerSecond = ((Number) value).doubleValue();
        } else if (value instanceof String && !((String) value).trim().isEmpty()) {
            try {
                metersPerSecond = Double.parseDouble(((String) value).trim().replace(',', '.'));
            } catch (NumberFormatException error) {
                return -1;
            }
        } else {
            return -1;
        }
        if (Double.isNaN(metersPerSecond) || Double.isInfinite(metersPerSecond) || metersPerSecond < 0) {
            return -1;
        }
        long kmh = Math.round(metersPerSecond * 3.6);
        return kmh > MAX_SPEED_KMH ? -1 : (int) kmh;
    }

    /** "1234 m" -> 1234. Devuelve -1 si no se entiende. */
    private static int parseDistance(String value) {
        if (value == null) {
            return -1;
        }

        // La fuente da la distancia en NEGATIVO cuando el autobus ya ha pasado
        // la parada y aun lo lista (medido en vivo: "-106"). Se conserva el
        // signo: el barrido lo necesita para saber que esa parada ya quedo atras.
        // Lo que ensena distancias (formatDistance) ya calla con negativos.
        StringBuilder digits = new StringBuilder();
        boolean negative = false;
        for (int index = 0; index < value.length(); index += 1) {
            char character = value.charAt(index);
            if (character >= '0' && character <= '9') {
                if (digits.length() == 0 && index > 0 && value.charAt(index - 1) == '-') {
                    negative = true;
                }
                digits.append(character);
            } else if (digits.length() > 0) {
                break;
            }
        }

        if (digits.length() == 0) {
            return -1;
        }

        try {
            int meters = Integer.parseInt(digits.toString());
            return negative ? -meters : meters;
        } catch (NumberFormatException error) {
            return -1;
        }
    }

    /**
     * ISO-8601 a epoch ms, o -1 si no se entiende.
     *
     * La fuente manda `expectedArrival` con huso ("...+02:00") y `aimedArrival`
     * sin el, y JavaScript acepta fracciones de segundo ("...:00.123") y la hora
     * sin segundos; aqui tambien. Se acepta "Z", "+hh:mm", "+hhmm" y "+hh". Sin
     * huso se interpreta en Europe/Madrid, NO en la zona del dispositivo (un
     * movil con otra zona veria las paradas desplazadas). Sin `java.time`
     * (minSdk 24): `SimpleDateFormat` con la zona puesta a mano, y sin
     * `Z` en el patron, que no traga los dos puntos del huso.
     */
    static long parseInstant(String value) {
        if (value == null || value.isEmpty()) {
            return -1;
        }

        Matcher matcher = INSTANT_PATTERN.matcher(value.trim());
        if (!matcher.matches()) {
            return -1;
        }

        String seconds = matcher.group(4) != null ? matcher.group(4) : "00";
        String local = matcher.group(1) + "T" + matcher.group(2) + ":" + matcher.group(3) + ":" + seconds;

        // La fraccion de segundo cuenta, igual que en la web: los tres primeros
        // digitos son los milisegundos (con ceros a la derecha si hay menos) y el
        // resto se ignora. Sin ella, 7,505 min se quedaba en 7,49 y salia 7.
        long millis = 0;
        String fraction = matcher.group(5);
        if (fraction != null) {
            String ms = fraction.length() >= 3 ? fraction.substring(0, 3) : (fraction + "00").substring(0, 3);
            millis = Long.parseLong(ms);
        }

        TimeZone zone;
        String offset = matcher.group(6);
        if (offset == null) {
            zone = TimeZone.getTimeZone(SOURCE_TIME_ZONE);
        } else if (offset.equals("Z")) {
            zone = TimeZone.getTimeZone("UTC");
        } else {
            String digits = offset.substring(1).replace(":", "");
            String hours = digits.substring(0, 2);
            String minutes = digits.length() > 2 ? digits.substring(2, 4) : "00";
            if (Integer.parseInt(hours) > 14 || Integer.parseInt(minutes) > 59) {
                return -1;
            }
            zone = TimeZone.getTimeZone("GMT" + offset.charAt(0) + hours + ":" + minutes);
        }

        try {
            // Los campos se validan en estricto y en UTC (sin cambios de hora):
            // asi se rechaza el 30 de febrero o las 24:00. Luego se lee en la
            // zona de verdad en modo permisivo, porque en estricto la hora que no
            // existe al adelantar el reloj (02:xx del ultimo domingo de marzo)
            // daria error; la web la lee como 03:xx y aqui se hace igual.
            SimpleDateFormat strict = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
            strict.setTimeZone(TimeZone.getTimeZone("UTC"));
            strict.setLenient(false);
            strict.parse(local);

            SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
            format.setTimeZone(zone);
            return format.parse(local).getTime() + millis;
        } catch (ParseException error) {
            return -1;
        }
    }
}
