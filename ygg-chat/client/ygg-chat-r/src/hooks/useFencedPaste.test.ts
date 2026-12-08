import type { ClipboardEvent, KeyboardEvent } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const host = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  cursor: 0,
  effects: [] as (() => void)[],
  layoutEffects: [] as (() => void)[],
}))
vi.mock('react', () => ({
  useRef: (initial: unknown) => (host.refs[host.cursor++] ??= { current: initial }),
  useEffect: (effect: () => void) => host.effects.push(effect),
  useLayoutEffect: (effect: () => void) => host.layoutEffects.push(effect),
}))

import { useFencedPaste } from './useFencedPaste'

const keyV = (modifiers: Partial<KeyboardEvent<HTMLTextAreaElement>>) => ({
  code: 'KeyV', nativeEvent: {}, currentTarget: textarea, preventDefault: vi.fn(), ...modifiers,
} as KeyboardEvent<HTMLTextAreaElement>)

const paste = (textarea: HTMLTextAreaElement, text: string, types: string[] = [], defaultPrevented = false) => ({
  currentTarget: textarea,
  clipboardData: { getData: () => text, files: types.map(type => ({ type })) },
  defaultPrevented,
  preventDefault: vi.fn(),
} as unknown as ClipboardEvent<HTMLTextAreaElement>)

let textarea: HTMLTextAreaElement
let listeners: Map<string, (event: Partial<globalThis.KeyboardEvent>) => void>

const render = (applyChange?: (value: string, cursor: number) => void) => {
  host.cursor = 0
  const handlers = useFencedPaste(textarea.value, applyChange)
  host.effects.splice(0).forEach(effect => effect())
  host.layoutEffects.splice(0).forEach(effect => effect())
  return handlers
}

beforeEach(() => {
  host.refs = []
  textarea = { value: 'Before replace after', selectionStart: 7, selectionEnd: 14, setSelectionRange: vi.fn() } as unknown as HTMLTextAreaElement
  listeners = new Map()
  vi.stubGlobal('window', {
    addEventListener: (name: string, listener: (event: Partial<globalThis.KeyboardEvent>) => void) => listeners.set(name, listener),
  })
  vi.stubGlobal('document', { activeElement: textarea })
  vi.stubGlobal('navigator', { platform: 'Win32' })
})
afterEach(() => vi.unstubAllGlobals())

