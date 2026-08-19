import { asRecord, eventFromEntry, eventSeq, foldVisibleSurface, mergeHistoryEntries, type JsonRecord } from './history.js'

interface SessionSummary {
  sessionId: string
  updatedAt: number
  running: boolean
  cwd?: string
  projections?: { values?: Record<string, unknown> }
}

interface RpcError {
  code: string
  message: string
}

interface RpcResponse<T> {
  rpcId: string
  result: { ok: true; value: T } | { ok: false; error: RpcError }
}

interface PendingInteraction {
  rpcId: string
  frame: JsonRecord
}

class RemoteError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id)
  if (found === null) throw new Error(`Missing #${id}`)
  return found as T
}

const ui = {
  back: element<HTMLButtonElement>('back-button'),
  refresh: element<HTMLButtonElement>('refresh-button'),
  connection: element<HTMLSpanElement>('connection-status'),
  pairView: element<HTMLElement>('pair-view'),
  pairHelp: element<HTMLParagraphElement>('pair-help'),
  pairForm: element<HTMLFormElement>('pair-form'),
  pairButton: element<HTMLButtonElement>('pair-button'),
  deviceName: element<HTMLInputElement>('device-name'),
  sessionsView: element<HTMLElement>('sessions-view'),
  sessionList: element<HTMLDivElement>('session-list'),
  newSession: element<HTMLButtonElement>('new-session-button'),
  unpair: element<HTMLButtonElement>('unpair-button'),
  chatView: element<HTMLElement>('chat-view'),
  chatTitle: element<HTMLHeadingElement>('chat-title'),
  chatMeta: element<HTMLParagraphElement>('chat-meta'),
  stop: element<HTMLButtonElement>('stop-button'),
  queue: element<HTMLDivElement>('queue-status'),
  interactions: element<HTMLDivElement>('interaction-list'),
  messages: element<HTMLDivElement>('message-list'),
  loadOlder: element<HTMLButtonElement>('load-older-button'),
  composer: element<HTMLFormElement>('composer'),
  prompt: element<HTMLTextAreaElement>('prompt-input'),
  mode: element<HTMLSelectElement>('prompt-mode'),
  send: element<HTMLButtonElement>('send-button'),
  toast: element<HTMLDivElement>('toast'),
}

const state: {
  sessions: SessionSummary[]
  selected: string | undefined
  history: unknown[]
  historyHasMore: boolean
  pending: Map<string, PendingInteraction>
  queues: Map<string, unknown[]>
  events?: EventSource
  historyTimer?: number
  paired: boolean
} = {
  sessions: [],
  selected: undefined,
  history: [],
  historyHasMore: false,
  pending: new Map(),
  queues: new Map(),
  paired: false,
}

let toastTimer: number | undefined
let pairToken: string | undefined
let authCheckInFlight = false

function readPairToken(): string | undefined {
  const params = new URLSearchParams(location.hash.startsWith('#') ? location.hash.slice(1) : location.hash)
  const token = params.get('pair') ?? undefined
  if (location.hash.length > 0) history.replaceState(null, '', `${location.pathname}${location.search}`)
  return token
}

function showToast(message: string): void {
  ui.toast.textContent = message
  ui.toast.classList.remove('hidden')
  if (toastTimer !== undefined) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => ui.toast.classList.add('hidden'), 3500)
}

function showView(view: 'pair' | 'sessions' | 'chat'): void {
  ui.pairView.classList.toggle('hidden', view !== 'pair')
  ui.sessionsView.classList.toggle('hidden', view !== 'sessions')
  ui.chatView.classList.toggle('hidden', view !== 'chat')
  ui.back.classList.toggle('hidden', view !== 'chat')
}

