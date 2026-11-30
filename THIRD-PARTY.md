# Componentes y datos de terceros

Última actualización: 30/11/2026

SALBUS (© 2026 icscodesings) se publica bajo licencia MIT (ver [LICENSE](LICENSE)).
Esa licencia cubre el código propio del proyecto. Los componentes de software y
los datos que se listan a continuación pertenecen a sus autores y se usan bajo
sus propias licencias o condiciones.

Las versiones y licencias se han comprobado en `package.json`, `package-lock.json`
y los `package.json` de cada paquete instalado, y en `android/variables.gradle`
y `android/app/build.gradle`. Si actualizas una dependencia, revisa este
documento.

## 1. Dependencias de ejecución (incluidas en la aplicación)

| Componente | Versión | Licencia | Enlace |
| --- | --- | --- | --- |
| Leaflet | 1.9.4 | BSD-2-Clause | <https://leafletjs.com> · <https://github.com/Leaflet/Leaflet/blob/main/LICENSE> |
| PapaParse | 5.5.3 | MIT | <https://www.papaparse.com> · <https://github.com/mholt/PapaParse/blob/master/LICENSE> |
| JSZip | 3.10.1 | MIT OR GPL-3.0-or-later (se usa bajo la licencia MIT) | <https://stuk.github.io/jszip/> · <https://github.com/Stuk/jszip/blob/main/LICENSE.markdown> |
| @capacitor/core | 8.2.0 | MIT | <https://capacitorjs.com> · <https://github.com/ionic-team/capacitor/blob/main/LICENSE> |
| @capacitor/android | 8.2.0 | MIT | <https://github.com/ionic-team/capacitor> |
| @capacitor/local-notifications | 8.0.2 | MIT | <https://github.com/ionic-team/capacitor-plugins> |

Dependencias transitivas de JSZip que viajan con él (todas MIT salvo indicación):
`lie` 3.3.0, `immediate` 3.0.6, `pako` 1.0.11 (MIT AND Zlib), `readable-stream`
2.3.8, `core-util-is`, `inherits` (ISC), `isarray`, `process-nextick-args`,
`safe-buffer`, `string_decoder`, `util-deprecate` y `setimmediate`.

## 2. Dependencias de desarrollo (no se distribuyen en la aplicación)

Se usan solo para compilar y generar recursos.

| Componente | Versión | Licencia |
| --- | --- | --- |
| Vite | 8.0.0 | MIT |
| TypeScript | 5.9.3 | Apache-2.0 |
| @capacitor/cli | 8.2.0 | MIT |
| @capacitor/assets | 3.0.5 | MIT |
| @types/leaflet | 1.9.x | MIT |
| @types/papaparse | 5.5.x | MIT |

Sus dependencias transitivas están bajo licencias permisivas habituales (MIT,
ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0, 0BSD, BlueOak-1.0.0, MPL-2.0,
entre otras); consulta `package-lock.json` y el directorio `node_modules` para el
detalle completo.

> Nota: el `package-lock.json` incluye entradas (por ejemplo `express`, `cors` y
> `gtfs-realtime-bindings`) que ya no figuran en `package.json`; no forman parte
> de la aplicación.

## 3. Componentes de Android

Declarados en `android/variables.gradle` y `android/app/build.gradle`.

| Componente | Versión | Licencia | Enlace |
| --- | --- | --- | --- |
| AndroidX AppCompat | 1.7.1 | Apache-2.0 | <https://developer.android.com/jetpack/androidx> |
| AndroidX CoordinatorLayout | 1.3.0 | Apache-2.0 | ídem |
| AndroidX Core SplashScreen | 1.2.0 | Apache-2.0 | ídem |
| AndroidX Core | 1.17.0 | Apache-2.0 | ídem |
| AndroidX Activity | 1.11.0 | Apache-2.0 | ídem |
| AndroidX Fragment | 1.8.9 | Apache-2.0 | ídem |
| AndroidX WebKit | 1.14.0 | Apache-2.0 | ídem |
| Apache Cordova Android (utilizado por el puente de Capacitor) | 14.0.1 | Apache-2.0 | <https://cordova.apache.org> |
| Capacitor Android (biblioteca nativa) | 8.2.0 | MIT | <https://github.com/ionic-team/capacitor> |

Solo de pruebas (no se distribuyen): JUnit 4.13.2 (EPL-1.0), AndroidX Test
JUnit 1.3.0 y Espresso Core 3.7.0 (Apache-2.0).

