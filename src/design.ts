/**
 * Variantes de diseño elegidas para la v8.
 *
 * Cada pieza rediseñada tenía dos propuestas (A y B). Aquí queda cuál se usa,
 * en un solo sitio, para que el código de pintado no tenga que repetir la
 * decisión.
 */
export type DesignVariant = 'a' | 'b'

export const DESIGN = {
  /** Desplegables: A = hoja inferior, B = menú flotante bajo el campo. */
  select: 'a' as DesignVariant,
  /** Paneles de cortes de Tráfico: A = columnas, B = ficha con franja de estado. */
  traffic: 'b' as DesignVariant,
  /** Panel informativo de Inicio: A = bloque azul, B = cabecera + franja de cortes. */
  hero: 'a' as DesignVariant,
  /**
   * Cortes en el panel de Inicio (solo el número): A = dos casillas gemelas,
   * B = fila compacta de tres botones.
   */
  heroCuts: 'a' as DesignVariant,
  /** Panel de seguimiento: A = recorrido vertical, B = barra de progreso. */
  tracking: 'a' as DesignVariant,
}
