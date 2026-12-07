import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Braces, File, FileBadge, FileCode, FileSpreadsheet, FileText, FileType, NotebookText, Terminal } from 'lucide-react'
import { useHoverIntent } from '../../hooks/useHoverIntent'
import { COMPOSER_FILE_LABEL_PREFIX, COMPOSER_FILE_LABEL_SUFFIX, type ComposerFileDraft, type DraftFile } from '../../features/fileInsertion/composerFileDraft'
import './composerFileChips.css'

type Preview = { file: DraftFile; anchor: HTMLSpanElement; pinned: boolean }

function getFileIcon(name: string) {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return File
  switch (name.slice(dot + 1).toLowerCase()) {
    case 'xlsx': case 'xls': case 'csv': case 'tsv': return FileSpreadsheet
    case 'pdf': return FileBadge
    case 'docx': case 'doc': case 'rtf': return FileType
    case 'txt': return FileText
    case 'md': case 'markdown': return NotebookText
    case 'json': case 'jsonl': case 'yaml': case 'yml': case 'toml': return Braces
    case 'log': case 'sh': case 'bash': case 'zsh': return Terminal
    case 'js': case 'ts': case 'jsx': case 'tsx': case 'py': case 'html': case 'css': case 'xml': return FileCode
    default: return File
  }
}

