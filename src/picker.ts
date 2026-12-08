import { DESIGN } from './design'
import { esc, icon, lineChip } from './ui'

/**
 * Desplegables propios de la app.
 *
 * El `<select>` del sistema se dibujaba distinto en cada móvil y no podía
 * enseñar el color de la línea. Este componente lo sustituye por dentro sin que
 * nada más tenga que cambiar:
 *
 *  - el `<select>` de siempre sigue en el HTML, oculto, con su `data-action`;
 *  - el campo visible es un botón que abre la lista (hoja inferior o menú
 *    flotante, según `DESIGN.select`);
 *  - al elegir, se escribe el valor en el `<select>` oculto y se lanza su
 *    evento `change`, que es el que ya atiende `main.ts`.
 *
 * Solo puede haber un desplegable abierto a la vez; su estado vive aquí, en
 * memoria, igual que el resto de cosas que no tienen que sobrevivir al cierre.
 */

export interface PickerOption {
  value: string
  label: string
  /** Distintivo de línea delante del texto. */
  chip?: { lineId: string, color: string }
  /** Título del grupo; se pinta al cambiar de un grupo al siguiente. */
  group?: string
  /** Línea secundaria, más pequeña. */
  hint?: string
}

export interface PickerSpec {
  /** Identidad estable del desplegable en la pantalla. */
  id: string
  /** `data-action` del `<select>` oculto (lo que atiende `main.ts`). */
  action: string
  label: string
  value: string
  placeholder: string
  options: PickerOption[]
  iconName?: string
  disabled?: boolean
  /** Atributos extra para el `<select>` oculto (p. ej. `data-stop="12"`). */
  attrs?: string
  /** Título de la hoja; por defecto «Elige …» con la etiqueta. */
  title?: string
  /** Enseña también en el campo cerrado la línea secundaria (`hint`) de la opción elegida. */
  hintInValue?: boolean
}

/** Desplegable abierto, si hay alguno. */
let openId: string | null = null
/** Texto del buscador de la hoja. */
let query = ''
/** Lo necesario para pintar la hoja inferior fuera de la pantalla (variante A). */
let openSpec: PickerSpec | null = null

/** A partir de cuántas opciones la hoja lleva buscador. */
const SEARCH_FROM = 9

export function isPickerOpen(): boolean {
  return openId !== null
}

export function openPicker(id: string): void {
  openId = openId === id ? null : id
  query = ''
}

export function closePicker(): void {
  openId = null
  openSpec = null
  query = ''
}

export function setPickerQuery(value: string): void {
  query = value
}

/**
 * Escribe el valor elegido en el `<select>` oculto y lanza su `change`.
 * Devuelve false si el desplegable ya no está en pantalla.
 */
export function choosePickerValue(root: ParentNode, id: string, value: string): boolean {
  const select = root.querySelector<HTMLSelectElement>(`select[data-picker-src="${CSS.escape(id)}"]`)
  closePicker()
  if (!select) {
    return false
  }
  select.value = value
  select.dispatchEvent(new Event('change', { bubbles: true }))
  return true
}

function optionContent(option: PickerOption): string {
  return `
    ${option.chip ? lineChip(option.chip.lineId, option.chip.color, 'sm') : ''}
    <span class="picker-opt-copy">
      <span class="picker-opt-label">${esc(option.label)}</span>
      ${option.hint ? `<span class="picker-opt-hint">${esc(option.hint)}</span>` : ''}
    </span>
  `
}

function matches(option: PickerOption, needle: string): boolean {
  if (!needle) {
    return true
  }
  const text = `${option.chip?.lineId ?? ''} ${option.label} ${option.hint ?? ''}`.toLowerCase()
  return text.includes(needle)
}

function renderOptions(spec: PickerSpec, filter: string): string {
  const needle = filter.trim().toLowerCase()
  let group: string | undefined
  const rows: string[] = []

  for (const option of spec.options) {
    if (!matches(option, needle)) {
      continue
    }
    if (option.group && option.group !== group) {
      group = option.group
      rows.push(`<li class="picker-group" role="presentation">${esc(option.group)}</li>`)
    }
    const selected = option.value === spec.value
    rows.push(`
      <li role="presentation">
        <button
          class="picker-opt${selected ? ' is-selected' : ''}"
          type="button"
          role="option"
          aria-selected="${selected}"
          data-action="picker-choose"
          data-picker="${esc(spec.id)}"
          data-value="${esc(option.value)}"
        >${optionContent(option)}${selected ? icon('check', 'picker-opt-check') : ''}</button>
      </li>
    `)
  }

  if (rows.length === 0) {
    rows.push('<li class="picker-empty" role="presentation">Nada coincide con lo escrito.</li>')
  }

  return `<ul class="picker-list" role="listbox" aria-label="${esc(spec.label)}">${rows.join('')}</ul>`
}