async function fetchJson(path: string, options: RequestInit = {}): Promise<unknown> {
  const response = await fetch(path, {
    cache: 'no-store',
    credentials: 'same-origin',
    ...options,
  })
  const body = await response.json().catch(() => ({ ok: false, error: { code: 'transport', message: `HTTP ${response.status}` } })) as JsonRecord
  if (!response.ok || body.ok === false) {
    const error = body.error as JsonRecord | undefined
    throw new RemoteError(typeof error?.code === 'string' ? error.code : 'transport', typeof error?.message === 'string' ? error.message : `HTTP ${response.status}`)
  }
  return body
}

async function postJson(path: string, body: unknown): Promise<unknown> {
  return fetchJson(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function call<T>(method: string, payload: JsonRecord): Promise<T> {
  const response = await postJson('/m/api/call', { method, payload }) as RpcResponse<T>
  if (!response.result.ok) throw new RemoteError(response.result.error.code, response.result.error.message)
  return response.result.value
}

function sessionTitle(session: SessionSummary): string {
  const title = session.projections?.values?.title
  if (typeof title === 'string' && title.trim().length > 0) return title.trim()
  if (typeof title === 'object' && title !== null) {
    const value = (title as JsonRecord).title ?? (title as JsonRecord).text
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  if (session.cwd !== undefined) {
    const parts = session.cwd.split('/').filter(Boolean)
    const name = parts.at(-1)
    if (name !== undefined) return name
  }
  return `Session ${session.sessionId.slice(0, 8)}`
}

function formatTime(value: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

function renderSessions(): void {
  ui.sessionList.replaceChildren()
  if (state.sessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'session-empty'
    empty.textContent = 'No conversations yet. Start a new session from this phone.'
    ui.sessionList.append(empty)
    return
  }
  for (const session of state.sessions) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'session-card'
    button.setAttribute('role', 'listitem')
    const copy = document.createElement('span')
    const title = document.createElement('strong')
    title.textContent = sessionTitle(session)
    const meta = document.createElement('small')
    meta.textContent = formatTime(session.updatedAt)
    copy.append(title, meta)
    button.append(copy)
    if (session.running) {
      const dot = document.createElement('span')
      dot.className = 'running-dot'
      dot.title = 'Running'
      button.append(dot)
    }
    button.addEventListener('click', () => void openSession(session.sessionId))
    ui.sessionList.append(button)
  }
}

async function loadSessions(): Promise<void> {
  const value = await call<{ items: SessionSummary[] }>('session.list', {})
  state.sessions = value.items
  renderSessions()
  if (state.selected !== undefined) renderChatHeader()
}

function textFromContent(value: unknown, depth = 0): string {
  if (depth > 5) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map(item => textFromContent(item, depth + 1)).filter(Boolean).join('\n')
  }
  const record = asRecord(value)
  if (record === undefined) return ''
  if (record.type === 'text' && typeof record.text === 'string') return record.text
  if (record.type === 'image') return '[Image]'
  if ('content' in record) return textFromContent(record.content, depth + 1)
  if ('text' in record && typeof record.text === 'string') return record.text
  return ''
}

function truncate(value: string, limit = 8_000): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}\n…`
}

function appendMessage(kind: 'user' | 'assistant' | 'tool', label: string, text: string): void {
  if (text.trim().length === 0) return
  const card = document.createElement('article')
  card.className = `message ${kind}`
  const name = document.createElement('span')
  name.className = 'label'
  name.textContent = label
  const content = document.createElement('pre')
  content.textContent = truncate(text)
  card.append(name, content)
  ui.messages.append(card)
}

function renderHistory(): void {
  ui.messages.replaceChildren()
  const calls = new Map<string, JsonRecord>()
  for (const entryValue of state.history) {
    const event = eventFromEntry(entryValue)
    const data = asRecord(event?.data)
    if (event?.type === 'tool/call' && data !== undefined && typeof data.callId === 'string') calls.set(data.callId, data)
  }
  for (const event of foldVisibleSurface(state.history)) {
    const data = asRecord(event.data)
    if (data === undefined) continue
    if (event.type === 'user/message') {
      const source = asRecord(data.source)
      if (source !== undefined && source.kind !== 'user') continue
      appendMessage('user', 'You', textFromContent(data.content))
      continue
    }
    if (event.type === 'assistant/message') {
      const message = asRecord(data.message)
      appendMessage('assistant', 'DSH', textFromContent(message?.content))
      continue
    }
    if (event.type === 'tool/result') {
      const message = asRecord(data.message)
      const source = asRecord(message?.source)
      const call = typeof source?.callId === 'string' ? calls.get(source.callId) : undefined
      if (call !== undefined) {
        appendMessage('tool', `Tool · ${typeof call.name === 'string' ? call.name : 'tool'}`, typeof call.arguments === 'string' ? call.arguments : '')
      }
      appendMessage('tool', 'Tool result', textFromContent(message?.content ?? message))
    }
  }
  ui.loadOlder.classList.toggle('hidden', !state.historyHasMore || state.history.length >= 600)
  if (ui.messages.childElementCount === 0) {
    const empty = document.createElement('div')
    empty.className = 'session-empty'
    empty.textContent = 'This session is ready for its first message.'
    ui.messages.append(empty)
  }
  window.requestAnimationFrame(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }))
}

async function loadHistory(beforeSeq?: number): Promise<void> {
  if (state.selected === undefined) return
  const alreadyLoaded = state.history.length > 0
  const value = await call<{ events: unknown[]; hasMore: boolean }>('session.history', {
    sessionId: state.selected,
    maxMessages: 60,
    ...(beforeSeq === undefined ? {} : { beforeSeq }),
  })
  state.history = beforeSeq === undefined
    ? mergeHistoryEntries(state.history, value.events)
    : mergeHistoryEntries(value.events, state.history)
  state.historyHasMore = beforeSeq === undefined && alreadyLoaded ? state.historyHasMore : value.hasMore
  renderHistory()
}

function scheduleHistory(): void {
  if (state.historyTimer !== undefined) window.clearTimeout(state.historyTimer)
  state.historyTimer = window.setTimeout(() => {
    void loadHistory().catch(error => showToast(error instanceof Error ? error.message : String(error)))
  }, 180)
}

function renderChatHeader(): void {
  const session = state.sessions.find(item => item.sessionId === state.selected)
  ui.chatTitle.textContent = session === undefined ? `Session ${state.selected?.slice(0, 8) ?? ''}` : sessionTitle(session)
  ui.chatMeta.textContent = session?.running ? 'Running on this computer' : 'Ready on this computer'
  ui.stop.disabled = session?.running !== true
}

async function openSession(sessionId: string): Promise<void> {
  state.selected = sessionId
  state.history = []
  state.historyHasMore = false
  showView('chat')
  renderChatHeader()
  renderQueue()
  renderInteractions()
  await loadHistory()
  ui.prompt.focus()
}

function renderQueue(): void {
  const items = state.selected === undefined ? undefined : state.queues.get(state.selected)
  if (items === undefined || items.length === 0) {
    ui.queue.classList.add('hidden')
    ui.queue.textContent = ''
    return
  }
  const queued = items.map(asRecord).filter(item => item?.placement === 'queued').length
  const steering = items.map(asRecord).filter(item => item?.placement === 'steering').length
  ui.queue.textContent = `${queued} queued${steering > 0 ? ` · ${steering} steering` : ''}`
  ui.queue.classList.remove('hidden')
}

async function answerApproval(interaction: PendingInteraction, outcome: 'allowed-once' | 'rejected'): Promise<void> {
  const frame = interaction.frame
  await postJson('/m/api/respond', {
    kind: 'approval',
    rpcId: interaction.rpcId,
    sessionId: frame.sessionId,
    approvalId: frame.approvalId,
    outcome,
  })
  state.pending.delete(interaction.rpcId)
  renderInteractions()
}

function approvalCard(interaction: PendingInteraction): HTMLElement {
  const card = document.createElement('article')
  card.className = 'interaction-card'
  const title = document.createElement('h2')
  title.textContent = `Approval · ${String(interaction.frame.toolName ?? 'tool')}`
  const reason = document.createElement('p')
  reason.textContent = typeof interaction.frame.reason === 'string' ? interaction.frame.reason : 'DSH needs a one-time decision.'
  const actions = document.createElement('div')
  actions.className = 'interaction-actions'
  const allow = document.createElement('button')
  allow.type = 'button'
  allow.className = 'allow'
  allow.textContent = 'Allow once'
  const reject = document.createElement('button')
  reject.type = 'button'
  reject.textContent = 'Reject'
  allow.addEventListener('click', () => void answerApproval(interaction, 'allowed-once').catch(error => showToast(error.message)))
  reject.addEventListener('click', () => void answerApproval(interaction, 'rejected').catch(error => showToast(error.message)))
  actions.append(allow, reject)
  card.append(title, reason, actions)
  return card
}

function questionCard(interaction: PendingInteraction): HTMLElement {
  const card = document.createElement('form')
  card.className = 'interaction-card'
  const title = document.createElement('h2')
  title.textContent = 'DSH has a question'
  card.append(title)
  const questions = Array.isArray(interaction.frame.questions) ? interaction.frame.questions.map(asRecord).filter(Boolean) as JsonRecord[] : []
  const fields: Array<{ question: JsonRecord; choices: HTMLInputElement[]; custom: HTMLInputElement }> = []
  questions.forEach((question, index) => {
    const wrapper = document.createElement('div')
    wrapper.className = 'question'
    const heading = document.createElement('strong')
    heading.textContent = typeof question.question === 'string' ? question.question : `Question ${index + 1}`
    wrapper.append(heading)
    if (typeof question.detail === 'string' && question.detail.length > 0) {
      const detail = document.createElement('p')
      detail.textContent = question.detail
      wrapper.append(detail)
    }
    const choices: HTMLInputElement[] = []
    const options = Array.isArray(question.options) ? question.options.map(asRecord).filter(Boolean) as JsonRecord[] : []
    for (const option of options) {
      if (typeof option.label !== 'string') continue
      const label = document.createElement('label')
      const input = document.createElement('input')
      input.type = question.multiSelect === true ? 'checkbox' : 'radio'
      input.name = `question-${interaction.rpcId}-${index}`
      input.value = option.label
      if (question.multiSelect !== true) {
        input.addEventListener('change', () => {
          if (input.checked) custom.value = ''
        })
      }
      const copy = document.createElement('span')
      copy.textContent = option.label
      label.append(input, copy)
      wrapper.append(label)
      choices.push(input)
    }
    const custom = document.createElement('input')
    custom.type = 'text'
    custom.maxLength = 10_000
    custom.placeholder = 'Other answer (optional)'
    if (question.multiSelect !== true) {
      custom.addEventListener('input', () => {
        if (custom.value.trim().length > 0) choices.forEach(choice => { choice.checked = false })
      })
    }
    wrapper.append(custom)
    fields.push({ question, choices, custom })
    card.append(wrapper)
  })
  const actions = document.createElement('div')
  actions.className = 'interaction-actions'
  const submit = document.createElement('button')
  submit.type = 'submit'
  submit.className = 'allow'
  submit.textContent = 'Send answers'
  actions.append(submit)
  card.append(actions)
  card.addEventListener('submit', event => {
    event.preventDefault()
    submit.disabled = true
    const answers = fields.map(field => ({
      id: String(field.question.id ?? ''),
      selected: field.choices.filter(choice => choice.checked).map(choice => choice.value),
      ...(field.custom.value.trim().length === 0 ? {} : { custom: field.custom.value.trim() }),
    }))
    void postJson('/m/api/respond', {
      kind: 'question',
      rpcId: interaction.rpcId,
      sessionId: interaction.frame.sessionId,
      answers,
    }).then(() => {
      state.pending.delete(interaction.rpcId)
      renderInteractions()
    }).catch(error => {
      showToast(error.message)
      submit.disabled = false
    })
  })
  return card
}

function renderInteractions(): void {
  ui.interactions.replaceChildren()
  for (const interaction of state.pending.values()) {
    if (interaction.frame.sessionId !== state.selected) continue
    if (interaction.frame.type === 'approval/requested') ui.interactions.append(approvalCard(interaction))
    if (interaction.frame.type === 'question/requested') ui.interactions.append(questionCard(interaction))
  }
}

function handleFrame(envelopeValue: unknown): void {
  const envelope = asRecord(envelopeValue)
  const frame = asRecord(envelope?.frame)
  if (frame === undefined || typeof frame.type !== 'string') return
  const rpcId = typeof envelope?.rpcId === 'string' ? envelope.rpcId : ''
  if (frame.type === 'approval/requested' || frame.type === 'question/requested') {
    state.pending.set(rpcId, { rpcId, frame })
    renderInteractions()
    return
  }
  if (frame.type === 'approval/resolved') {
    for (const [id, pending] of state.pending) {
      if (pending.frame.type === 'approval/requested' && pending.frame.approvalId === frame.approvalId) state.pending.delete(id)
    }
    renderInteractions()
    return
  }
  if (frame.type === 'question/resolved' && typeof frame.questionRpcId === 'string') {
    state.pending.delete(frame.questionRpcId)
    renderInteractions()
    return
  }
  if (frame.type === 'session/queue' && typeof frame.sessionId === 'string') {
    state.queues.set(frame.sessionId, Array.isArray(frame.items) ? frame.items : [])
    renderQueue()
    return
  }
  if (frame.type === 'host/session-status' && typeof frame.sessionId === 'string') {
    const session = state.sessions.find(item => item.sessionId === frame.sessionId)
    if (session !== undefined && typeof frame.running === 'boolean') session.running = frame.running
    renderSessions()
    renderChatHeader()
    if (frame.sessionId === state.selected) scheduleHistory()
    return
  }
  if (frame.type === 'host/session-added' || frame.type === 'host/session-removed') {
    void loadSessions().catch(error => showToast(error.message))
    return
  }
  if (frame.type === 'session/event' && frame.sessionId === state.selected) scheduleHistory()
}

function connectEvents(): void {
  state.events?.close()
  const events = new EventSource('/m/events', { withCredentials: true })
  state.events = events
  events.addEventListener('open', () => {
    ui.connection.textContent = 'Connected'
    void loadSessions().catch(error => showToast(error.message))
    if (state.selected !== undefined) scheduleHistory()
  })
  events.addEventListener('frame', event => {
    try {
      handleFrame(JSON.parse((event as MessageEvent<string>).data) as unknown)
    } catch {
      showToast('Received an invalid event frame.')
    }
  })
  events.addEventListener('error', () => {
    ui.connection.textContent = navigator.onLine ? 'Reconnecting…' : 'Offline'
    if (authCheckInFlight) return
    authCheckInFlight = true
    void fetchJson('/m/pair/status')
      .then(value => {
        const paired = asRecord(value)?.paired === true
        if (!paired) {
          events.close()
          state.paired = false
          state.pending.clear()
          return boot()
        }
      })
      .catch(() => undefined)
      .finally(() => { authCheckInFlight = false })
  })
}

async function enterApp(): Promise<void> {
  state.paired = true
  showView('sessions')
  ui.connection.textContent = 'Connecting…'
  await loadSessions()
  connectEvents()
}

async function boot(): Promise<void> {
  pairToken = readPairToken()
  const status = await fetchJson('/m/pair/status') as { paired: boolean }
  if (status.paired) {
    await enterApp()
    return
  }
  state.paired = false
  state.events?.close()
  showView('pair')
  ui.connection.textContent = 'Not paired'
  ui.deviceName.value = /iPhone|Android|Mobile/i.test(navigator.userAgent) ? 'My phone' : 'Mobile browser'
  if (pairToken === undefined) {
    ui.pairHelp.textContent = 'Open a fresh pairing link generated from the local DSH Remote page on your computer.'
    ui.pairForm.classList.add('hidden')
  } else {
    ui.pairHelp.textContent = 'This one-time link is ready. Name the phone, then pair it.'
    ui.pairForm.classList.remove('hidden')
  }
}

ui.pairForm.addEventListener('submit', event => {
  event.preventDefault()
  if (pairToken === undefined) return
  ui.pairButton.disabled = true
  void postJson('/m/pair', { token: pairToken, deviceName: ui.deviceName.value.trim() || 'Phone' })
    .then(async () => {
      pairToken = undefined
      await enterApp()
    })
    .catch(error => showToast(error.message))
    .finally(() => { ui.pairButton.disabled = false })
})

ui.refresh.addEventListener('click', () => {
  void (state.paired ? Promise.all([loadSessions(), state.selected === undefined ? Promise.resolve() : loadHistory()]) : boot())
    .catch(error => showToast(error.message))
})

ui.back.addEventListener('click', () => {
  state.selected = undefined
  showView('sessions')
})

ui.loadOlder.addEventListener('click', () => {
  const beforeSeq = state.history.map(eventSeq).filter((value): value is number => value !== undefined).sort((a, b) => a - b)[0]
  if (beforeSeq === undefined || beforeSeq === 0) return
  ui.loadOlder.disabled = true
  void loadHistory(beforeSeq)
    .catch(error => showToast(error.message))
    .finally(() => { ui.loadOlder.disabled = false })
})

ui.newSession.addEventListener('click', () => {
  ui.newSession.disabled = true
  void call<{ sessionId: string }>('session.create', {})
    .then(value => openSession(value.sessionId))
    .catch(error => showToast(error.message))
    .finally(() => { ui.newSession.disabled = false })
})

ui.unpair.addEventListener('click', () => {
  ui.unpair.disabled = true
  void postJson('/m/unpair', {})
    .then(() => {
      state.events?.close()
      state.paired = false
      state.sessions = []
      state.pending.clear()
      return boot()
    })
    .catch(error => showToast(error.message))
    .finally(() => { ui.unpair.disabled = false })
})

ui.stop.addEventListener('click', () => {
  if (state.selected === undefined) return
  ui.stop.disabled = true
  void call('session.cancel', { sessionId: state.selected })
    .then(() => showToast('Stop requested. Queued work is preserved.'))
    .catch(error => showToast(error.message))
    .finally(() => { renderChatHeader() })
})

ui.composer.addEventListener('submit', event => {
  event.preventDefault()
  if (state.selected === undefined) return
  const text = ui.prompt.value.trim()
  if (text.length === 0) return
  ui.send.disabled = true
  void call('session.prompt', {
    sessionId: state.selected,
    mode: ui.mode.value,
    text,
    clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }).then(() => {
    ui.prompt.value = ''
    scheduleHistory()
  }).catch(error => showToast(error.message)).finally(() => {
    ui.send.disabled = false
    ui.prompt.focus()
  })
})

window.addEventListener('online', () => { ui.connection.textContent = 'Reconnecting…' })
window.addEventListener('offline', () => { ui.connection.textContent = 'Offline' })

if ('serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/m/sw.js', { scope: '/m/' }).catch(() => undefined)
}

void boot().catch(error => {
  showView('pair')
  ui.connection.textContent = 'Unavailable'
  ui.pairHelp.textContent = error instanceof Error ? error.message : String(error)
})