describe('fenced paste', () => {
  it.each([{ ctrlKey: true }, { metaKey: true }])('replaces the selection and places the caret after a newline with %j', modifiers => {
    const applyChange = vi.fn((value: string) => { textarea.value = value })
    const handlers = render(applyChange)
    handlers.onKeyDown(keyV({ ...modifiers, shiftKey: true }))
    listeners.get('keyup')?.({ key: 'Shift' })
    const event = paste(textarea, 'line 1\r\n```\r\nline 2')
    handlers.onPaste(event)

    const insertion = 'Before \n````\nline 1\n```\nline 2\n````\n'
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(applyChange).toHaveBeenCalledWith(`${insertion} after`, insertion.length)
    expect(textarea.setSelectionRange).not.toHaveBeenCalled()
    render(applyChange)
    expect(textarea.setSelectionRange).toHaveBeenCalledWith(insertion.length, insertion.length)
  })

  it('keeps the Shift-key fallback for native paste', () => {
    const applyChange = vi.fn()
    const handlers = render(applyChange)
    listeners.get('keydown')?.({ key: 'Shift' })
    handlers.onPaste(paste(textarea, 'sample'))
    expect(applyChange).toHaveBeenCalledOnce()
  })

  it('lets ordinary paste through after consuming the shortcut', () => {
    const applyChange = vi.fn()
    const handlers = render(applyChange)
    handlers.onKeyDown(keyV({ ctrlKey: true, shiftKey: true }))
    handlers.onPaste(paste(textarea, 'first'))
    const ordinaryPaste = paste(textarea, 'second')
    handlers.onPaste(ordinaryPaste)
    expect(applyChange).toHaveBeenCalledOnce()
    expect(ordinaryPaste.preventDefault).not.toHaveBeenCalled()
  })

  it('starts each repeated paste on the line left by the previous paste', () => {
    textarea.value = ''
    textarea.selectionStart = textarea.selectionEnd = 0
    vi.mocked(textarea.setSelectionRange).mockImplementation((start, end) => {
      textarea.selectionStart = start ?? 0
      textarea.selectionEnd = end ?? 0
    })
    const applyChange = vi.fn((value: string) => { textarea.value = value })

    for (const text of ['first', 'second']) {
      const handlers = render(applyChange)
      handlers.onKeyDown(keyV({ ctrlKey: true, shiftKey: true }))
      handlers.onPaste(paste(textarea, text))
    }
    render(applyChange)
    expect(textarea.value).toBe('```\nfirst\n```\n```\nsecond\n```\n')
    expect(textarea.selectionStart).toBe(textarea.value.length)
  })

  it('leaves paste alone if the textarea does not accept changes', () => {
    const handlers = render()
    handlers.onKeyDown(keyV({ ctrlKey: true, shiftKey: true }))
    const event = paste(textarea, 'sample')
    handlers.onPaste(event)
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it.each([
    ['image-only', '', ['image/png'], false],
    ['file with a text payload', '/file.txt', ['text/plain'], false],
    ['already handled paste', 'sample', [], true],
  ] as const)('lets %s fall through', (_name, text, types, defaultPrevented) => {
    const applyChange = vi.fn()
    const handlers = render(applyChange)
    handlers.onKeyDown(keyV({ ctrlKey: true, shiftKey: true }))
    const event = paste(textarea, text, [...types], defaultPrevented)
    handlers.onPaste(event)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(applyChange).not.toHaveBeenCalled()
  })

  it('clears the pending shortcut on blur', () => {
    const applyChange = vi.fn()
    const handlers = render(applyChange)
    handlers.onKeyDown(keyV({ ctrlKey: true, shiftKey: true }))
    handlers.onBlur()
    handlers.onPaste(paste(textarea, 'sample'))
    expect(applyChange).not.toHaveBeenCalled()
  })
})

describe('macOS Electron shortcut', () => {
  const shortcut = () => keyV({ metaKey: true, shiftKey: true })

  const setClipboard = (readText: () => Promise<string>) =>
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { readText } })

  it('reads clipboard text exactly once and inserts a fenced block without a paste event', async () => {
    const readText = vi.fn(async () => 'sample\r\ntext')
    setClipboard(readText)
    const applyChange = vi.fn((next: string) => { textarea.value = next })
    const handlers = render(applyChange)
    const event = shortcut()
    handlers.onKeyDown(event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(readText).toHaveBeenCalledOnce()
    listeners.get('keyup')?.({ key: 'V', code: 'KeyV' })
    await Promise.resolve()

    const inserted = 'Before \n```\nsample\ntext\n```\n'
    expect(applyChange).toHaveBeenCalledOnce()
    expect(applyChange).toHaveBeenCalledWith(`${inserted} after`, inserted.length)
    render(applyChange)
    expect(textarea.setSelectionRange).toHaveBeenCalledWith(inserted.length, inserted.length)
  })

  it.each([
    { metaKey: true },
    { metaKey: true, shiftKey: true, altKey: true },
    { ctrlKey: true, shiftKey: true },
    { metaKey: true, shiftKey: true, defaultPrevented: true },
  ])('does not start a clipboard read for %j', modifiers => {
    const readText = vi.fn(async () => 'sample')
    setClipboard(readText)
    const event = keyV(modifiers)
    render(vi.fn()).onKeyDown(event)
    expect(readText).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it.each([
    ['a draft edit', () => { textarea.value = 'edited' }],
    ['a moved caret', () => { textarea.selectionEnd = 15 }],
    ['blur and refocus', (handlers: ReturnType<typeof useFencedPaste>) => { handlers.onBlur() }],
  ] as const)('discards an in-flight result after %s', async (_label, interrupt) => {
    setClipboard(async () => 'sample')
    const applyChange = vi.fn()
    const handlers = render(applyChange)
    handlers.onKeyDown(shortcut())
    interrupt(handlers)
    await Promise.resolve()
    expect(applyChange).not.toHaveBeenCalled()
  })

  it('only applies the latest overlapping shortcut request', async () => {
    const readText = vi.fn<() => Promise<string>>().mockResolvedValueOnce('older').mockResolvedValueOnce('newer')
    setClipboard(readText)
    const applyChange = vi.fn()
    const handlers = render(applyChange)
    handlers.onKeyDown(shortcut())
    handlers.onKeyDown(shortcut())
    await Promise.resolve()
    expect(applyChange).toHaveBeenCalledOnce()
    expect(applyChange.mock.calls[0][0]).toContain('newer')
  })

  it('keeps the draft untouched when the clipboard is empty or the user denies access', async () => {
    setClipboard(vi.fn<() => Promise<string>>().mockResolvedValueOnce('').mockRejectedValueOnce(new Error('Denied')))
    const applyChange = vi.fn()
    const handlers = render(applyChange)
    handlers.onKeyDown(shortcut())
    await Promise.resolve()
    handlers.onKeyDown(shortcut())
    await Promise.resolve()
    expect(applyChange).not.toHaveBeenCalled()
  })
})
