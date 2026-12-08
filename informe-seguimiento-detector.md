# Informe · Detector del autobús en el panel de seguimiento

Fecha de la prueba: 8 de diciembre de 2026, 13:03 → 13:31 UTC (28 min, en vivo contra la fuente del operador).
Herramienta: `tools/tracking-detector-live.mjs` (`collect` + `analyze`), que usa el mismo módulo `src/services/tracking-sweep.ts` que la app.

## Qué se compara

El panel barre la fuente parada a parada (1 petición/s): la siguiente parada, la tuya y, hacia atrás, hasta detectar al autobús más una parada más (máximo 6 antes). Para decidir **cuál** de las llegadas de cada parada es «tu» autobús hay dos estrategias:

- **Por número de vehículo (`vehicleId`)**: se toma el vehículo de la primera llegada en tu parada y se busca ese mismo vehículo en las paradas anteriores.
- **Por tiempo de paso**: en cada parada anterior se toma la llegada más tardía cuyo tiempo sea ≤ el de la parada siguiente + 1 min.
- **Auto (la que usa la app)**: vehículo si la fuente lo da; si no, tiempo.

Variantes de control: «en parada» con ≤100 m en vez de la marca «llegando» de la fuente, y vehículo **sin** la regla de distancias negativas (ver abajo).

## Verdad de referencia (GPS)

Antes y después de cada barrido se lee `/api/siri/positions` y se proyecta la posición del vehículo seguido sobre el recorrido de la línea:

- Solo cuenta si el rumbo del bus coincide con el sentido de la línea (±80°).
- Se descartan los casos en los que el GPS lo sitúa en la acera de enfrente o en el otro lado de un bucle (distancia de la fuente > 2 × recorrido + 800 m).
- «En parada»: ≤30 m pasada o ≤200 m antes de una parada. «Entre»: en el tramo entre dos paradas. «Más lejos»: antes de la primera parada de la ventana.
- «Exacto» = mismo resultado que el GPS (antes o después del barrido). «±½ tramo» = acierta o se queda en la mitad de tramo contigua.

Casos: 24 combinaciones línea/sentido/parada, incluida la **línea 14, parada 196**.

## Resultados

176 barridos recogidos. Utilizables: 108. Sin GPS útil en ese sentido: 57. Acera de enfrente (descartados): 11.
Barridos cuya primera llegada no traía `vehicleId`: **0**.

| Situación | n | Vehículo exacto | Vehículo ±½ tramo | Tiempo exacto | Tiempo ±½ tramo | Auto (app) exacto | «En parada» ≤100 m | Vehículo sin regla de negativos | Peticiones/barrido |
|---|---|---|---|---|---|---|---|---|---|
| Todas | 108 | **84 %** | **96 %** | 83 % | 95 % | **84 %** | 88 % | 83 % | 6,4 |
| Bus en parada | 35 | 71 % | 97 % | 71 % | 97 % | 71 % | 74 % | 69 % | 5,2 |
| Entre paradas | 5 | 60 % | 80 % | 60 % | 80 % | 60 % | 60 % | 60 % | 3,6 |
| Más lejos de 6 paradas | 68 | 93 % | 97 % | 91 % | 96 % | 93 % | 97 % | 93 % | 7,3 |
| Bus moviéndose durante el barrido | 9 | 89 % | 89 % | 89 % | 89 % | 89 % | 78 % | 89 % | 5,7 |
| El anterior acaba de pasar tu parada | 6 | **100 %** | 100 % | **83 %** | 83 % | 100 % | 100 % | 100 % | 6,7 |
| Cabecera en la ventana | 17 | 65 % | 94 % | 65 % | 94 % | 65 % | 82 % | 65 % | 4,0 |
| Paradas muy cercanas | 33 | 70 % | 94 % | 70 % | 94 % | 70 % | 73 % | 70 % | 5,0 |

### Lectura

- **Vehículo ≥ tiempo en todas las situaciones.** Solo se separan cuando el autobús anterior acaba de pasar tu parada pero la fuente aún lo lista: por vehículo 100 %, por tiempo 83 % (el tiempo confunde los dos autobuses).
- **Regla de distancias negativas.** La fuente sigue listando un autobús que ya pasó, con distancia **negativa**. Tratar `distancia < −30 m` como «ya pasado» sube el acierto global del 83 % al 84 % y el de «bus en parada» del 69 % al 71 %. En una muestra anterior de la misma sesión subió del 89–90 % al 92 %.
- **Errores de «bus en parada».** El 97 % cae a ±½ tramo. Casi todos son el mismo caso: el GPS ya lo pone a menos de 200 m de la parada, pero la fuente aún no lo marca «llegando», y la app lo dibuja entre esa parada y la anterior. Es un desfase de la fuente, no un fallo del emparejado. Usar «≤100 m» en vez de la marca «llegando» mejora algo (88 % global), pero empeora el bus en movimiento (78 %) y no se usa: la marca de la fuente es la información verídica que se pidió mostrar.
- **Cabecera.** Hay fallos con el bus parado en cabecera (GPS en la parada 0 o 1), cuando la fuente todavía no lo lista: la app dice «sin salir de cabecera / más lejos».
- **Coste.** Unas 6,4 peticiones por barrido, a 1 petición/s. No hubo ningún 429 durante la prueba.

## Estrategia elegida

**Auto: `vehicleId` con respaldo por tiempo, más la regla de distancias negativas (`PASSED_METERS = 30`).**

Está aplicada igual en la web (`src/services/tracking-sweep.ts`) y en Android (`BusTrackingService.java`: `matchBus`, `comingRows` y `PASSED_METERS`).

- El autobús se dibuja **en la parada** cuando la fuente lo marca llegando (`minutos ≤ 0`, o `distancia ≤ 200 m` y `minutos ≤ 1`).
- Si no, se dibuja **en medio** del tramo entre la última parada que aún lo lista y la anterior.

## Limitaciones

- En vivo no apareció ningún barrido sin `vehicleId`, así que el respaldo por tiempo solo se ha medido simulándolo («Tiempo» y «Auto sin vehicleId» en la tabla).
- Hay pocas muestras de «entre paradas» (5) y de «el anterior acaba de pasar» (6).
- La verdad GPS tiene su propio error: la posición se lee antes y después del barrido (~6 s) y la proyección sobre el recorrido puede fallar en bucles.
- La prueba es de una franja de 28 min a mediodía del 8 de diciembre (festivo nacional, horario reducido); en día laborable habrá más autobuses en la ventana.

## Cómo repetirla

```
node tools/tracking-detector-live.mjs collect --minutes 28 --out muestras.jsonl
node tools/tracking-detector-live.mjs analyze muestras.jsonl
```
