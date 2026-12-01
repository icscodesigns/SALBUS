/**
 * Reordenar las paradas guardadas arrastrando.
 *
 * Se agarra por la columna del número de parada (cualquier puntero: ratón, dedo
 * o lápiz, con Pointer Events) y se suelta en su sitio. Un toque corto sigue
 * siendo un toque —despliega la parada—; solo se arrastra si el puntero se
 * mueve más de `DRAG_THRESHOLD` píxeles.
 *
 * Durante el arrastre la tarjeta sigue al puntero con `transform` y las demás se
 * apartan con otro `transform`; el DOM no se reordena hasta soltar, y mientras
 * tanto `isReordering()` avisa al repintado de que no toque nada (el patch
 * pisaría el `style` de las tarjetas). Al soltar se devuelve el orden nuevo y
 * quien llama persiste y repinta.
 */

const DRAG_THRESHOLD = 6
const EDGE_ZONE = 56
const EDGE_SPEED = 14

let dragging = false

/** Mientras es true, el repintado debe saltarse el patch. */
export function isReordering(): boolean {
  return dragging
}

interface Slot {
  card: HTMLElement
  top: number
  height: number
}

function scrollParentOf(node: HTMLElement): HTMLElement {
  let current: HTMLElement | null = node.parentElement
  while (current) {
    const overflowY = getComputedStyle(current).overflowY
    if ((overflowY === 'auto' || overflowY === 'scroll') && current.scrollHeight > current.clientHeight) {
      return current
    }
    current = current.parentElement
  }
  return (document.scrollingElement ?? document.documentElement) as HTMLElement
}

export function initStopReorder(
  root: HTMLElement,
  onReorder: (orderedStopIds: string[]) => void,
): void {
  root.addEventListener('pointerdown', (event) => {
    if (dragging || (event.pointerType === 'mouse' && event.button !== 0) || !event.isPrimary) {
      return
    }
    const handle = (event.target as HTMLElement | null)?.closest<HTMLElement>('.stop-col-num')
    const card = handle?.closest<HTMLElement>('.stop-card[data-reorder]')
    const list = card?.parentElement
    if (!handle || !card || !list) {
      return
    }

    begin(event, handle, card, list, onReorder)
  })
}

function begin(
  down: PointerEvent,
  handle: HTMLElement,
  card: HTMLElement,
  list: HTMLElement,
  onReorder: (orderedStopIds: string[]) => void,
): void {
  const pointerId = down.pointerId
  const scroller = scrollParentOf(list)
  const startScroll = scroller.scrollTop
  const startY = down.clientY
  let lastClientY = startY
  let active = false
  let slots: Slot[] = []
  let from = 0
  let to = 0
  let gap = 8
  let raf = 0

  const cards = (): HTMLElement[] => Array.from(list.querySelectorAll<HTMLElement>(':scope > .stop-card[data-reorder]'))

  const offset = (): number => lastClientY - startY + (scroller.scrollTop - startScroll)

  const apply = (): void => {
    const dy = offset()
    const me = slots[from]
    const center = me.top + dy + me.height / 2
    to = slots.reduce((count, slot, index) => (index !== from && slot.top + slot.height / 2 < center ? count + 1 : count), 0)
    to = Math.max(0, Math.min(slots.length - 1, to))

    slots.forEach((slot, index) => {
      if (index === from) {
        slot.card.style.transform = `translateY(${dy}px)`
        return
      }
      let shift = 0
      if (from < index && index <= to) {
        shift = -(me.height + gap)
      } else if (to <= index && index < from) {
        shift = me.height + gap
      }
      slot.card.style.transform = shift ? `translateY(${shift}px)` : ''
    })
  }

  const autoScroll = (): void => {
    if (!active) {
      return
    }
    const bounds = scroller === document.scrollingElement
      ? { top: 0, bottom: window.innerHeight }
      : scroller.getBoundingClientRect()
    let step = 0
    if (lastClientY < bounds.top + EDGE_ZONE) {
      step = -EDGE_SPEED * Math.min(1, (bounds.top + EDGE_ZONE - lastClientY) / EDGE_ZONE)
    } else if (lastClientY > bounds.bottom - EDGE_ZONE) {
      step = EDGE_SPEED * Math.min(1, (lastClientY - (bounds.bottom - EDGE_ZONE)) / EDGE_ZONE)
    }
    if (step !== 0) {
      scroller.scrollTop += step
      apply()
    }
    raf = requestAnimationFrame(autoScroll)
  }

  const start = (): void => {
    active = true
    dragging = true
    const all = cards()
    from = all.indexOf(card)
    to = from
    const scrollNow = scroller.scrollTop
    slots = all.map((item) => {
      const rect = item.getBoundingClientRect()
      return { card: item, top: rect.top + scrollNow, height: rect.height }
    })
    if (slots.length > 1) {
      const first = slots[0]
      const second = slots[1]
      gap = Math.max(0, second.top - (first.top + first.height))
    }
    try {
      handle.setPointerCapture(pointerId)
    } catch {
      // Sin captura el arrastre sigue por los eventos del documento.
    }
    all.forEach((item) => item.classList.add('is-reorder-active'))
    card.classList.add('is-dragging')
    document.body.classList.add('is-reordering')
    raf = requestAnimationFrame(autoScroll)
  }

  const cleanup = (): void => {
    cancelAnimationFrame(raf)
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onCancel)
    window.removeEventListener('keydown', onKey)
    try {
      handle.releasePointerCapture(pointerId)
    } catch {
      // Ya soltado.
    }
  }

  const reset = (): void => {
    cards().forEach((item) => {
      item.style.transform = ''
      item.classList.remove('is-reorder-active', 'is-dragging')
    })
    document.body.classList.remove('is-reordering')
  }

  const swallowClick = (): void => {
    // El toque que cierra el arrastre no debe desplegar la parada.
    const block = (event: Event): void => {
      event.stopPropagation()
      event.preventDefault()
    }
    window.addEventListener('click', block, { capture: true, once: true })
    window.setTimeout(() => window.removeEventListener('click', block, { capture: true }), 0)
  }

  const finish = (commit: boolean): void => {
    cleanup()
    if (!active) {
      return
    }
    active = false
    const ids = cards().map((item) => item.dataset.reorder ?? '')
    reset()
    dragging = false
    swallowClick()
    if (commit && to !== from) {
      const [moved] = ids.splice(from, 1)
      ids.splice(to, 0, moved)
      onReorder(ids)
    }
  }

  const onMove = (event: PointerEvent): void => {
    if (event.pointerId !== pointerId) {
      return
    }
    lastClientY = event.clientY
    if (!active) {
      if (Math.abs(event.clientY - startY) < DRAG_THRESHOLD && Math.abs(event.clientX - down.clientX) < DRAG_THRESHOLD) {
        return
      }
      start()
    }
    event.preventDefault()
    apply()
  }

  const onUp = (event: PointerEvent): void => {
    if (event.pointerId === pointerId) {
      finish(true)
    }
  }
  const onCancel = (event: PointerEvent): void => {
    if (event.pointerId === pointerId) {
      finish(false)
    }
  }
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      finish(false)
    }
  }

  window.addEventListener('pointermove', onMove, { passive: false })
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onCancel)
  window.addEventListener('keydown', onKey)
}
