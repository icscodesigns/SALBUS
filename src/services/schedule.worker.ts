import JSZip from 'jszip'

import { compactTransferables, parseGtfsZip, readGtfsRange } from './gtfs-parse'
import type { ScheduleWorkerRequest, ScheduleWorkerResponse } from './gtfs-parse'

/**
 * Web Worker que lee el GTFS fuera del hilo de la interfaz.
 *
 * Recibe los bytes del zip y devuelve el resultado compacto de `gtfs-parse.ts`
 * (los arrays tipados viajan como Transferables, sin copia). Un worker hace un
 * unico trabajo y el hilo principal lo termina al recibir la respuesta, que
 * libera de golpe los 22 MB de `stop_times.txt` descomprimidos.
 *
 * Un fallo de lectura (zip corrupto...) se contesta con `ok: false`: lo decide
 * el contenido y repetirlo en el hilo principal no lo arreglaria. Lo que no
 * contesta, sino que dispara el evento `error` del worker, es un fallo del
 * propio worker y alli si se recurre al camino de reserva.
 */

// El proyecto compila con la biblioteca DOM, que no conoce el ambito de un
// worker: se describe aqui lo minimo que se usa de el.
const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ScheduleWorkerRequest>) => void) | null
  postMessage(message: ScheduleWorkerResponse, transfer?: Transferable[]): void
}

scope.onmessage = async (event) => {
  try {
    const zip = await JSZip.loadAsync(event.data.bytes)

    if (event.data.kind === 'range') {
      scope.postMessage({ ok: true, result: await readGtfsRange(zip) })
      return
    }

    const compact = await parseGtfsZip(zip)
    scope.postMessage({ ok: true, result: compact }, compactTransferables(compact))
  } catch (error) {
    scope.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}
