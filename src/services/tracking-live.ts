import type { VehiclePosition } from './operator-live-parse'

/**
 * Últimas posiciones de los autobuses de cada línea con un aviso activo.
 *
 * Las pide `main.ts` (una consulta por línea cada «Autobús seguido» de
 * Ajustes › Frecuencias) y las lee el panel de Seguir. Viven solo en memoria:
 * una posición de hace un rato no sirve de nada al volver a abrir la app.
 */
export interface LineFix {
  at: number
  vehicles: VehiclePosition[]
}

const fixes = new Map<string, LineFix>()

export function setLineFix(lineId: string, vehicles: VehiclePosition[], at = Date.now()): void {
  fixes.set(lineId, { at, vehicles })
}

export function lineFix(lineId: string): LineFix | null {
  return fixes.get(lineId) ?? null
}
