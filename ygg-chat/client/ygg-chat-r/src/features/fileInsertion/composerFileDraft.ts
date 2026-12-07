export type DraftFile = {
  block: string
  name: string
  content: string
  label: string
  start: number
  end: number
}

export type ComposerFileDraft = { value: string; files: DraftFile[] }

type DraftPart = string | DraftFile

// Reserve space for the icon and its gap in both the native textarea and the chip overlay.
export const COMPOSER_FILE_LABEL_PREFIX = '\u200b\u2007\u2007\u2007\u2007'
export const COMPOSER_FILE_LABEL_SUFFIX = '\u00a0\u00a0\u200b'

/** Keep the persisted Markdown draft as the source of truth; only the textarea sees labels. */
export function projectComposerFileDraft(value: string): ComposerFileDraft {
  const files: DraftFile[] = []
  if (!value.includes('\nFile: ')) return { value, files }

  const lines = value.split('\n')
  const display: string[] = []
  let offset = 0
  let plainStart = 0
  let displayLength = 0
  let open: { fence: string; start: number; header: number; imported: boolean } | undefined
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!open) {
      const match = /^ {0,3}(`{3,}(?!`)|~{3,})(.*)$/.exec(line)
      if (match && (match[1][0] === '~' || !match[2].includes('`'))) {
        open = {
          fence: match[1], start: offset, header: i + 1,
          imported: line === match[1] && line[0] === '`' &&
            !!lines[i + 1]?.startsWith('File: ') && lines[i + 2] === '',
        }
      }
    } else {
      const closing = /^ {0,3}(`{3,}|~{3,})[\t ]*$/.exec(line)?.[1]
      if (closing?.[0] === open.fence[0] && closing.length >= open.fence.length) {
        if (open.imported && line === open.fence && i > open.header + 2) {
          const end = offset + line.length
          const plain = value.slice(plainStart, Math.max(plainStart, open.start - 1))
          const name = lines[open.header].slice('File: '.length)
          const label = `${COMPOSER_FILE_LABEL_PREFIX}${name.replace(/ /g, '\u00a0')}${COMPOSER_FILE_LABEL_SUFFIX}`
          const start = displayLength + plain.length
          files.push({ block: value.slice(open.start, end), name, content: lines.slice(open.header + 2, i).join('\n'), label, start, end: start + label.length })
          display.push(plain, label)
          displayLength = start + label.length
          // Hide just the fence separators, leaving any additional draft newlines visible.
          plainStart = end + (value[end] === '\n' ? 1 : 0)
        }
        open = undefined
      }
    }
    offset += line.length + 1
  }
  if (!files.length) return { value, files }
  display.push(value.slice(plainStart))
  return { value: display.join(''), files }
}

function sliceParts(draft: ComposerFileDraft, start: number, end: number): DraftPart[] {
  const parts: DraftPart[] = []
  let cursor = start
  for (const file of draft.files) {
    if (file.end <= start) continue
    if (file.start >= end) break
    parts.push(draft.value.slice(cursor, file.start), file)
    cursor = file.end
  }
  parts.push(draft.value.slice(cursor, end))
  return parts.filter(Boolean)
}

function serialize(parts: DraftPart[]) {
  let previous: DraftPart | undefined
  return parts.map(part => {
    let separator = ''
    if (previous && (typeof previous !== 'string' || typeof part !== 'string')) {
      separator = typeof previous !== 'string' && typeof part !== 'string' ? '\n\n' : '\n'
    }
    previous = part
    return separator + (typeof part === 'string' ? part : part.block)
  }).join('')
}

/** Replace a visible range. Touching any of a chip replaces the entire attachment. */
export function editComposerFileDraft(draft: ComposerFileDraft, start: number, end: number, replacement: string | ComposerFileDraft) {
  for (const file of draft.files) {
    if (start === end && start > file.start && start < file.end) {
      start = end = file.end
      break
    }
    if (start > file.start && start < file.end) start = file.start
    if (end > file.start && end < file.end) end = file.end
  }
  const inserted = typeof replacement === 'string' ? (replacement ? [replacement] : []) : sliceParts(replacement, 0, replacement.value.length)
  const before = sliceParts(draft, 0, start)
  const after = sliceParts(draft, end, draft.value.length)
  return { value: serialize([...before, ...inserted, ...after]), cursor: start + (typeof replacement === 'string' ? replacement.length : replacement.value.length) }
}

/** Anchor the diff to the post-edit caret, so repeated text/filenames resolve to the edited occurrence. */
export function applyComposerFileDraftChange(draft: ComposerFileDraft, next: string, cursor: number) {
  if (!draft.files.length) return { value: next, cursor }
  let suffix = 0
  while (suffix < next.length - cursor && suffix < draft.value.length &&
    next[next.length - 1 - suffix] === draft.value[draft.value.length - 1 - suffix]) suffix++
  let start = 0
  while (start < cursor && start < draft.value.length - suffix && next[start] === draft.value[start]) start++
  return editComposerFileDraft(draft, start, draft.value.length - suffix, next.slice(start, next.length - suffix))
}

export function copyComposerFileDraftRange(draft: ComposerFileDraft, start: number, end: number) {
  return start === end ? '' : serialize(sliceParts(draft, start, end))
}

export function insertComposerFileDraft(draft: ComposerFileDraft, text: string, start: number, end: number) {
  const next = editComposerFileDraft(draft, start, end, projectComposerFileDraft(text))
  return { ...next, displayValue: projectComposerFileDraft(next.value).value }
}