Texto de la licencia Apache-2.0: <https://www.apache.org/licenses/LICENSE-2.0>.
La aplicación se ejecuta sobre el sistema Android y su WebView, que pertenecen a
sus respectivos titulares.

## 4. Datos y contenidos de terceros

| Dato | Titular y fuente | Licencia / condiciones |
| --- | --- | --- |
| Mapa de fondo (teselas) y callejero `public/data/streets.json` | © colaboradores de OpenStreetMap, <https://www.openstreetmap.org/copyright> | **ODbL 1.0**, <https://opendatacommons.org/licenses/odbl/1-0/>. Las teselas se sirven bajo la [política de uso de teselas](https://operations.osmfoundation.org/policies/tiles/) de la OpenStreetMap Foundation. `streets.json` es una base de datos derivada y debe mantener la atribución y la licencia ODbL |
| Horario programado y trazados (`public/data/gtfs.zip`, `public/data/line-shapes.json`; descarga periódica) | Feed GTFS difundido por Mobility Database (`mdb-2823`), <https://mobilitydatabase.org> | **Pendiente de verificar** (ver más abajo) |
| Cortes de tráfico | Ayuntamiento de Salamanca, datos abiertos, <https://opendata.aytosalamanca.es> | **Pendiente de verificar** (ver más abajo) |
| Llegadas en tiempo real | Salamanca de Transportes, <https://salamancadetransportes.com> | **Pendiente de verificar**: sin licencia ni autorización de reutilización declaradas |
| Red de líneas y paradas (`public/data/network.json`) | Salamanca de Transportes, <https://salamancadetransportes.com/informacion-de-lineas/lineas/> | **Pendiente de verificar** |

Los datos se reutilizan conforme a las condiciones de cada fuente. **No se
afirma ninguna licencia para los datos marcados como pendientes**; el titular
debe comprobarlas (ver sección 9 de [LEGAL.md](LEGAL.md)).

### Atribución exigida

- «© colaboradores de OpenStreetMap» (<https://www.openstreetmap.org/copyright>).
- Las atribuciones del GTFS y del conjunto de cortes de tráfico se añadirán aquí
  cuando se confirme su licencia.

## 5. Textos de licencia

- BSD-2-Clause: <https://opensource.org/license/bsd-2-clause>
- MIT: <https://opensource.org/license/mit>
- Apache-2.0: <https://www.apache.org/licenses/LICENSE-2.0>
- ISC: <https://opensource.org/license/isc-license-txt>
- GPL-3.0-or-later (alternativa no elegida para JSZip): <https://www.gnu.org/licenses/gpl-3.0.html>
- ODbL 1.0: <https://opendatacommons.org/licenses/odbl/1-0/>

### Avisos de copyright de las dependencias incluidas

Copiados de los ficheros de licencia de cada paquete en `node_modules`:

- Leaflet: Copyright (c) 2010-2023, Volodymyr Agafonkin; Copyright (c) 2010-2011, CloudMade.
- PapaParse: Copyright (c) 2015 Matthew Holt.
- JSZip: Copyright (c) 2009-2016 Stuart Knightley, David Duponchel, Franz Buchinger, António Afonso.
- pako: Copyright (C) 2014-2017 by Vitaly Puzrin and Andrei Tuputcyn.
- lie: Copyright (c) 2014-2018 Calvin Metcalf, Jordan Harband.
- immediate: Copyright (c) 2012 Barnesandnoble.com, llc, Donavon West, Domenic Denicola, Brian Cavalier.
- setimmediate: Copyright (c) 2012 Barnesandnoble.com, llc, Donavon West, and Domenic Denicola.
- readable-stream: Copyright Node.js contributors. All rights reserved.
- @capacitor/core y @capacitor/android: Copyright (c) 2017-present Drifty Co.
- @capacitor/local-notifications: Copyright 2020-present Ionic.

Los textos completos acompañan a cada paquete en su directorio dentro de
`node_modules` (ficheros `LICENSE`) y se obtienen del enlace de cada proyecto.
Se recuerda que las licencias BSD-2-Clause y MIT exigen conservar el aviso de
copyright y el texto de la licencia en las copias o partes sustanciales
redistribuidas.

## 6. Marcas

Las marcas citadas (Android, Google Play, GitHub, OpenStreetMap, Mobility
Database, Capacitor, entre otras) pertenecen a sus titulares y se mencionan solo
para identificarlos. SALBUS no está afiliada a ellos.
