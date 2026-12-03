import './style.css'

interface Task {
  id: number
  title: string
  done: boolean
}

interface Instruction {
  endpoint: string
  method: string
  params: Record<string, unknown>
}

interface FlowResponse {
  transcription: string
  instruction: Instruction
  result: unknown
}

type Phase = 'idle' | 'recording' | 'processing'

const API_BASE_URL = normalizeBaseUrl(import.meta.env.VITE_API_BASE_URL ?? '')
const LANG_KEY = 'voice-todo.language'
const REQUEST_TIMEOUT_MS = 45000
const MAX_RECORDING_S = 20
const RECORDING_TIMESLICE_MS = 250

const canRecord =
  Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== 'undefined'

const state = {
  tasks: [] as Task[],
  loaded: false,
  editingId: null as number | null,
  flashId: null as number | null,
  phase: 'idle' as Phase,
  seconds: 0,
  notice: null as { kind: 'info' | 'error'; heard?: string; text: string } | null,
}

class ApiError extends Error {
  status: number

  constructor(status: number, detail: string) {
    super(detail)
    this.status = status
  }
}

const app = document.querySelector<HTMLDivElement>('#app')
if (!app) throw new Error('App root not found')

app.innerHTML = `
  <main class="shell">
    <header class="header">
      <h1>My tasks</h1>
      <p id="count" class="count"></p>
    </header>

    <section class="card">
      <ul id="list" class="list" aria-live="polite"></ul>
      <div id="empty" class="empty" hidden>
        <div class="empty-mark" aria-hidden="true">✓</div>
        <p class="empty-title">Nothing to do yet</p>
        <p class="empty-copy">Tap the microphone and say what you need to do.</p>
      </div>
    </section>

    <div id="notice" class="notice" role="status" hidden></div>

    <section class="dock">
      <button id="mic" class="mic" type="button" aria-label="Start speaking">
        <svg viewBox="0 0 24 24" aria-hidden="true" class="mic-icon">
          <path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-2.08A7 7 0 0 0 19 12h-2Z"/>
        </svg>
        <svg viewBox="0 0 24 24" aria-hidden="true" class="stop-icon"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>
      </button>
      <p id="hint" class="hint"></p>

      <form id="form" class="form" autocomplete="off">
        <input id="input" type="text" placeholder="Or type a task or command…" aria-label="Type a task or command" maxlength="300" />
        <button type="submit" class="send" aria-label="Send">Add</button>
      </form>

      <label class="lang">
        <span>Spoken language</span>
        <select id="lang" aria-label="Spoken language">
          <option value="">Auto-detect</option>
          <option value="en">English</option>
          <option value="es">Español</option>
          <option value="fr">Français</option>
          <option value="pt">Português</option>
          <option value="de">Deutsch</option>
          <option value="it">Italiano</option>
        </select>
      </label>
    </section>
  </main>
`

const listEl = $<HTMLUListElement>('#list')
const emptyEl = $<HTMLDivElement>('#empty')
const countEl = $<HTMLParagraphElement>('#count')
const noticeEl = $<HTMLDivElement>('#notice')
const micEl = $<HTMLButtonElement>('#mic')
const hintEl = $<HTMLParagraphElement>('#hint')
const formEl = $<HTMLFormElement>('#form')
const inputEl = $<HTMLInputElement>('#input')
const langEl = $<HTMLSelectElement>('#lang')

let recorder: MediaRecorder | null = null
let stream: MediaStream | null = null
let chunks: BlobPart[] = []
let tick: number | null = null
let noticeTimer: number | null = null

langEl.value = localStorage.getItem(LANG_KEY) ?? ''
langEl.addEventListener('change', () => {
  if (langEl.value) localStorage.setItem(LANG_KEY, langEl.value)
  else localStorage.removeItem(LANG_KEY)
})

micEl.addEventListener('click', () => {
  if (state.phase === 'processing') return
  if (state.phase === 'recording') stopRecording()
  else void startRecording()
})

formEl.addEventListener('submit', (event) => {
  event.preventDefault()
  const text = inputEl.value.trim()
  if (!text || state.phase !== 'idle') return
  inputEl.value = ''
  void runCommand(() =>
    request<FlowResponse>('/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcription: text }),
    }),
  )
})

