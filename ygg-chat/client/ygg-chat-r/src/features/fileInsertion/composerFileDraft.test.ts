import { describe, expect, it } from 'vitest'
import { applyComposerFileDraftChange, copyComposerFileDraftRange, editComposerFileDraft, insertComposerFileDraft, projectComposerFileDraft } from './composerFileDraft'
import { formatFileInsertion, insertFileText, mapOutsideFileInsertions } from './fileInsertion'

const first = formatFileInsertion('notes.md', '# Heading\nUse @keep.md\n```\nx\n```')
const second = formatFileInsertion('data.json', '{"n": 1}')

function names(value: string) {
  return projectComposerFileDraft(value).files.map(file => file.name)
}

describe('composer file draft', () => {
  it('projects existing saved Markdown blocks to inline chips without exposing the bodies', () => {
    const canonical = insertFileText('Before replace after', `${first}\n\n${second}`, 7, 14).value
    const draft = projectComposerFileDraft(canonical)
    const [a, b] = draft.files
    expect(draft.value).toBe(`Before ${a.label}${b.label} after`)
    expect(a.content).toBe('# Heading\nUse @keep.md\n```\nx\n```')
    expect(a.block).toBe(first)
    expect(b.block).toBe(second)
    expect(copyComposerFileDraftRange(draft, 0, draft.value.length)).toBe(canonical)
  })

  it('keeps normal code pastes, including a file example inside a longer fence, as ordinary text', () => {
    for (const value of ['```\nhello\n```', `\x60\x60\x60\x60\x60md\n${first}\n\x60\x60\x60\x60\x60`, '```\nFile: example.txt\n\nunfinished']) {
      expect(projectComposerFileDraft(value)).toEqual({ value, files: [] })
    }
  })

  it('inserts multiple files at the visible selection and returns the visible caret', () => {
    const draft = projectComposerFileDraft(`Before \n${first}\n replace after`)
    const start = draft.value.indexOf('replace')
    const result = insertComposerFileDraft(draft, second, start, start + 'replace'.length)
    const next = projectComposerFileDraft(result.value)
    expect(names(result.value)).toEqual(['notes.md', 'data.json'])
    expect(result.cursor).toBe(next.files[1].end)
    expect(result.displayValue?.slice(result.cursor)).toBe(' after')
    expect(mapOutsideFileInsertions(result.value, text => text.replaceAll('@keep.md', 'oops'))).toBe(result.value)
  })

  it('deletes one whole attachment when Backspace edits the end of a repeated chip', () => {
    const other = formatFileInsertion('notes.md', 'Second file')
    const draft = projectComposerFileDraft(`${first}\n\n${other}`)
    const cursor = draft.files[0].end - 1
    const result = applyComposerFileDraftChange(draft, draft.value.slice(0, cursor) + draft.value.slice(cursor + 1), cursor)
    expect(result).toEqual({ value: other, cursor: 0 })
  })

  it('preserves attachments when editing adjacent prose and keeps escaped filename spaces in the display only', () => {
    const block = formatFileInsertion('The report.csv', 'a,b')
    const draft = projectComposerFileDraft(`See \n${block}\n please`)
    const chip = draft.files[0]
    const inserted = applyComposerFileDraftChange(draft, `See \n${draft.value.slice(4)}`, 5)
    expect(inserted.value).toBe(`See \n\n${block}\n please`)
    expect(chip.label).toContain('The\u00a0report.csv')
    expect(copyComposerFileDraftRange(draft, chip.start + 1, chip.end - 1)).toBe(block)
    expect(editComposerFileDraft(draft, chip.start + 1, chip.end - 1, 'this')).toEqual({ value: 'See this please', cursor: 8 })
  })
})
