# Aviso legal y descargos de responsabilidad

Última actualización: 30/11/2026

## 1. Titular

- **Titular y autor:** icscodesings.
- **Contacto:** <https://github.com/icsdesigns/BUS-SALAMANCA/issues>
- **Distribución:** SALBUS se distribuye únicamente como APK a través de las
  publicaciones (*releases*) de GitHub. No está publicada en Google Play ni en
  otras tiendas de aplicaciones.
- **Licencia del código:** MIT (ver [LICENSE](LICENSE)). Los datos y activos de
  terceros no quedan cubiertos por esa licencia (ver
  [THIRD-PARTY.md](THIRD-PARTY.md)).
- **Privacidad:** ver [PRIVACY.md](PRIVACY.md).

## 2. Aplicación no oficial

SALBUS es una aplicación **independiente y no oficial**. **No está afiliada,
patrocinada, avalada ni mantenida** por Salamanca de Transportes, por el
Ayuntamiento de Salamanca ni por ninguna otra entidad operadora o administración
pública.

Los nombres, marcas, logotipos y denominaciones de terceros que aparecen en la
aplicación o en su documentación (entre ellos «Salamanca de Transportes»,
«Ayuntamiento de Salamanca», «OpenStreetMap», «Mobility Database», «GitHub»,
«Android», «Google Play» y «Capacitor») **pertenecen a sus respectivos
titulares** y se mencionan únicamente para identificar el origen de los datos o
las tecnologías empleadas, sin ánimo de sugerir vinculación alguna. Si eres
titular de alguno de ellos y deseas que se modifique una mención, abre una
incidencia en el contacto indicado arriba.

## 3. Los tiempos son estimaciones, sin garantía

- Los tiempos de llegada, los horarios, los recorridos, la posición estimada del
  autobús, las mediciones de puntualidad y los avisos de cortes de tráfico
  proceden de fuentes de terceros y de cálculos propios **y son meras
  estimaciones**. Pueden ser inexactos, incompletos, retrasarse o no estar
  disponibles.
- La afectación de los cortes de tráfico a cada línea se **calcula por cercanía
  geométrica** y no es un aviso oficial del operador. Consulta siempre al
  operador para los desvíos reales.
- Las funciones experimentales (por ejemplo, los mapas y paseos) pueden fallar.
- Los avisos y notificaciones dependen del sistema operativo, de la batería, de
  la cobertura y de los permisos concedidos, y **pueden no mostrarse o llegar
  tarde**. No debes depender de ellos para trayectos críticos (citas médicas,
  vuelos, exámenes, etc.).
- No uses la aplicación mientras conduces o cruzas la calzada.

## 4. Limitación de responsabilidad

SALBUS se ofrece **«tal cual» y «según disponibilidad»**, sin garantías de ningún
tipo, expresas o implícitas, incluidas las de exactitud, disponibilidad,
adecuación a un fin concreto o ausencia de errores (en los términos de la
licencia MIT).

En la medida en que lo permita la legislación española y europea aplicable, el
titular **no responde** de los daños o perjuicios derivados del uso o de la
imposibilidad de uso de la aplicación, ni de la inexactitud o falta de
disponibilidad de los datos de terceros, ni de los cambios o interrupciones de
las fuentes de datos, incluidos los retrasos o pérdidas de servicio, los gastos
o los perjuicios por perder un autobús.

Nada de lo anterior excluye ni limita la responsabilidad que no pueda excluirse
o limitarse por ley (por ejemplo, por dolo o por los derechos irrenunciables de
los consumidores y usuarios).

## 5. Fuentes de datos y atribuciones

La aplicación reutiliza datos de las siguientes fuentes, **conforme a las
condiciones de cada una**. Aquí solo se indica su procedencia; no se afirma que
tengan una licencia concreta salvo donde la propia fuente la declara
(OpenStreetMap).