// ---- task list interactions (event delegation) ----

listEl.addEventListener('change', (event) => {
  const target = event.target as HTMLElement
  if (!target.matches('input.check')) return
  const id = taskIdOf(target)
  if (id !== null) void setDone(id, (target as HTMLInputElement).checked)
})

listEl.addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]')
  if (!button) return
  const id = taskIdOf(button)
  if (id === null) return
  const action = button.dataset.action
  if (action === 'edit') startEditing(id)
  else if (action === 'delete') void removeTask(id)
  else if (action === 'cancel') stopEditing()
})

listEl.addEventListener('submit', (event) => {
  event.preventDefault()
  const form = event.target as HTMLFormElement
  const id = taskIdOf(form)
  const field = form.querySelector<HTMLInputElement>('input.edit-input')
  if (id !== null && field) void saveTitle(id, field.value)
})

listEl.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && (event.target as HTMLElement).matches('input.edit-input')) {
    stopEditing()
  }
})

async function setDone(id: number, done: boolean): Promise<void> {
  try {
    replaceTask(await request<Task>(`/tasks/${id}`, jsonInit('PATCH', { done })))
  } catch (error) {
    showError(error)
    await loadTasks()
  }
  render()
}

function startEditing(id: number): void {
  state.editingId = id
  renderList()
  const field = listEl.querySelector<HTMLInputElement>('input.edit-input')
  field?.focus()
  field?.select()
}

function stopEditing(): void {
  state.editingId = null
  renderList()
}

async function saveTitle(id: number, rawTitle: string): Promise<void> {
  const title = rawTitle.trim()
  const current = state.tasks.find((task) => task.id === id)
  state.editingId = null
  if (!title || !current || title === current.title) {
    renderList()
    return
  }
  try {
    replaceTask(await request<Task>(`/tasks/${id}`, jsonInit('PATCH', { title })))
  } catch (error) {
    showError(error)
    await loadTasks()
  }
  render()
}

async function removeTask(id: number): Promise<void> {
  try {
    await request(`/tasks/${id}`, { method: 'DELETE' })
    state.tasks = state.tasks.filter((task) => task.id !== id)
  } catch (error) {
    showError(error)
    await loadTasks()
  }
  render()
}

function replaceTask(updated: Task): void {
  state.tasks = state.tasks.map((task) => (task.id === updated.id ? updated : task))
}

// ---- voice ----

async function startRecording(): Promise<void> {
  if (!canRecord) {
    showNotice({ kind: 'error', text: 'Your browser can’t record audio. You can type instead.' })
    return
  }
  try {
    chunks = []
    stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    const mimeType = pickMimeType()
    recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data)
    }
    recorder.onstop = () => void onRecordingStopped()
    recorder.onerror = () => {
      releaseMic()
      state.phase = 'idle'
      showNotice({ kind: 'error', text: 'Recording failed. Please try again.' })
      render()
    }
    recorder.start(RECORDING_TIMESLICE_MS)

    clearNotice()
    state.phase = 'recording'
    state.seconds = 0
    tick = window.setInterval(() => {
      state.seconds += 1
      if (state.seconds >= MAX_RECORDING_S) stopRecording()
      else renderDock()
    }, 1000)
    render()
  } catch (error) {
    releaseMic()
    state.phase = 'idle'
    const blocked = error instanceof DOMException && error.name === 'NotAllowedError'
    showNotice({
      kind: 'error',
      text: blocked
        ? 'Microphone access is blocked. Allow it in your browser, or type instead.'
        : 'Couldn’t start the microphone. You can type instead.',
    })
    render()
  }
}

function stopRecording(): void {
  if (tick !== null) {
    window.clearInterval(tick)
    tick = null
  }
  if (recorder && recorder.state !== 'inactive') {
    if (recorder.state === 'recording') recorder.requestData()
    recorder.stop()
  }
}

