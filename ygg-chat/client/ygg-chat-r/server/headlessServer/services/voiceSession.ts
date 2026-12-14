import { randomUUID } from 'node:crypto'
import type { HeadlessStreamEvent } from '../../../../../shared/headlessApi.js'
import { isVoiceDelegation, type VoiceEntry, type VoiceScope, type VoiceStart, type VoiceUpdate } from '../../../../../shared/voice.js'
import { getAuthManager } from '../../auth/runtime.js'
import type { VoiceRepo } from '../persistence/voiceRepo.js'
import { createLiveCall, LiveSideband, VoiceError } from './liveVoice.js'
import type { ProviderRouter } from './providerRouter.js'
import { reportTool, summarizeVoice, visibleVoiceText, voiceIntent, VoiceProgress, voiceRequest, voiceText, VOICE_ROUTING_MODEL,
  type VoiceIntent, type VoiceTurn } from './voiceContext.js'

/** Match one delegation to one finalized spoken turn, in either event order. Never
 * execute generated delegation text, context appends, or unfinished captions. */
export class SpokenTurns {
  private readonly seen = new Set<string>()
  private inputId?: string
  private turn?: { id?: string; text: string; at: number }
  private lastFinal?: { text: string; at: number }
  private pending?: { id: string; turnId?: string; at: number }
  private timer?: ReturnType<typeof setTimeout>
  private partial = { user: '', assistant: '' }
  constructor(private readonly send: (event: VoiceUpdate) => void,
    private readonly commit: (role: 'user' | 'assistant', text: string) => void,
    private readonly handoff: (text: string) => void = () => {}) {}

  private cancelHandoff() {
    clearTimeout(this.timer)
    if (!this.pending) return
    this.pending = undefined
    this.handoff('No final transcript. Nothing was sent to the execution agent.')
  }

  receive(event: any) {
    const now = Date.now()
    if (event.type === 'turn.created' && event.turn?.role === 'user' && typeof event.turn.id === 'string') {
      const id = event.turn.id
      if (!id || this.seen.has(`turn:${id}`) || this.inputId === id) return
      if (this.pending?.turnId !== id) this.cancelHandoff()
      this.turn = undefined
      this.inputId = id
      return
    }
    if (event.type === 'input_transcript.added' || event.type === 'output_transcript.added') {
      const role = event.type === 'input_transcript.added' ? 'user' : 'assistant'
      if (typeof event.item?.text !== 'string') return
      if (role === 'user' && !this.partial.user) this.turn = undefined
      this.partial[role] = (this.partial[role] + event.item.text).slice(-12000)
      this.send({ type: 'partial', role, text: this.partial[role] })
      return
    }
    if (event.type === 'turn.done') {
      const { role, transcript, id } = event.turn ?? {}
      if ((role !== 'user' && role !== 'assistant') || typeof transcript !== 'string') return
      if (id && this.seen.has(`turn:${id}`)) return
      if (role === 'user') {
        if (this.inputId && this.inputId !== id) return
        this.inputId = undefined
        if (this.pending?.turnId && this.pending.turnId !== id) this.cancelHandoff()
      }
      if (id) this.seen.add(`turn:${id}`)
      const hadPartial = Boolean(this.partial[role as 'user' | 'assistant'])
      this.partial[role as 'user' | 'assistant'] = ''
      this.send({ type: 'partial', role, text: '' })
      const text = transcript.trim().slice(0, 12000)
      if (!text) {
        if (role === 'user') { this.cancelHandoff(); this.turn = undefined }
        return
      }
      if (role === 'user') {
        if (!id && !hadPartial && this.lastFinal?.text === text && now - this.lastFinal.at < 15000) return
        this.lastFinal = { text, at: now }
      }
      this.commit(role, text)
      if (role === 'user') this.turn = { id, text, at: now }
      else if (!this.pending) this.turn = undefined
    } else if (event.type === 'delegation.created') {
      const item = event.item
      if (!isVoiceDelegation(item) || this.seen.has(`item:${item.id}`)) return
      this.seen.add(`item:${item.id}`)
      if (this.pending || (!this.turn && !this.partial.user && !this.inputId)) return
      // The sideband can join between turn.created and the first caption. Bind
      // that partial to the provider's reference, never to an unrelated final.
      const turnId = this.inputId ?? this.turn?.id ?? (this.partial.user ? item.user_bidi_turn_id : undefined)
      if (item.user_bidi_turn_id && item.user_bidi_turn_id !== turnId) return
      if (this.turn && now - this.turn.at >= 15000) return
      if (turnId && this.seen.has(`handoff:${turnId}`)) return
      if (turnId) this.seen.add(`handoff:${turnId}`)
      this.pending = { id: item.id, turnId, at: now }
      if (!this.turn) this.timer = setTimeout(() => this.cancelHandoff(), 15000)
    } else return
    if (this.pending && this.turn) {
      if (now - this.pending.at >= 15000) { this.cancelHandoff(); return }
      clearTimeout(this.timer)
      const { id } = this.pending, { text } = this.turn
      this.pending = this.turn = undefined
      this.send({ type: 'delegate', id, text })
    }
  }