export function ComposerFileChips({ draft, inputRef, themeStyle }: {
  draft: ComposerFileDraft
  inputRef: RefObject<HTMLTextAreaElement | null>
  themeStyle?: CSSProperties
}) {
  const clipRef = useRef<HTMLDivElement>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [position, setPosition] = useState<CSSProperties>()
  const id = useId()
  const active = preview && draft.files.includes(preview.file) ? preview : null
  const hover = useHoverIntent({ enabled: !!active, getTargetRect: () => previewRef.current?.getBoundingClientRect() ?? null })
  const skipFocus = useRef(false)

  // Match the textarea's text flow, insets and native scroll position without intercepting text edits.
  useLayoutEffect(() => {
    const input = inputRef.current
    const clip = clipRef.current
    const mirror = mirrorRef.current
    if (!input || !clip || !mirror) return
    const scroll = () => {
      mirror.style.translate = `${-input.scrollLeft}px ${-input.scrollTop}px`
    }
    const resize = () => {
      const style = getComputedStyle(input)
      Object.assign(clip.style, {
        left: `${input.offsetLeft + input.clientLeft}px`, top: `${input.offsetTop + input.clientTop}px`,
        width: `${input.clientWidth}px`, height: `${input.clientHeight}px`,
      })
      Object.assign(mirror.style, {
        fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight,
        fontStyle: style.fontStyle, lineHeight: style.lineHeight, padding: style.padding,
        letterSpacing: style.letterSpacing, wordSpacing: style.wordSpacing, textAlign: style.textAlign,
        direction: style.direction, tabSize: style.tabSize, whiteSpace: style.whiteSpace,
        overflowWrap: style.overflowWrap, wordBreak: style.wordBreak,
      })
      scroll()
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(input)
    input.addEventListener('scroll', scroll, { passive: true })
    window.addEventListener('resize', resize)
    return () => {
      observer.disconnect()
      input.removeEventListener('scroll', scroll)
      window.removeEventListener('resize', resize)
    }
  }, [inputRef, draft])

  useLayoutEffect(() => {
    if (!active) return
    const update = () => {
      const anchor = active.anchor.getBoundingClientRect()
      const clip = clipRef.current?.getBoundingClientRect()
      if (!clip || anchor.bottom <= clip.top || anchor.top >= clip.bottom) {
        setPreview(null)
        return
      }
      const margin = 8
      const width = Math.min(368, window.innerWidth - margin * 2)
      const above = anchor.top - margin * 2
      const below = window.innerHeight - anchor.bottom - margin * 2
      const opensUp = above >= Math.min(260, below)
      const center = (anchor.left + anchor.right) / 2
      const left = Math.max(margin, Math.min(center - width / 2, window.innerWidth - margin - width))
      setPosition({
        left, width, maxHeight: Math.min(260, opensUp ? above : below),
        ...(opensUp ? { bottom: window.innerHeight - anchor.top + margin } : { top: anchor.bottom + margin }),
        transformOrigin: `${Math.max(margin, Math.min(center - left, width - margin))}px ${opensUp ? 'bottom' : 'top'}`,
      })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [active])

  useEffect(() => {
    if (!active) return
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !active.anchor.contains(event.target) && !previewRef.current?.contains(event.target)) {
        hover.cancel()
        setPreview(null)
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      hover.cancel()
      if (previewRef.current?.contains(document.activeElement)) {
        skipFocus.current = true
        active.anchor.focus({ preventScroll: true })
        skipFocus.current = false
      }
      setPreview(null)
    }
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('keydown', escape)
    }
  }, [active, hover])

  const focusPanel = useRef(false)
  useLayoutEffect(() => {
    if (!active?.pinned || !focusPanel.current) return
    focusPanel.current = false
    previewRef.current?.focus({ preventScroll: true })
  }, [active])

  const leave = () => {
    if (!active?.pinned && document.activeElement !== active?.anchor) hover.run(() => setPreview(null))
  }
  let end = 0
  return (
    <>
      <div ref={clipRef} className='composer-file-clip' style={themeStyle}>
        <div ref={mirrorRef} className='composer-file-mirror'>
          {draft.files.map((file, index) => {
            const text = draft.value.slice(end, file.start)
            end = file.end
            const isActive = active?.file === file
            const Icon = getFileIcon(file.name)
            const toggle = (anchor: HTMLSpanElement, keyboard: boolean) => {
              hover.cancel()
              focusPanel.current = keyboard && !(isActive && active.pinned)
              setPreview(isActive && active.pinned ? null : { file, anchor, pinned: true })
            }
            return (
              <Fragment key={index}>
                <span aria-hidden='true'>{text}</span>
                <span
                  className='composer-file-chip'
                  role='button'
                  tabIndex={0}
                  aria-label={`Preview ${file.name}`}
                  aria-expanded={isActive}
                  aria-controls={isActive ? id : undefined}
                  onPointerEnter={event => {
                    if (event.pointerType === 'touch' || active?.pinned) return
                    const anchor = event.currentTarget
                    hover.run(() => setPreview(isActive ? active : { file, anchor, pinned: false }))
                  }}
                  onPointerLeave={() => {
                    if (isActive) leave()
                    else hover.cancel()
                  }}
                  onFocus={event => {
                    if (skipFocus.current) return
                    hover.cancel()
                    const anchor = event.currentTarget
                    const rect = anchor.getBoundingClientRect()
                    const clip = clipRef.current?.getBoundingClientRect()
                    const input = inputRef.current
                    if (clip && input) {
                      input.scrollTop += Math.min(0, rect.top - clip.top) + Math.max(0, rect.bottom - clip.bottom)
                      if (mirrorRef.current) mirrorRef.current.style.translate = `${-input.scrollLeft}px ${-input.scrollTop}px`
                      if (clipRef.current) clipRef.current.scrollTop = 0
                    }
                    setPreview(isActive ? active : { file, anchor, pinned: false })
                  }}
                  onBlur={event => {
                    if (isActive && event.relatedTarget !== previewRef.current) setPreview(null)
                  }}
                  onClick={event => toggle(event.currentTarget, false)}
                  onKeyDown={event => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    toggle(event.currentTarget, true)
                  }}
                >
                  {file.label.slice(0, 2)}
                  <span className='composer-file-pill'>
                    <Icon className='composer-file-icon' strokeWidth={2} aria-hidden='true' />
                    {file.label.slice(2, COMPOSER_FILE_LABEL_PREFIX.length)}
                    <span className='composer-file-name'>{file.label.slice(COMPOSER_FILE_LABEL_PREFIX.length, -COMPOSER_FILE_LABEL_SUFFIX.length)}</span>
                    {COMPOSER_FILE_LABEL_SUFFIX[0]}
                  </span>
                  {file.label.slice(-2)}
                </span>
              </Fragment>
            )
          })}
          <span aria-hidden='true'>{draft.value.slice(end)}{'\u200b'}</span>
        </div>
      </div>
      {active && createPortal(
        <div
          key={draft.files.indexOf(active.file)}
          ref={previewRef}
          id={id}
          role='dialog'
          aria-labelledby={`${id}-name`}
          tabIndex={active.pinned ? 0 : -1}
          className='composer-file-preview slash-cloud'
          data-pinned={active.pinned}
          style={{ ...themeStyle, ...position }}
          onPointerEnter={hover.cancel}
          onPointerLeave={leave}
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== active.anchor) setPreview(null)
          }}
        >
          <div id={`${id}-name`} className='composer-file-preview-name'>{active.file.name}</div>
          <pre className='composer-file-preview-content'>{active.file.content}</pre>
        </div>,
        document.body,
      )}
    </>
  )
}