async function onRecordingStopped(): Promise<void> {
  const mime = recorder?.mimeType || 'audio/webm'
  const blob = new Blob(chunks, { type: mime })
  releaseMic()

  if (!blob.size) {
    state.phase = 'idle'
    showNotice({ kind: 'error', text: 'I didn’t hear anything. Try again, a little closer to the mic.' })
    render()
    return
  }

  const form = new FormData()
  form.append('file', blob, audioFilename(blob.type))
  if (langEl.value) form.append('language', langEl.value)
  await runCommand(() => request<FlowResponse>('/transcribe', { method: 'POST', body: form }))
}

function releaseMic(): void {
  if (tick !== null) {
    window.clearInterval(tick)
    tick = null
  }
  stream?.getTracks().forEach((track) => track.stop())
  stream = null
  recorder = null
  chunks = []
}

/** Sends a command (voice or typed) to the backend, then refreshes the list. */
async function runCommand(send: () => Promise<FlowResponse>): Promise<void> {
  state.phase = 'processing'
  clearNotice()
  render()
  const before = state.tasks
  try {
    const flow = await send()
    await loadTasks()
    state.flashId = affectedId(flow)
    showNotice({ kind: 'info', heard: flow.transcription, text: describeOutcome(flow, before) })
  } catch (error) {
    showError(error)
    await loadTasks()
  } finally {
    state.phase = 'idle'
    render()
    state.flashId = null
  }
}

function affectedId(flow: FlowResponse): number | null {
  const result = flow.result
  if (result && typeof result === 'object' && !Array.isArray(result) && 'id' in result) {
    const id = (result as { id: unknown }).id
    return typeof id === 'number' ? id : null
  }
  return null
}

function describeOutcome(flow: FlowResponse, before: Task[]): string {
  const { method, params, endpoint } = flow.instruction
  const result = flow.result as Partial<Task> | undefined
  const title = typeof result?.title === 'string' ? result.title : ''
  switch (method.toUpperCase()) {
    case 'POST':
      return `Added “${title || String(params.title ?? '')}”`
    case 'PATCH':
    case 'PUT': {
      const onlyDone = Object.keys(params).length === 1 && 'done' in params
      if (onlyDone) return result?.done ? `Marked “${title}” as done` : `Marked “${title}” as not done`
      return `Updated “${title}”`
    }
    case 'DELETE': {
      const id = Number(endpoint.split('/').pop())
      const removed = before.find((task) => task.id === id)
      return removed ? `Deleted “${removed.title}”` : 'Deleted the task'
    }
    default:
      return 'Here’s your list'
  }
}

// ---- data ----

async function loadTasks(): Promise<void> {
  try {
    state.tasks = await request<Task[]>('/tasks')
    state.loaded = true
  } catch (error) {
    showError(error)
  }
}

function jsonInit(method: string, body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

async function request<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch(`${API_BASE_URL}${path}`, { ...init, signal: controller.signal })
    const text = await response.text()
    let data: unknown = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = text
    }
    if (!response.ok) throw new ApiError(response.status, detailOf(data))
    return data as T
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('That took too long. Please try again.')
    }
    throw error
  } finally {
    window.clearTimeout(timer)
  }
}

function detailOf(data: unknown): string {
  if (data && typeof data === 'object' && 'detail' in data) {
    const detail = (data as { detail: unknown }).detail
    if (typeof detail === 'string') return detail
  }
  return ''
}

function friendlyError(error: unknown): string {
  if (error instanceof ApiError) {
    if ((error.status === 404 || error.status === 422) && error.message) return error.message
    if (error.status === 422) return 'That didn’t work. Try saying it another way.'
    if (error.status >= 500) return 'The assistant is having trouble right now. Please try again.'
    return 'Something went wrong. Please try again.'
  }
  if (error instanceof TypeError) return 'Can’t reach the server. Is the backend running?'
  if (error instanceof Error) return error.message
  return 'Something went wrong. Please try again.'
}

// ---- rendering ----

function render(): void {
  renderList()
  renderDock()
  renderNotice()
}

function renderList(): void {
  const open = state.tasks.filter((task) => !task.done).length
  countEl.textContent = !state.loaded
    ? ''
    : state.tasks.length === 0
      ? ''
      : open === 0
        ? 'All done 🎉'
        : `${open} ${open === 1 ? 'task' : 'tasks'} left`

  emptyEl.hidden = !state.loaded || state.tasks.length > 0
  listEl.hidden = state.tasks.length === 0
  listEl.innerHTML = state.tasks.map(renderTask).join('')
}