/** El campo (y, en la variante B, su lista desplegada justo debajo). */
export function renderPicker(spec: PickerSpec): string {
  const open = openId === spec.id && !spec.disabled
  const selected = spec.options.find((option) => option.value === spec.value && option.value !== '')
  const variant = DESIGN.select

  if (open) {
    openSpec = spec
  }

  const native = `
    <select class="picker-native" data-action="${esc(spec.action)}" data-picker-src="${esc(spec.id)}"
      tabindex="-1" aria-hidden="true" ${spec.attrs ?? ''}>
      <option value=""></option>
      ${spec.options.map((option) => `<option value="${esc(option.value)}"${option.value === spec.value ? ' selected' : ''}>${esc(option.label)}</option>`).join('')}
    </select>
  `

  const valueHtml = selected
    ? `${selected.chip ? lineChip(selected.chip.lineId, selected.chip.color, 'sm') : ''}<span class="picker-value-text">${esc(selected.label)}</span>${
      spec.hintInValue && selected.hint
        ? `<span class="picker-value-hint" data-key="hint-${esc(selected.hint)}">${esc(selected.hint)}</span>`
        : ''
    }`
    : `<span class="picker-value-text is-placeholder">${esc(spec.placeholder)}</span>`

  const field = variant === 'a'
    ? `
      <button class="picker-field picker-a" type="button" data-action="picker-open" data-picker="${esc(spec.id)}"
        aria-haspopup="listbox" aria-expanded="${open}" ${spec.disabled ? 'disabled' : ''}>
        <span class="picker-a-icon">${icon(spec.iconName ?? 'list')}</span>
        <span class="picker-a-copy">
          <span class="picker-a-label">${esc(spec.label)}</span>
          <span class="picker-value">${valueHtml}</span>
        </span>
        ${icon('chevronDown', 'picker-chev')}
      </button>
    `
    : `
      <span class="picker-b-label">${esc(spec.label)}</span>
      <button class="picker-field picker-b${open ? ' is-open' : ''}" type="button" data-action="picker-open" data-picker="${esc(spec.id)}"
        aria-haspopup="listbox" aria-expanded="${open}" ${spec.disabled ? 'disabled' : ''}>
        <span class="picker-value">${valueHtml}</span>
        ${icon('chevronDown', 'picker-chev')}
      </button>
      <div class="picker-pop${open ? ' is-open' : ''}"${open ? '' : ' inert'}>
        <div class="picker-pop-inner">${open ? renderOptions(spec, '') : ''}</div>
      </div>
    `

  return `<div class="picker" data-key="picker-${esc(spec.id)}">${field}${native}</div>`
}

/**
 * La hoja inferior del desplegable abierto (variante A). Se pinta al final de
 * la app, por encima de todo, como las demás hojas.
 */
export function renderPickerOverlay(): string {
  if (DESIGN.select !== 'a' || !openId || !openSpec || openSpec.id !== openId) {
    return ''
  }

  const spec = openSpec
  const search = spec.options.length >= SEARCH_FROM
    ? `
      <label class="picker-search">
        ${icon('search')}
        <span class="sr-only">Buscar</span>
        <input class="picker-search-input" id="picker-query" type="search" autocomplete="off"
          placeholder="Escribe para filtrar…" value="${esc(query)}" />
      </label>
    `
    : ''

  return `
    <button class="sheet-backdrop picker-backdrop" type="button" data-action="picker-close" aria-label="Cerrar"></button>
    <section class="sheet picker-sheet" role="dialog" aria-modal="true" aria-label="${esc(spec.title ?? `Elige ${spec.label.toLowerCase()}`)}">
      <div class="sheet-grip"></div>
      <div class="picker-sheet-head">
        <h3>${esc(spec.title ?? `Elige ${spec.label.toLowerCase()}`)}</h3>
        <button class="mini-btn" type="button" data-action="picker-close" aria-label="Cerrar">${icon('close')}</button>
      </div>
      ${search}
      ${renderOptions(spec, query)}
    </section>
  `
}

/** Se llama al empezar cada pintado: solo vale la hoja de un desplegable que siga en pantalla. */
export function beginPickerFrame(): void {
  openSpec = null
}
