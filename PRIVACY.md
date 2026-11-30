# Política de privacidad de SALBUS

Última actualización: 30/11/2026

SALBUS es una aplicación **no oficial** para consultar los tiempos de llegada de
los autobuses urbanos de Salamanca. Esta política explica, en lenguaje llano,
qué datos trata la aplicación, para qué, con quién se comunica y qué derechos
tienes. Cumple el Reglamento (UE) 2016/679 (RGPD) y la Ley Orgánica 3/2018
(LOPDGDD).

El aviso legal y los descargos de responsabilidad están en [LEGAL.md](LEGAL.md).

## 1. Responsable

- **Responsable del tratamiento y titular de la aplicación:** icscodesings.
- **Contacto:** <https://github.com/icsdesigns/BUS-SALAMANCA/issues>
  (no se publica ninguna dirección de correo ni postal; no pongas datos
  personales en una incidencia pública).

## 2. Resumen

- SALBUS **no tiene cuentas de usuario, ni registro, ni publicidad, ni analítica
  ni rastreadores**.
- SALBUS **no tiene servidores propios**: el titular no recibe ni almacena tus
  datos.
- Tus paradas favoritas, avisos y ajustes **se guardan solo en tu dispositivo**.
- Tu ubicación se usa **solo en el dispositivo**, mientras usas la función que la
  necesita y únicamente si tú concedes el permiso. No se envía al titular ni a
  ningún servidor de la aplicación.
- Como cualquier aplicación que usa internet, al consultar las fuentes de datos
  de terceros (sección 5) esos servidores reciben tu **dirección IP** y los
  datos técnicos habituales de la conexión.

## 3. Qué datos se tratan

### 3.1 Datos que se quedan en tu dispositivo

| Dato | Para qué | Dónde se guarda |
| --- | --- | --- |
| Paradas favoritas | Mostrarlas en Inicio y en el widget | Almacenamiento local de la aplicación (`localStorage` de la WebView y preferencias privadas de Android) |
| Avisos de próximo bus (parada, línea, antelación) | Notificarte cuando se acerque el autobús | Ídem |
| Ajustes y preferencias (pestaña activa, opciones, si ya viste la presentación) | Recordar tu configuración | Ídem |
| Historial técnico de la aplicación y mediciones de puntualidad que tú actives | Mostrarte la información y diagnosticar fallos | Ídem |
| Copias descargadas del horario (GTFS) y de los cortes de tráfico | Funcionar sin conexión y no repetir descargas | IndexedDB y `localStorage` de la aplicación |
| Marca de tiempo del último intento de actualización | Evitar reintentos repetidos | Ídem |

Estos datos **no salen del dispositivo** por iniciativa de SALBUS. No contienen
tu nombre, correo ni identificadores de publicidad.

Copia de seguridad de Android: la aplicación permite la copia de seguridad
automática del sistema (`allowBackup`). Si tienes activada la copia de Android o
de tu fabricante, el sistema operativo puede incluir estos datos locales en tu
copia, bajo las condiciones del proveedor del sistema, ajenas a SALBUS. Puedes
desactivarla en los ajustes del móvil.

### 3.2 Ubicación

- La aplicación declara los permisos `ACCESS_COARSE_LOCATION` (aproximada) y
  `ACCESS_FINE_LOCATION` (precisa).
- Se usa para mostrar tu posición en el mapa, ordenar las paradas cercanas
  (Buscar), destacar la parada más próxima en Inicio y, en la pestaña
  experimental de mapas, usarla como punto de partida de una ruta. El permiso se
  solicita **cuando tú pulsas la función correspondiente**. Android te deja
  elegir entre ubicación aproximada o precisa, o denegarla. Una vez concedido, la
  aplicación lee tu posición mientras Buscar o Inicio están en pantalla (o
  cuando la pides para una ruta) y la deja de leer al salir de ellas o apagarse
  la pantalla.