| Dato | Fuente | Titular / enlace |
| --- | --- | --- |
| Llegadas en tiempo real | API pública de llegadas de la web del operador | Salamanca de Transportes, <https://salamancadetransportes.com> |
| Líneas, sentidos y paradas (`network.json`) | Página de líneas del operador | Salamanca de Transportes, <https://salamancadetransportes.com/informacion-de-lineas/lineas/> |
| Horario programado (GTFS) y trazados de línea | Feed GTFS difundido a través de Mobility Database (`mdb-2823`) | Mobility Database, <https://mobilitydatabase.org>; publicador original por verificar (ver sección 9) |
| Cortes de tráfico | Conjunto de datos abiertos del Ayuntamiento de Salamanca | Ayuntamiento de Salamanca, <https://opendata.aytosalamanca.es> |
| Mapa (teselas) y callejero (`streets.json`) | OpenStreetMap | © colaboradores de OpenStreetMap, <https://www.openstreetmap.org/copyright> (licencia ODbL) |

Los datos reutilizados mantienen los derechos de sus titulares. Consulta
[THIRD-PARTY.md](THIRD-PARTY.md) para el detalle de licencias y atribuciones de
software y datos.

## 6. Enlaces y servicios externos

La aplicación se conecta a servicios de terceros (ver
[PRIVACY.md](PRIVACY.md)). El titular no controla esos servicios ni responde de
su contenido, disponibilidad o políticas.

## 7. Propiedad intelectual

El código fuente de SALBUS se publica con licencia MIT. El nombre y el logotipo
de SALBUS son del titular. Los datos y activos de terceros conservan su propia
licencia y titularidad.

## 8. Legislación aplicable

Este aviso se rige por la legislación española. Para cualquier controversia,
y siempre que la normativa de consumidores y usuarios no disponga otro fuero
imperativo, serán competentes los juzgados y tribunales que correspondan
conforme a derecho.

## 9. Pendiente de verificar por el titular

Los siguientes puntos **no se han podido confirmar** y deben comprobarse antes
de seguir distribuyendo la aplicación o de darle más difusión. Hasta entonces,
este documento no afirma ninguna licencia concreta para estos datos.

- [ ] **Condiciones del GTFS** (feed `mdb-2823` de Mobility Database, y la copia
      de reserva `public/data/gtfs.zip`): comprobar quién es el publicador
      original (operador o punto de acceso nacional, NAP), qué licencia o
      condiciones de reutilización declara y si exige atribución concreta o
      prohíbe redistribuir una copia dentro de la aplicación y del repositorio.
- [ ] **Condiciones del conjunto de datos de cortes de tráfico** del Ayuntamiento
      de Salamanca (portal `opendata.aytosalamanca.es`): comprobar la licencia
      de reutilización indicada en la ficha del conjunto y la atribución
      exigida, y añadirla a la aplicación y a THIRD-PARTY.md.
- [ ] **Autorización del operador para la API de llegadas** (`salamancadetransportes.com/api/siri/arrivals`):
      la API es la que usa la propia web del operador y no consta licencia ni
      autorización de uso por terceros. Confirmar con el operador (o en sus
      condiciones de uso) que se permite este uso, y valorar solicitar permiso
      expreso. Hasta entonces, existe riesgo de que el operador cambie o bloquee
      el acceso.
- [ ] **Datos de líneas y paradas** (`public/data/network.json`, extraídos de la
      web del operador): comprobar que sus condiciones de uso permiten esta
      extracción y su redistribución en el repositorio.
- [ ] **Atribución de OpenStreetMap**: la ficha del mapa debe mostrar
      «© colaboradores de OpenStreetMap» con enlace a
      <https://www.openstreetmap.org/copyright>, y el uso de teselas debe
      respetar la [política de uso de teselas](https://operations.osmfoundation.org/policies/tiles/).
      Para un uso intensivo, valorar un proveedor de teselas propio o de pago.
- [ ] **ODbL de `streets.json`**: es una base de datos derivada de OpenStreetMap;
      mantener su atribución y licencia ODbL al redistribuirla.
- [ ] **Repositorio de actualizaciones**: el código consulta las publicaciones
      del repositorio configurado en `src/services/updates.ts`; verificar que
      coincide con el repositorio oficial del proyecto (<https://github.com/icsdesigns/BUS-SALAMANCA>).
- [ ] **Datos del titular**: si en el futuro se publica en una tienda de
      aplicaciones o se hace una actividad económica, la normativa (LSSI,
      RGPD) puede exigir identificar con más detalle al titular y su contacto.
