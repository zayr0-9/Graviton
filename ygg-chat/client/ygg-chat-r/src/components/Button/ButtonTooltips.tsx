import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { opaqueAppBackground } from '../../helpers/opaqueAppBackground'
import { getThemeModeColor, useCustomChatTheme, useHtmlDarkMode } from '../ThemeManager/themeConfig'
import './buttonTooltips.css'

const controlSelector = 'button, [role="button"], [role="tab"], [role="switch"]'
const gutter = 8
const gap = 5

type Tooltip = { anchor: HTMLElement; text: string }

function getAnchor(target: EventTarget | null) {
  const element = target instanceof Element ? target.closest(controlSelector) : null
  return element instanceof HTMLElement ? element : null
}

function getLabel(anchor: HTMLElement) {
  return (anchor.getAttribute('data-tooltip') ?? (anchor.getAttribute('title')?.trim() || anchor.getAttribute('aria-label')))?.trim()
}

function contains(element: HTMLElement | null, target: EventTarget | null) {
  return target instanceof Node && Boolean(element?.contains(target))
}

/** One tooltip layer for labeled renderer controls, including dynamically mounted buttons and portals. */
export function ButtonTooltips() {
  const [tooltip, setTooltip] = useState<Tooltip | null>(null)
  const bubbleRef = useRef<HTMLDivElement>(null)
  const { theme, enabled } = useCustomChatTheme()
  const dark = useHtmlDarkMode()
  const useTopLayer = typeof HTMLElement.prototype.showPopover === 'function'

  useEffect(() => {
    let anchor: HTMLElement | null = null
    let timer: number | undefined
    let observer: IntersectionObserver | undefined
    const cancelTimer = () => window.clearTimeout(timer)
    const dismiss = () => {
      cancelTimer()
      observer?.disconnect()
      anchor = null
      setTooltip(null)
    }
    const show = (next: HTMLElement, delay: number) => {
      dismiss()
      if (!getLabel(next)) return
      anchor = next
      timer = window.setTimeout(() => {
        const text = getLabel(next)
        if (!next.isConnected || !text || !next.getClientRects().length) return dismiss()
        setTooltip({ anchor: next, text })
        // Virtualized rows and menus can disappear without a pointerout or blur.
        observer = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) dismiss() })
        observer.observe(next)
      }, delay)
    }
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || event.buttons !== 0) return
      if (contains(bubbleRef.current, event.target)) return cancelTimer()
      const next = getAnchor(event.target)
      if (!next || contains(next, event.relatedTarget)) return
      if (next === anchor && bubbleRef.current) return cancelTimer()
      show(next, 450)
    }
    const onPointerOut = (event: PointerEvent) => {
      const bubble = bubbleRef.current
      if (!anchor || (!contains(anchor, event.target) && !contains(bubble, event.target))) return
      if (contains(anchor, event.relatedTarget) || contains(bubble, event.relatedTarget)) return
      cancelTimer()
      if (bubble) timer = window.setTimeout(dismiss, 100)
      else dismiss()
    }
    const onFocusIn = (event: FocusEvent) => {
      const next = getAnchor(event.target)
      if (next?.matches(':focus-visible')) show(next, 0)
    }
    const onFocusOut = (event: FocusEvent) => { if (contains(anchor, event.target) && !contains(anchor, event.relatedTarget)) dismiss() }
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') dismiss() }

    document.addEventListener('pointerover', onPointerOver, true)
    document.addEventListener('pointerout', onPointerOut, true)
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('click', dismiss, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('focusout', onFocusOut, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('blur', dismiss)
    return () => {
      cancelTimer()
      observer?.disconnect()
      document.removeEventListener('pointerover', onPointerOver, true)
      document.removeEventListener('pointerout', onPointerOut, true)
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('click', dismiss, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('focusout', onFocusOut, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
    }
  }, [])

  useLayoutEffect(() => {
    const bubble = bubbleRef.current
    if (!tooltip || !bubble) return
    if (useTopLayer && !bubble.matches(':popover-open')) bubble.showPopover()
    const rect = tooltip.anchor.getBoundingClientRect()
    const { offsetWidth: width, offsetHeight: height } = bubble
    const below = rect.bottom + gap
    const above = rect.top - gap - height
    const placeAbove = below + height > window.innerHeight - gutter && above >= gutter
    const top = Math.max(gutter, Math.min(placeAbove ? above : below, window.innerHeight - gutter - height))
    const left = Math.max(gutter, Math.min(rect.left + (rect.width - width) / 2, window.innerWidth - gutter - width))
    bubble.style.top = `${top}px`
    bubble.style.left = `${left}px`
  }, [tooltip, useTopLayer])

  if (!tooltip) return null
  const background = enabled
    ? opaqueAppBackground(getThemeModeColor(theme.colors.settingsCustomThemesCardBg, dark), dark)
    : dark ? '#171717' : '#fff'
  const color = enabled ? getThemeModeColor(theme.colors.toolJobsPrimaryText, dark) : dark ? '#fafafa' : '#171717'
  // Keep modal tooltips in the dialog's interactive subtree; the top layer escapes its scroll clip.
  const container = tooltip.anchor.closest('dialog[open]') || document.body
  return createPortal(
    <div ref={bubbleRef} role='tooltip' popover={useTopLayer ? 'manual' : undefined} className='app-button-tooltip'
      style={{ backgroundColor: background, color }}>
      {tooltip.text}
    </div>, container
  )
}
