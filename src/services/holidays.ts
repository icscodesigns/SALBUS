/**
 * Días festivos en Salamanca capital.
 *
 * En festivo los autobuses urbanos circulan con el horario de domingos y
 * festivos, así que el tipo de día de la app (laborable, sábado o festivo) no
 * puede salir solo del día de la semana.
 *
 * La web del operador no publica el calendario de festivos (y su robots.txt no
 * permite leerla de forma automática), así que la lista sale de las fuentes
 * oficiales:
 *  - nacionales y de Castilla y León: BOE (resolución anual de la Dirección
 *    General de Trabajo) y BOCYL (decreto anual de fiestas laborales);
 *  - las dos fiestas locales de Salamanca: resolución de la Oficina Territorial
 *    de Trabajo de Salamanca, publicada en el BOP.
 *
 * Viaja dentro de la app. «Actualizar» en Ajustes › Datos consulta además el
 * servicio público Nager.Date (nacionales y autonómicos de años nuevos); las
 * fiestas locales solo llegan con una versión nueva de la app.
 */

/**
 * Lo que dice la casilla «Horario» de Inicio: «Normal» de lunes a sábado y
 * «Especial» en domingo o festivo. Es solo el rótulo: el horario GTFS de los
 * sábados sigue siendo el suyo (`currentDayType`).
 */
export function scheduleStateLabel(date: Date, isHoliday: boolean): 'Normal' | 'Especial' {
  return isHoliday || date.getDay() === 0 ? 'Especial' : 'Normal'
}

export interface Holiday {
  /** `YYYY-MM-DD` */
  date: string
  name: string
  scope: 'nacional' | 'autonómica' | 'local'
}

/** Fuentes oficiales, para Ajustes › Datos. */
export const HOLIDAY_SOURCES = 'BOE, BOCYL (Junta de Castilla y León) y BOP de Salamanca'

/** Cuándo se revisó por última vez la lista que viaja dentro de la app. */
export const BUNDLED_HOLIDAYS_AT = '2026-12-06T19:30:00+01:00'

const BUNDLED: Holiday[] = [
  // 2026 · BOE 28-10-2025 y fiestas locales de Salamanca
  { date: '2026-01-01', name: 'Año Nuevo', scope: 'nacional' },
  { date: '2026-01-06', name: 'Epifanía del Señor', scope: 'nacional' },
  { date: '2026-04-02', name: 'Jueves Santo', scope: 'nacional' },
  { date: '2026-04-03', name: 'Viernes Santo', scope: 'nacional' },
  { date: '2026-04-23', name: 'Fiesta de Castilla y León', scope: 'autonómica' },
  { date: '2026-05-01', name: 'Fiesta del Trabajo', scope: 'nacional' },
  { date: '2026-06-12', name: 'San Juan de Sahagún', scope: 'local' },
  { date: '2026-08-15', name: 'Asunción de la Virgen', scope: 'nacional' },
  { date: '2026-09-08', name: 'Virgen de la Vega', scope: 'local' },
  { date: '2026-10-12', name: 'Fiesta Nacional de España', scope: 'nacional' },
  { date: '2026-11-02', name: 'Día siguiente a Todos los Santos', scope: 'nacional' },
  { date: '2026-12-07', name: 'Lunes siguiente al Día de la Constitución', scope: 'nacional' },
  { date: '2026-12-08', name: 'Inmaculada Concepción', scope: 'nacional' },
  { date: '2026-12-25', name: 'Navidad', scope: 'nacional' },
  // 2027 · Decreto 7/2026 (BOCYL 30-03-2026) y BOE 13-10-2026.
  // Las fiestas locales de Salamanca para 2027 aún no están publicadas.
  { date: '2027-01-01', name: 'Año Nuevo', scope: 'nacional' },
  { date: '2027-01-06', name: 'Epifanía del Señor', scope: 'nacional' },
  { date: '2027-03-25', name: 'Jueves Santo', scope: 'nacional' },
  { date: '2027-03-26', name: 'Viernes Santo', scope: 'nacional' },
  { date: '2027-04-23', name: 'Fiesta de Castilla y León', scope: 'autonómica' },
  { date: '2027-05-01', name: 'Fiesta del Trabajo', scope: 'nacional' },
  { date: '2027-08-16', name: 'Lunes siguiente a la Asunción', scope: 'nacional' },
  { date: '2027-10-12', name: 'Fiesta Nacional de España', scope: 'nacional' },
  { date: '2027-11-01', name: 'Todos los Santos', scope: 'nacional' },
  { date: '2027-12-06', name: 'Día de la Constitución', scope: 'nacional' },
  { date: '2027-12-08', name: 'Inmaculada Concepción', scope: 'nacional' },
  { date: '2027-12-25', name: 'Navidad', scope: 'nacional' },
]

const STORAGE_KEY = 'salbus.holidays'

interface StoredHolidays {
  at: number
  items: Holiday[]
}

let extra: StoredHolidays | null = readStored()
let refreshing = false

export function holidaysRefreshing(): boolean {
  return refreshing
}

function readStored(): StoredHolidays | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as StoredHolidays) : null
    return parsed && Array.isArray(parsed.items) ? parsed : null
  } catch {
    return null
  }
}

function byDate(): Map<string, Holiday> {
  const map = new Map<string, Holiday>()
  for (const item of extra?.items ?? []) {
    map.set(item.date, item)
  }
  // Lo que viaja en la app manda: lleva las fiestas locales, que el servicio externo no tiene.
  for (const item of BUNDLED) {
    map.set(item.date, item)
  }
  return map
}

export function isoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** El festivo de ese día en Salamanca, o `null`. */
export function holidayOn(date: Date): Holiday | null {
  return byDate().get(isoDate(date)) ?? null
}

/** Próximo festivo a partir de hoy (incluido). */
export function nextHoliday(from = new Date()): Holiday | null {
  const today = isoDate(from)
  return Array.from(byDate().values())
    .filter((item) => item.date >= today)
    .sort((left, right) => left.date.localeCompare(right.date))[0] ?? null
}

/** Última actualización de la lista: la de la app o la consulta más reciente. */
export function holidaysUpdatedAt(): number {
  return Math.max(Date.parse(BUNDLED_HOLIDAYS_AT), extra?.at ?? 0)
}

/**
 * Consulta los festivos nacionales y de Castilla y León de este año y el
 * siguiente en Nager.Date. Devuelve cuántos días nuevos ha aprendido.
 */
export async function refreshHolidays(now = new Date()): Promise<number> {
  const years = [now.getFullYear(), now.getFullYear() + 1]
  const known = byDate()
  const items: Holiday[] = []
  refreshing = true
  try {
    for (const year of years) {
      const response = await fetch(`https://date.nager.at/api/v3/PublicHolidays/${year}/ES`)
      if (!response.ok) {
        throw new Error(`Festivos: respuesta ${response.status}`)
      }
      const rows = (await response.json()) as Array<{ date: string, localName: string, global: boolean, counties: string[] | null }>
      for (const row of rows) {
        if (row.global || row.counties?.includes('ES-CL')) {
          items.push({ date: row.date, name: row.localName, scope: row.global ? 'nacional' : 'autonómica' })
        }
      }
    }
  } finally {
    refreshing = false
  }

  const added = items.filter((item) => !known.has(item.date)).length
  extra = { at: Date.now(), items }
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(extra))
  } catch {
    /* sin almacenamiento: vale para esta sesión */
  }
  return added
}
