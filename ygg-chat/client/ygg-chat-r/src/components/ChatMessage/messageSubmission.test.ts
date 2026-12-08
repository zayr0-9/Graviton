import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearSentMessageHistoryForTests, getSentMessageHistory, recordSentMessage } from '../ChatPane/sentMessageHistory'
import { submitMessageDraft } from './messageSubmission'

describe('message draft admission', () => {
  beforeEach(() => clearSentMessageHistoryForTests())

  it.each(['Explain', 'branch', 'summary branch'])('%s preserves the draft until explicitly accepted and records only the raw text', () => {
    const rawContent = '  Keep this prompt\n'
    const draft = { open: true, text: rawContent, selectedText: 'source', images: ['image'] }
    const clear = vi.fn(() => { draft.open = false; draft.text = ''; draft.selectedText = ''; draft.images = [] })
    const rejected = vi.fn(() => false)
    recordSentMessage('Earlier composer message')
    expect(submitMessageDraft(draft.text, false, rejected, clear)).toBe(false)
    expect(submitMessageDraft(draft.text, false, undefined, clear)).toBe(false)
    expect(clear).not.toHaveBeenCalled()
    expect(draft).toEqual({ open: true, text: rawContent, selectedText: 'source', images: ['image'] })
    expect(getSentMessageHistory()).toEqual(['Earlier composer message'])

    const accepted = vi.fn((_payload: string) => true)
    expect(submitMessageDraft(draft.text, false, () => accepted(`${draft.text.trim()}\nGenerated context`), clear)).toBe(true)
    expect(accepted.mock.calls).toEqual([['Keep this prompt\nGenerated context']])
    expect(clear).toHaveBeenCalledTimes(1)
    expect(getSentMessageHistory()).toEqual(['Earlier composer message', rawContent])
  })

  it('blocks keyboard admission as well as disabled buttons, then allows the same draft', () => {
    const submit = vi.fn(() => true)
    const clear = vi.fn()
    expect(submitMessageDraft('draft', true, submit, clear)).toBe(false)
    expect(submit).not.toHaveBeenCalled()
    expect(clear).not.toHaveBeenCalled()
    expect(getSentMessageHistory()).toEqual([])
    expect(submitMessageDraft('draft', false, submit, clear)).toBe(true)
    expect(getSentMessageHistory()).toEqual(['draft'])
  })

  it('checks the latest readiness after asynchronous image preparation', async () => {
    let ready!: () => void
    const preparation = new Promise<void>(resolve => { ready = resolve })
    const latest = { disabled: false, submit: vi.fn(() => true) }
    const clear = vi.fn()
    const save = async () => {
      await preparation
      return submitMessageDraft('draft', latest.disabled, latest.submit, clear)
    }
    const pending = save()
    latest.disabled = true
    ready()
    expect(await pending).toBe(false)
    expect(latest.submit).not.toHaveBeenCalled()
    expect(clear).not.toHaveBeenCalled()
  })
})
