import { recordSentMessage } from '../ChatPane/sentMessageHistory'

/** Admission is synchronous; later server failures use the existing chat error surface. */
export function submitMessageDraft(
  rawContent: string,
  disabled: boolean,
  submit: (() => boolean) | undefined,
  onAccepted: () => void
): boolean {
  if (disabled || submit?.() !== true) return false
  recordSentMessage(rawContent)
  onAccepted()
  return true
}