  clearPending(closing = false) {
    this.cancelHandoff()
    this.inputId = this.turn = undefined
    this.partial = { user: '', assistant: '' }
    if (!closing) for (const role of ['user', 'assistant'] as const) this.send({ type: 'partial', role, text: '' })
  }
}

export class VoiceSession {
  readonly id = randomUUID()
  readonly abort = new AbortController()
  readonly runs = new Map<string, string>()
  readonly progress = new VoiceProgress()
  readonly scope: VoiceScope
  private readonly turns: SpokenTurns
  private readonly hidden = new Set<string>()
  private readonly deadlines: ReturnType<typeof setTimeout>[] = []
  private readonly pending: string[] = []
  private readonly spokenRequests = new Set<string>()
  private readonly awaitingAdmission = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly queued = new Set<string>()
  private summary = ''
  private latest = ''
  private lastActivityAt = 0
  private readonly facts = new Map<string, string>()
  private readonly baseline = new Set<string>()
  private delegation?: string
  private recent: VoiceTurn[] = []
  private routing: Promise<void> = Promise.resolve()
  private judge?: (text: string, before: VoiceTurn[]) => Promise<VoiceIntent | undefined>
  private sink?: (event: VoiceUpdate) => void
  private sideband?: LiveSideband
  private connect?: Awaited<ReturnType<typeof createLiveCall>>['connect']
  active = false
  constructor(readonly owner: string, scope: VoiceScope, private readonly repo: VoiceRepo,
    private readonly done: () => void, private readonly changed: () => void) {
    this.scope = { conversationId: scope.conversationId, lineageId: scope.lineageId }
    this.deadlines.push(setTimeout(() => { if (!this.active) this.stop('Voice setup timed out.') }, 150000))
    this.turns = new SpokenTurns(event => {
      if (event.type === 'delegate') this.routing = this.routing.then(() => this.route(event.id, event.text)).catch(() => this.stop('Could not sync voice handoff.'))
      else this.sink?.(event)
    }, (role, text) => {
      this.entry(role, text)
      this.recent = [...this.recent, { role, text }].slice(-12)
    }, text => this.handoff(text))
  }