function renderTask(task: Task): string {
  const title = escapeHtml(task.title)
  const flash = task.id === state.flashId ? ' flash' : ''
  if (task.id === state.editingId) {
    return `
      <li class="task editing" data-id="${task.id}">
        <form class="edit-form" data-id="${task.id}">
          <input class="edit-input" type="text" value="${title}" maxlength="300" aria-label="Edit task" />
          <button type="submit" class="chip primary">Save</button>
          <button type="button" class="chip" data-action="cancel">Cancel</button>
        </form>
      </li>`
  }
  return `
    <li class="task${task.done ? ' done' : ''}${flash}" data-id="${task.id}">
      <input class="check" type="checkbox" id="task-${task.id}" ${task.done ? 'checked' : ''} aria-label="Mark “${title}” as done" />
      <label class="title" for="task-${task.id}">${title}</label>
      <div class="actions">
        <button type="button" class="icon" data-action="edit" aria-label="Edit “${title}”" title="Edit">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75L3 17.25Zm17.7-10.2a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83Z"/></svg>
        </button>
        <button type="button" class="icon danger" data-action="delete" aria-label="Delete “${title}”" title="Delete">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12ZM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4Z"/></svg>
        </button>
      </div>
    </li>`
}

function renderDock(): void {
  const { phase, seconds } = state
  micEl.dataset.phase = phase
  micEl.disabled = phase === 'processing' || !canRecord
  micEl.hidden = !canRecord
  micEl.setAttribute('aria-label', phase === 'recording' ? 'Stop and send' : 'Start speaking')
  inputEl.disabled = phase !== 'idle'
  formEl.querySelector<HTMLButtonElement>('.send')!.disabled = phase !== 'idle'
  langEl.disabled = phase !== 'idle'

  if (phase === 'recording') {
    hintEl.textContent = `Listening… ${seconds}s · tap to finish`
  } else if (phase === 'processing') {
    hintEl.textContent = 'Working on it…'
  } else if (!canRecord) {
    hintEl.textContent = 'Type a task or command below.'
  } else {
    hintEl.textContent = 'Tap and say “add buy milk”, “mark it done”, or “delete the milk task”.'
  }
}

function renderNotice(): void {
  const notice = state.notice
  noticeEl.hidden = !notice
  if (!notice) return
  noticeEl.dataset.kind = notice.kind
  noticeEl.innerHTML = `
    <span class="notice-text">${escapeHtml(notice.text)}</span>
    ${notice.heard ? `<span class="notice-heard">You said: “${escapeHtml(notice.heard)}”</span>` : ''}`
}

function showNotice(notice: NonNullable<typeof state.notice>): void {
  state.notice = notice
  if (noticeTimer !== null) window.clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(clearNotice, notice.kind === 'error' ? 9000 : 7000)
  renderNotice()
}

function showError(error: unknown): void {
  showNotice({ kind: 'error', text: friendlyError(error) })
}

function clearNotice(): void {
  if (noticeTimer !== null) window.clearTimeout(noticeTimer)
  noticeTimer = null
  state.notice = null
  renderNotice()
}

// ---- helpers ----

function taskIdOf(element: Element): number | null {
  const holder = element.closest<HTMLElement>('[data-id]')
  const id = holder ? Number(holder.dataset.id) : NaN
  return Number.isFinite(id) ? id : null
}

function pickMimeType(): string | undefined {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
  return candidates.find((type) => MediaRecorder.isTypeSupported(type))
}

function audioFilename(mimeType: string): string {
  if (mimeType.includes('ogg')) return 'command.ogg'
  if (mimeType.includes('mp4') || mimeType.includes('m4a')) return 'command.m4a'
  if (mimeType.includes('wav')) return 'command.wav'
  return 'command.webm'
}

function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new Error('Missing VITE_API_BASE_URL. Add it to frontend/.env.')
  return trimmed.replace(/\/+$/, '')
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function $<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector)
  if (!element) throw new Error(`Missing required element: ${selector}`)
  return element
}

render()
void loadTasks().then(render)