- La posición se procesa **en el propio dispositivo**. **No se guarda de forma
  persistente, no se envía a ningún servidor de SALBUS y no se comparte con
  terceros.**
- Matices técnicos, que revelan información de zona pero no tus coordenadas:
  - al consultar las llegadas de la parada más cercana a ti, la fuente de
    llegadas recibe el identificador de esa parada, lo que indica de forma
    aproximada dónde estás;
  - el mapa descarga teselas de OpenStreetMap según la zona que estés viendo, y
    esas peticiones revelan al servidor de teselas qué zona se muestra (que puede
    ser la de tu ubicación si has centrado el mapa en ti), junto con tu IP.
- Sin conceder el permiso, el resto de la aplicación funciona con normalidad.

### 3.3 Notificaciones, servicio en primer plano y widget

- **Notificaciones** (`POST_NOTIFICATIONS`): se usan para el aviso de próximo
  bus. El permiso es opcional.
- **Servicio en primer plano** (`FOREGROUND_SERVICE_DATA_SYNC`, `WAKE_LOCK`):
  mientras tengas un aviso o una medición de puntualidad activos, la aplicación
  consulta periódicamente las llegadas de las paradas implicadas aunque esté en
  segundo plano. Android muestra una notificación persistente mientras ocurre.
  Cada consulta envía a la fuente de llegadas (sección 5) el identificador de la
  parada y tu IP.
- **Arranque del dispositivo** (`RECEIVE_BOOT_COMPLETED`): para reprogramar las
  franjas de medición tras reiniciar el móvil.
- **Optimización de batería** (`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`) y
  **vibración** (`VIBRATE`): para que el aviso no se corte y para vibrar cuando
  el autobús está cerca. No implican recogida de datos.
- **Widget de la pantalla de inicio**: muestra los nombres de tus paradas
  favoritas. Para dibujarlo, la aplicación guarda una copia de esas favoritas en
  preferencias privadas de Android (no accesibles para otras aplicaciones). El
  widget no se conecta a internet: al pulsar una parada abre la aplicación.
- **Instalación de actualizaciones** (`REQUEST_INSTALL_PACKAGES`): solo permite
  abrir el instalador del sistema para una actualización que tú aceptas. No
  recoge datos.

### 3.4 Lo que SALBUS no hace

- No pide nombre, correo, teléfono ni ningún dato identificativo.
- No usa SDK de publicidad, analítica, informes de errores ni redes sociales.
- No usa el identificador de publicidad de Android.
- No vende ni cede datos, porque no los recibe.
- No toma decisiones automatizadas ni elabora perfiles sobre ti.

## 4. Base jurídica

- **Ubicación:** tu **consentimiento** (art. 6.1.a RGPD), que das al aceptar el
  diálogo de permisos de Android y que puedes retirar en cualquier momento desde
  los ajustes del sistema.
- **Resto de tratamientos** (conexión a las fuentes de datos para mostrarte
  llegadas, horarios y mapa; almacenamiento local de favoritos, avisos y
  ajustes; notificaciones): la **ejecución del servicio que solicitas** al usar
  la aplicación (art. 6.1.b RGPD) y, para el mantenimiento y la seguridad de las
  conexiones técnicas (por ejemplo, comprobar actualizaciones), el **interés
  legítimo** (art. 6.1.f RGPD), sin impacto apreciable en tus derechos.

## 5. Terceros que reciben tu dirección IP

Para funcionar, SALBUS se conecta directamente desde tu dispositivo a los
siguientes servicios. Cada uno es un **responsable independiente** de los datos
que recibe y se rige por su propia política. El titular de SALBUS no recibe copia
de esas comunicaciones.