  // The voice model proposes a handoff; only the person's own finished request
  // starts work. Conversation it delegated anyway goes back to it to answer.
  private async route(delegation: string, text: string) {
    let at = this.recent.length
    while (at-- > 0) if (this.recent[at].role === 'user' && this.recent[at].text === text) break
    const before = at < 0 ? this.recent : this.recent.slice(0, at)
    const question = text.trim().replace(/[?.!]+$/, '').toLowerCase()
    const statusOnly = /^(?:(?:what(?:'s| is) (?:the |your )?|any )?(?:status|progress|updates?|status updates?|progress updates?)|how(?:'s| is) (?:it|that|the (?:build|task|work)) going|what are you (?:doing|working on)|are you (?:done|finished)|did (?:the )?(?:tests?|build) pass)$/.test(question)
    let intent: VoiceIntent | undefined = statusOnly ? { kind: 'talk' } : undefined
    if (!intent && this.judge) {
      try { intent = await this.judge(text, before) }
      catch { /* The voice model's own decision stands. */ }
      if (this.abort.signal.aborted) return
    }
    if (intent && intent.kind !== 'work') {
      this.entry('handoff', 'Kept in voice. Nothing was sent to the execution agent.')
      const known = [...new Set([...this.facts.values(), this.latest])].filter(Boolean).join(' ')
      this.sideband?.send(intent.kind === 'unclear'
        ? 'Not sent to the agent. It is unclear whether they want work done. Ask one short question to confirm, and delegate only after they say yes.'
        : `Not sent to the agent: this is conversation, not a request for work. Answer it yourself now. The agent is ${this.runs.size ? 'working' : 'idle, nothing is running'}.${known ? ` Last verified: ${voiceText(known, 1000)}` : ''} If you lack a fact, say so instead of checking.`,
      true, delegation)
      return
    }
    this.recent = at < 0 ? [] : this.recent.slice(at + 1)
    this.delegation = delegation
    const id = randomUUID()
    this.spokenRequests.add(id)
    this.awaitingAdmission.set(id, setTimeout(() => this.unconfirmed(id), 15000))
    this.handoff('Voice requested a handoff to the execution agent.')
    this.sideband?.send('Sent to the agent. Report only what it confirms.', false, delegation)
    this.sink?.({ type: 'delegate', id, text: voiceRequest(text, before, intent?.prompt) })
  }

  async prepare(start: VoiceStart, router: ProviderRouter, routingModels = [VOICE_ROUTING_MODEL]) {
    const sessionId = getAuthManager().snapshot('codex').sessionId
    if (!sessionId) throw new VoiceError('Sign in to OpenAI to use voice.')
    const unsubscribe = getAuthManager().subscribe(next => {
      if (next.sessionId !== sessionId || !['ready', 'refreshing'].includes(next.status)) this.stop('OpenAI sign-in changed.')
    })
    this.abort.signal.addEventListener('abort', unsubscribe, { once: true })
    const models = [...new Set(routingModels.filter(Boolean))]
    let failures = 0
    this.judge = async (text, before) => {
      if (!models.length) return undefined
      try {
        const intent = await voiceIntent(router, models[0], sessionId, { text, before, working: this.runs.size > 0 }, this.abort.signal)
        failures = 0
        return intent
      } catch (error) {
        // An unavailable or slow model must not delay every later handoff.
        if (!this.abort.signal.aborted && ++failures >= 2) { models.shift(); failures = 0 }
        throw error
      }
    }
    const { head, path } = this.repo.snapshot(this.scope)
    if (head !== start.anchor) throw new VoiceError('This branch changed. Select its latest message and try again.')
    for (const row of path) this.baseline.add(row.id)
    for (const run of this.repo.active(this.scope)) this.runs.set(run.id, run.model)
    const history = this.repo.history(this.scope, path)
    this.summary = await summarizeVoice(router, start, path, history, sessionId, this.abort.signal)
    this.abort.signal.throwIfAborted()
    const call = await createLiveCall(start.offer, this.summary, sessionId, this.abort.signal)
    this.abort.signal.throwIfAborted()
    this.connect = call.connect
    this.deadlines.push(setTimeout(() => { if (!this.sink) this.stop() }, 30000))
    return call.answer
  }

  listen(sink: (event: VoiceUpdate) => void) {
    if (!this.connect || this.sink) throw new VoiceError('Voice session unavailable.')
    this.sink = sink
    this.sideband = new LiveSideband(this.connect, {
      connected: () => {
        try {
          if (!this.active) {
            const { head, path } = this.repo.snapshot(this.scope, true)
            const history = this.repo.history(this.scope, path)
            if ([...this.baseline].some((id, index) => path[index]?.id !== id)) throw new VoiceError('Voice branch changed.')
            for (const row of path) this.baseline.add(row.id)
            this.repo.begin(this.scope, this.id, head, this.summary)
            this.active = true
            this.changed()
            sink({ type: 'ready', segment: this.id, entries: history.entries })
            // Transcript run entries outlive their streams. Only live work pauses voice auto-end.
            sink({ type: 'executor', working: this.runs.size > 0 })
            this.entry('start', 'Voice started')
            for (const [id, model] of this.runs) this.entry('run', model, id)
            if (this.runs.size && !this.latest) this.status('Agent is working.')
          } else {
            sink({ type: 'connection', reconnecting: false })
            const state = [...new Set([...this.facts.values(), this.latest])].filter(text => text && !this.pending.includes(text))
            if (state.length) this.sideband?.send(voiceText(state.join(' '), 1200))
          }
          for (const text of this.pending.splice(0)) this.sideband?.send(text)
        } catch { this.stop('Could not attach voice to this branch.') }
      },
      reconnecting: () => {
        this.turns.clearPending()
        sink({ type: 'connection', reconnecting: true })
      },
      failed: () => this.stop('OpenAI voice connection failed. Chat is still available.'),
      receive: event => this.turns.receive(event),
    })
    void this.sideband.open()
  }

  private entry(kind: VoiceEntry['kind'], text: string, streamId?: string, anchor = this.repo.head(this.scope)) {
    if (!this.active) return
    const entry = this.repo.append(this.id, anchor, kind, text, streamId)
    this.sink?.({ type: 'entry', entry })
  }

  private status(value: string, speak = false, display = false) {
    const text = voiceText(value)
    if (!text || (!speak && text === this.latest)) return
    this.latest = text
    if (display && this.active) this.entry('progress', text)
    if (!this.sideband?.send(text, speak, this.delegation)) {
      this.pending.push(text)
      if (this.pending.length > 16) this.pending.shift()
    }
  }

  // Only classification and a structured outcome leave the host. Never relay
  // shell arguments, stdout, stderr, paths or model-only tool content.
  check(kind: string, outcome: string) {
    const text = `${kind}: ${outcome}.`
    this.facts.set(kind, text)
    this.status(text, false, outcome !== 'running')
  }

  private handoff(text: string) {
    try { this.entry('handoff', text) }
    catch { this.stop('Could not sync voice handoff.') }
  }

  private settleAdmission(id: string) {
    clearTimeout(this.awaitingAdmission.get(id))
    return this.awaitingAdmission.delete(id)
  }

  unconfirmed(id: string) {
    if (this.settleAdmission(id)) this.handoff('Handoff not confirmed. Check the execution agent before retrying.')
  }

  queue(id: string, content: string) {
    if (this.queued.has(id)) return
    this.queued.add(id)
    if (this.spokenRequests.has(id)) {
      this.settleAdmission(id)
      this.handoff('Request queued for the execution agent.')
      return
    }
    try { this.status(`Queued for the agent, not yet read: ${content}`) }
    catch { this.stop('Voice connection lost.') }
  }

  successor(id: string, stream: string) {
    if (this.spokenRequests.delete(id)) {
      this.spokenRequests.add(stream)
      if (this.settleAdmission(id)) this.awaitingAdmission.set(stream, setTimeout(() => this.unconfirmed(stream), 15000))
    }
  }

  child(id: string, status: string) {
    if (this.progress.child(id)) this.status(`Subagent ${status}. Awaiting the agent’s summary.`, false, true)
  }

  report(args: Record<string, unknown>) {
    if (typeof args?.summary !== 'string' || !args.summary.trim()) throw new VoiceError('A short progress summary is required.')
    const text = [args.summary, typeof args.next === 'string' && `Next: ${args.next}`,
      typeof args.blocker === 'string' && args.blocker && `Blocked: ${args.blocker}`].filter(Boolean).join(' ')
    this.facts.set('progress', voiceText(text))
    this.status(text, Boolean(args.blocker), true)
    this.progress.acknowledge()
    return 'Progress delivered to voice. Continue the task.'
  }

  observe(stream: string, event: HeadlessStreamEvent) {
    if (event.type === 'started') {
      const wasIdle = this.runs.size === 0
      this.runs.set(stream, event.modelName)
      if (this.active && wasIdle) this.sink?.({ type: 'executor', working: true })
      this.facts.clear()
      this.entry('run', event.modelName, stream)
      if (this.spokenRequests.has(stream)) {
        this.settleAdmission(stream)
        this.handoff('Execution agent started working on your request.')
      }
      this.status('Agent started working.')
    }
    // Terminal runs can publish failed mailbox items after the completion event.
    if (event.type === 'message_queue_updated') {
      for (const item of event.snapshot.items) {
        if ((item.status === 'cancelled' || item.status === 'failed') && this.spokenRequests.delete(item.requestId)) {
          this.settleAdmission(item.requestId)
          this.handoff(item.status === 'cancelled' ? 'Queued voice request cancelled.' : 'The queued voice request could not be delivered.')
        }
      }
      return
    }
    if (!this.runs.has(stream)) return
    switch (event.type) {
      case 'assistant_message_persisted': {
        const message = event.message
        if (this.active && message?.id && !this.baseline.has(message.id) && !this.hidden.has(message.id) && message.role === 'assistant' &&
            !(Array.isArray(message.content_blocks) && message.content_blocks.some((block: any) => block.type === 'error'))) {
          this.hidden.add(message.id)
          this.entry('hidden', '', stream, message.id)
        }
        break
      }
      case 'user_message_persisted': case 'queued_user_message_persisted': {
        const id = event.type === 'queued_user_message_persisted' ? event.requestId : stream
        if (event.message?.role !== 'user') break
        const text = visibleVoiceText(event.message)
        if (!text) break
        if (this.spokenRequests.delete(id)) {
          this.settleAdmission(id)
          if (event.type === 'queued_user_message_persisted') this.handoff('Execution agent received the queued request.')
          this.entry('hidden', '', stream, event.message.id)
        } else this.status(`Already submitted directly to the agent: ${text}`)
        break
      }
      case 'permission_required': case 'clarify_required': case 'operation_mode_upgrade_required':
        this.status('The agent needs your input in chat.', true, true)
        break
      case 'tool_execution': {
        if (event.toolName === reportTool.name || event.toolName === 'multi_call' || event.toolName === 'repl') break
        if (['Agent', 'Task'].includes(event.toolName) && event.status !== 'started') this.child(`native:${event.toolCallId}`, event.status)
        if (event.status !== 'started') this.progress.action(`${stream}:${event.toolInvocationId ?? event.toolCallId}`, event.toolName)
        // Avoid filling the audio context with a burst of concurrent leaf calls.
        const now = Date.now()
        if (event.status === 'failed' || event.status === 'aborted' || now - this.lastActivityAt >= 3000 || (event.durationMs ?? 0) >= 3000) {
          this.lastActivityAt = now
          const name = /^[a-zA-Z0-9_-]{1,60}$/.test(event.toolName) ? event.toolName : 'Agent tool'
          this.status(`${name}: ${event.status}.`, false, event.status === 'failed')
        }
        break
      }
      case 'complete': case 'error': {
        if (event.type === 'error' && event.terminal === false) break
        const text = event.type === 'complete' && !event.providerError ? `Agent finished. ${visibleVoiceText(event.message)}` : 'Agent stopped or failed. See chat for details.'
        this.facts.set('final', voiceText(text))
        this.status(text, true, true)
        this.delegation = undefined
        this.runs.delete(stream)
        if (this.active && !this.runs.size) this.sink?.({ type: 'executor', working: false })
        // A detached child can settle while the parent is returning its final answer.
        // Keep any resulting obligation for its registered successor.
        if (!this.progress.due()) this.progress.acknowledge()
        break
      }
    }
  }

  stop(error?: string) {
    if (this.abort.signal.aborted) return
    this.abort.abort()
    for (const timer of this.deadlines) clearTimeout(timer)
    this.sideband?.close()
    this.turns.clearPending(true)
    for (const id of this.awaitingAdmission.keys()) this.unconfirmed(id)
    try { this.entry('end', 'Voice ended') } catch { /* The conversation may have been deleted. */ }
    this.active = false
    this.done()
    this.sink?.({ type: 'closed', error })
  }
}

/** Only the owning document can attach or hang up. No renderer-supplied report destination. */
export class VoiceSessions {
  private call?: VoiceSession
  onChange?: (active?: VoiceSession) => void
  constructor(readonly repo: VoiceRepo) {}
  start(start: VoiceStart) {
    if (this.call) throw new VoiceError('End the other voice call first.')
    const call = new VoiceSession(start.owner, start, this.repo, () => {
      if (this.call === call) this.call = undefined
      this.onChange?.()
    }, () => this.onChange?.(this.call))
    this.call = call
    return call
  }
  owner(owner: string) { return owner && this.call?.owner === owner ? this.call : undefined }
  preserveRoot(conversationId: string, entryId: string) {
    if (this.call?.scope.conversationId === conversationId) throw new VoiceError('End voice before branching.')
    this.repo.preserveRoot(conversationId, entryId)
  }
  close() { this.call?.stop() }
  ownerForBranch(conversationId: string, lineageId: string) {
    return this.call?.scope.conversationId === conversationId && this.call.scope.lineageId === lineageId ? this.call : undefined
  }
  bound(streamId?: string | null) {
    return streamId && this.call?.active && this.call.runs.has(streamId) ? this.call : undefined
  }
  shell(streamId: string | null | undefined, kind: string, outcome: string) {
    const call = this.bound(streamId)
    if (!call) return
    try { call.check(kind, outcome) } catch { call.stop('Could not sync voice progress.') }
  }
  child(row: { id: string; attempt: number; conversation_id: string; lineage_id?: string | null; status: string }) {
    const call = this.call
    if (!call || !row.lineage_id || row.lineage_id !== call.scope.lineageId || row.conversation_id !== call.scope.conversationId) return
    try { call.child(`${row.id}:${row.attempt}`, row.status) } catch { call.stop('Could not sync voice progress.') }
  }
  observe(conversationId: string, lineageId: string | null, stream: string, event: HeadlessStreamEvent) {
    const call = this.call
    if (!lineageId || event.type === 'chunk') return
    try {
      // The first typed message can arrive after hangup, with no call to own it.
      if (event.type === 'started' && this.repo.hasHistory(conversationId) && this.repo.adoptEmpty(conversationId, lineageId) &&
          call?.scope.conversationId === conversationId && !call.scope.lineageId) call.scope.lineageId = lineageId
      if (!call || call.scope.conversationId !== conversationId) return
      if (lineageId === call.scope.lineageId) call.observe(stream, event)
    } catch { if (call?.scope.conversationId === conversationId) call.stop('Could not sync voice progress.') }
  }
}