| Servicio | Para qué | Datos que ve |
| --- | --- | --- |
| `salamancadetransportes.com` (Salamanca de Transportes) | Llegadas en tiempo real de la parada consultada | IP, identificador de la parada, datos técnicos de la petición |
| `*.tile.openstreetmap.org` (OpenStreetMap Foundation) | Teselas del mapa | IP, zona de mapa solicitada, datos técnicos de la petición |
| `files.mobilitydatabase.org` (Mobility Database) | Descarga periódica del horario programado del operador (GTFS) | IP, datos técnicos de la petición |
| `opendata.aytosalamanca.es` (Ayuntamiento de Salamanca) | Cortes de tráfico (datos abiertos) | IP, datos técnicos de la petición |
| `api.github.com` y `github.com` y sus dominios de descarga (GitHub, Inc.) | Comprobar y descargar actualizaciones de la aplicación | IP, datos técnicos de la petición |

Detalles:

- Algunos de estos proveedores pueden estar fuera del Espacio Económico Europeo
  (por ejemplo, GitHub, Inc. en Estados Unidos). Esas transferencias, si se
  producen, las regula el propio proveedor (por ejemplo, con cláusulas
  contractuales tipo o decisión de adecuación).
- Algunas consultas (llegadas) envían a la fuente una cabecera `User-Agent`
  genérica de navegador; no contiene datos personales.
- Los datos de calles, red de líneas y un horario de reserva **van incluidos
  dentro de la aplicación**, por lo que consultarlos no genera ninguna conexión.
- La aplicación también usa la WebView del sistema Android, cuyo funcionamiento
  y privacidad dependen de Google y de tu fabricante, no de SALBUS.

## 6. Conservación

Los datos locales se conservan **en tu dispositivo hasta que desinstales la
aplicación o borres sus datos** (Ajustes de Android > Aplicaciones > SALBUS >
Almacenamiento > Borrar datos), o hasta que elimines tú un favorito, un aviso o
el historial desde la propia aplicación (Ajustes). El titular no conserva nada.

El tiempo que conserve datos cada tercero de la sección 5 lo determina su
propia política.

## 7. Tus derechos

Puedes ejercer los derechos de **acceso, rectificación, supresión, oposición,
limitación del tratamiento y portabilidad**, y retirar el consentimiento en
cualquier momento (sin que afecte a la licitud del tratamiento anterior).

- Como el titular no recibe ni almacena tus datos, **tienes control directo**
  sobre ellos: puedes verlos, modificarlos y borrarlos desde la aplicación o
  desde los ajustes de Android, y revocar los permisos cuando quieras.
- Si quieres consultar algo, escribe en
  <https://github.com/icsdesigns/BUS-SALAMANCA/issues> (sin incluir datos
  personales).
- Para los datos que reciben los terceros de la sección 5, dirígete a ellos.
- Si consideras que no se han respetado tus derechos, puedes presentar una
  **reclamación ante la Agencia Española de Protección de Datos (AEPD)**:
  <https://www.aepd.es>.

## 8. Menores

SALBUS no está dirigida específicamente a menores y no solicita datos
personales. En España, el consentimiento al tratamiento de datos de un menor
solo es válido a partir de los 14 años (art. 7 LOPDGDD); por debajo de esa edad,
el permiso de ubicación debería concederlo quien ostente la patria potestad o
tutela.

## 9. Seguridad

Los datos locales residen en el almacenamiento privado de la aplicación,
protegido por el aislamiento de aplicaciones de Android. Todas las direcciones de las
fuentes de datos que usa la aplicación son `https`. La seguridad del dispositivo (bloqueo de pantalla,
cifrado, actualizaciones del sistema) depende de ti.

## 10. Cambios en esta política

El titular puede modificar esta política, por ejemplo si cambian las fuentes de
datos o los permisos de la aplicación. La versión vigente es la publicada en el
repositorio, con su fecha de última actualización al principio. Los cambios
relevantes (por ejemplo, un permiso nuevo) se indicarán en las notas de la
versión correspondiente.

---

Fecha: 30/11/2026
