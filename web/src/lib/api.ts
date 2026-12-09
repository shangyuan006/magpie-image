import type {
  InspirationIdea,
  ModelsResponse,
  Preferences,
  Preset,
  PromptHistoryItem,
  PromptSession,
  ReferenceUpload,
  Stats,
  StorageUsage,
  Task,
  TaskResult,
} from '../types'
import { magpieBridge } from './bridge'

const SESSION_TOKEN_KEY = 'magpie-image-session-token'
let sessionToken = ''
let bootPageUrl = ''
let lastWakeAt = 0

function isSafeBootUrl(raw: string): boolean {
  return /^https?:\/\//i.test(raw) || /^wails:\/\//i.test(raw)
}

export function getBootPageUrl(): string {
  return bootPageUrl
}

// Magpie servePageService (pageservice.go:140) only wakes pageHost when raw == ""
// (the service root path `./`). Touching `./` heals keepAlive iframes after a Bun
// host restart triggered by plugin changes.
export function wakePageHost(): Promise<void> {
  const now = Date.now()
  if (now - lastWakeAt < 2000) return Promise.resolve()
  lastWakeAt = now
  return fetch('./', { method: 'GET', mode: 'cors', cache: 'no-store' })
    .then(() => {})
    .catch(() => {})
}

function readFallbackSessionToken(): string {
  try {
    return window.sessionStorage?.getItem(SESSION_TOKEN_KEY) || ''
  } catch {
    return ''
  }
}

function writeFallbackSessionToken(tok: string): void {
  if (!tok) return
  try {
    window.sessionStorage?.setItem(SESSION_TOKEN_KEY, tok)
  } catch {
    // Opaque origin sandbox blocks sessionStorage; ignore safely.
  }
}

export function initSessionFromHash(): { dark?: boolean; lang?: string; wall?: boolean } {
  const hash = window.location.hash.replace(/^#/, '')
  const params = new URLSearchParams(hash)
  const tok = params.get('token') || ''
  if (tok) {
    sessionToken = tok
    writeFallbackSessionToken(tok)
  } else if (!sessionToken) {
    sessionToken = readFallbackSessionToken()
  }
  const bootParam = params.get('boot') || ''
  if (bootParam && isSafeBootUrl(bootParam)) {
    bootPageUrl = bootParam
  }
  const darkParam = params.get('dark')
  const wallParam = params.get('wall')
  const lang = params.get('lang') || undefined
  if (hash && !magpieBridge.isEmbedded()) {
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    } catch {
      // ignore in opaque origin
    }
  }
  return {
    dark: darkParam === '1' ? true : darkParam === '0' ? false : undefined,
    wall: wallParam === '1' ? true : wallParam === '0' ? false : undefined,
    lang,
  }
}

export async function ensureSessionToken(forceRefresh = false): Promise<string> {
  if (sessionToken && !forceRefresh) return sessionToken
  const opts = await magpieBridge.getOptions()
  if (typeof opts.token === 'string' && opts.token) {
    sessionToken = opts.token
    writeFallbackSessionToken(sessionToken)
  }
  return sessionToken
}

export function withTokenQuery(relPath: string): string {
  if (!relPath) return ''
  if (!sessionToken) return relPath
  const hashIdx = relPath.indexOf('#')
  const base = hashIdx >= 0 ? relPath.slice(0, hashIdx) : relPath
  const frag = hashIdx >= 0 ? relPath.slice(hashIdx) : ''
  const [pathPart, queryPart = ''] = base.split('?')
  const qs = new URLSearchParams(queryPart)
  qs.set('token', sessionToken)
  return `${pathPart}?${qs.toString()}${frag}`
}

async function fetchWithRetry(url: string, init: RequestInit, retries: number): Promise<Response> {
  let lastRes: Response | null = null
  let lastErr: unknown = null
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, init)
      if (res.status !== 502 && res.status !== 503) {
        return res
      }
      lastRes = res
      void wakePageHost()
    } catch (err) {
      lastErr = err
      void wakePageHost()
      if (attempt >= retries) throw err
    }
    if (attempt < retries) {
      await new Promise((r) => window.setTimeout(r, 700 * (attempt + 1)))
    }
  }
  if (lastRes) return lastRes
  throw lastErr instanceof Error ? lastErr : new Error('网络请求失败')
}

async function requestJson<T>(relPath: string, options: RequestInit = {}): Promise<T> {
  const method = String(options.method || 'GET').toUpperCase()
  // Only retry idempotent GET/HEAD requests on 502/503 to avoid duplicate generation/billing.
  const retries = method === 'GET' || method === 'HEAD' ? 2 : 0

  const doFetch = async (): Promise<Response> => {
    const headers = new Headers(options.headers)
    if (sessionToken) {
      headers.set('X-Magpie-Image-Token', sessionToken)
    }
    if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }
    return fetchWithRetry(
      relPath,
      {
        ...options,
        headers,
        mode: 'cors',
        cache: 'no-store',
      },
      retries,
    )
  }

  let res = await doFetch()
  if (res.status === 401 && magpieBridge.isEmbedded()) {
    const refreshed = await ensureSessionToken(true)
    if (refreshed) {
      res = await doFetch()
    }
  }

  const data = (await res.json().catch(() => null)) as { message?: string; ok?: boolean } | null
  if (!res.ok) {
    throw new Error(data?.message || `请求失败（HTTP ${res.status}）`)
  }
  if (data === null) {
    throw new Error('服务返回了非 JSON 响应')
  }
  return data as T
}

export const api = {
  health() {
    return requestJson<{
      ok: boolean
      gateway: { ok: boolean; status: number }
      runtime: { port?: number; driver?: string }
    }>('api/health')
  },

  listModels(refresh = false) {
    return requestJson<ModelsResponse>(`api/models${refresh ? '?refresh=1' : ''}`)
  },

  getPreferences() {
    return requestJson<{ ok: boolean; preferences: Preferences }>('api/preferences')
  },

  savePreferences(patch: Partial<Preferences>) {
    return requestJson<{ ok: boolean; preferences: Preferences }>('api/preferences', {
      method: 'PUT',
      body: JSON.stringify(patch),
    })
  },

  listPresets() {
    return requestJson<{ ok: boolean; presets: Preset[] }>('api/presets')
  },

  savePreset(payload: { id?: string; name: string; config: Preset['config'] }) {
    return requestJson<{ ok: boolean; preset: Preset }>('api/presets', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  },

  deletePreset(id: string) {
    return requestJson<{ ok: boolean }>(`api/presets/${encodeURIComponent(id)}`, { method: 'DELETE' })
  },

  listUploads() {
    return requestJson<{ ok: boolean; uploads: ReferenceUpload[] }>('api/uploads')
  },

  uploadReferences(files: File[]) {
    const form = new FormData()
    for (const file of files) {
      form.append('files', file, file.name || 'reference.png')
    }
    return requestJson<{ ok: boolean; uploads: ReferenceUpload[] }>('api/uploads', {
      method: 'POST',
      body: form,
    })
  },

  addResultAsReference(taskId: string, index: number) {
    return requestJson<{ ok: boolean; upload: ReferenceUpload }>('api/uploads/from-result', {
      method: 'POST',
      body: JSON.stringify({ taskId, index }),
    })
  },

  deleteUpload(id: string) {
    return requestJson<{ ok: boolean }>(`api/uploads/${encodeURIComponent(id)}`, { method: 'DELETE' })
  },

  getStorageUsage() {
    return requestJson<{ ok: boolean; usage: StorageUsage }>('api/storage')
  },

  listTasks(
    params: {
      limit?: number
      active?: boolean
      favorite?: boolean
      mode?: string
      model?: string
      q?: string
      beforeCreatedAt?: string
      beforeId?: string
    } = {},
  ) {
    const qs = new URLSearchParams()
    if (params.limit) qs.set('limit', String(params.limit))
    if (params.active) qs.set('active', '1')
    if (params.favorite) qs.set('favorite', '1')
    if (params.mode) qs.set('mode', params.mode)
    if (params.model) qs.set('model', params.model)
    if (params.q) qs.set('q', params.q)
    if (params.beforeCreatedAt) qs.set('beforeCreatedAt', params.beforeCreatedAt)
    if (params.beforeId) qs.set('beforeId', params.beforeId)
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return requestJson<{ ok: boolean; tasks: Task[]; hasMore: boolean; stats: Stats }>(`api/tasks${suffix}`)
  },

  createTask(payload: {
    mode: 'text-to-image' | 'image-to-image'
    model: string
    prompt: string
    ratio: string
    resolution: string
    customSize: string
    quality: string
    background: string
    outputFormat: string
    count: number
    concurrency: number
    extraJson: string
    uploadIds: string[]
  }) {
    return requestJson<{ ok: boolean; task: Task; stats: Stats }>('api/tasks', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  },

  cancelTask(id: string) {
    return requestJson<{ ok: boolean; task: Task; stats: Stats }>(`api/tasks/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    })
  },

  retryTask(id: string, failedOnly = false) {
    return requestJson<{ ok: boolean; task: Task; stats: Stats }>(`api/tasks/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: JSON.stringify({ failedOnly }),
    })
  },

  cleanupFailedTasks() {
    return requestJson<{ ok: boolean; deletedCount: number; stats: Stats; usage: StorageUsage }>(
      'api/tasks/cleanup-failed',
      { method: 'POST' },
    )
  },

  batchDeleteTasks(ids: string[]) {
    return requestJson<{ ok: boolean; deletedCount: number; stats: Stats; usage: StorageUsage }>(
      'api/tasks/batch-delete',
      {
        method: 'POST',
        body: JSON.stringify({ ids }),
      },
    )
  },

  toggleFavorite(id: string, favorite: boolean) {
    return requestJson<{ ok: boolean; task: Task }>(`api/tasks/${encodeURIComponent(id)}/favorite`, {
      method: 'POST',
      body: JSON.stringify({ favorite }),
    })
  },

  deleteTask(id: string) {
    return requestJson<{ ok: boolean; task: Task; stats: Stats }>(`api/tasks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
  },

  exportImageToVolume(taskId: string, index: number) {
    return requestJson<{ ok: boolean; exported: { fileName: string; path: string } }>(
      `api/tasks/${encodeURIComponent(taskId)}/images/${index}/export`,
      { method: 'POST' },
    )
  },

  textToPrompt(payload: { idea: string; style: string; ratio: string; language: string; model: string }) {
    return requestJson<{ ok: boolean; session: PromptSession; prompt: string }>('api/prompt-assistant/text-to-prompt', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  },

  imageToPrompt(payload: {
    sourceType: 'upload' | 'result'
    uploadId?: string
    taskId?: string
    imageIndex?: number
    focus?: string
    language: string
    model: string
  }) {
    return requestJson<{ ok: boolean; session: PromptSession; prompt: string }>('api/prompt-assistant/image-to-prompt', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  },

  inspirationIdeas(payload: { category: string; mood: string; style: string; seed: string; ratio: string; model: string }) {
    return requestJson<{ ok: boolean; model: string; ideas: InspirationIdea[] }>(
      'api/prompt-assistant/inspiration/ideas',
      { method: 'POST', body: JSON.stringify(payload) },
    )
  },

  expandIdea(payload: { title: string; summary: string; style: string; ratio: string; language: string; model: string }) {
    return requestJson<{ ok: boolean; session: PromptSession; prompt: string }>(
      'api/prompt-assistant/inspiration/expand',
      { method: 'POST', body: JSON.stringify(payload) },
    )
  },

  listPromptSessions() {
    return requestJson<{ ok: boolean; sessions: PromptSession[] }>('api/prompt-assistant/sessions')
  },

  refinePromptSession(sessionId: string, payload: { instruction: string; baseVersionId?: string; model?: string }) {
    return requestJson<{ ok: boolean; session: PromptSession; prompt: string; versionId: string }>(
      `api/prompt-assistant/sessions/${encodeURIComponent(sessionId)}/refine`,
      { method: 'POST', body: JSON.stringify(payload) },
    )
  },

  deletePromptSession(id: string) {
    return requestJson<{ ok: boolean }>(`api/prompt-assistant/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
  },

  listPromptHistory() {
    return requestJson<{ ok: boolean; history: PromptHistoryItem[] }>('api/prompt-assistant/history')
  },

  deletePromptHistory(id: string) {
    return requestJson<{ ok: boolean }>(`api/prompt-assistant/history/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
  },
}

export interface StreamHandlers {
  onSnapshot: (data: { tasks: Task[]; hasMore?: boolean; stats: Stats }) => void
  onTaskUpdate: (data: { task: Task; stats: Stats }) => void
  onTaskResult: (data: { task: Task; result: TaskResult; stats: Stats }) => void
  onTaskDone: (data: { task: Task; stats: Stats }) => void
  onTaskDelete: (data: { id: string; stats: Stats }) => void
  onConnectionChange?: (state: 'connected' | 'reconnecting' | 'polling') => void
}

// Single multiplexed SSE connection with epoch-guarded polling fallback and zero timer leaks.
export function connectEventStream(handlers: StreamHandlers): () => void {
  let activeEs: EventSource | null = null
  let pollTimer: number | null = null
  let reconnectTimer: number | null = null
  let pollEpoch = 0
  let errorCount = 0
  let connState: 'connected' | 'reconnecting' | 'polling' = 'reconnecting'
  let closed = false

  const emitState = (next: 'connected' | 'reconnecting' | 'polling') => {
    connState = next
    handlers.onConnectionChange?.(next)
  }

  const clearReconnect = () => {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  const stopPolling = () => {
    pollEpoch += 1
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  const schedulePoll = (epoch: number) => {
    if (closed || epoch !== pollEpoch) return
    pollTimer = window.setTimeout(async () => {
      if (closed || epoch !== pollEpoch) return
      try {
        const res = await api.listTasks({ limit: 40 })
        if (!closed && epoch === pollEpoch) {
          handlers.onSnapshot({ tasks: res.tasks, hasMore: res.hasMore, stats: res.stats })
        }
      } catch {
        // retry on next tick
      }
      schedulePoll(epoch)
    }, 2500)
  }

  const startPolling = () => {
    if (closed || pollTimer !== null) return
    pollEpoch += 1
    emitState('polling')
    schedulePoll(pollEpoch)
  }

  const scheduleReconnect = (delayMs: number) => {
    clearReconnect()
    if (closed) return
    reconnectTimer = window.setTimeout(async () => {
      reconnectTimer = null
      if (closed) return
      await wakePageHost()
      if (closed) return
      if (magpieBridge.isEmbedded() || !sessionToken) {
        await ensureSessionToken(true).catch(() => {})
      }
      if (closed) return
      connect()
    }, delayMs)
  }

  const connect = () => {
    if (closed) return
    clearReconnect()
    activeEs?.close()
    const currentEs = new EventSource(withTokenQuery('api/events'))
    activeEs = currentEs

    currentEs.onopen = () => {
      if (closed || activeEs !== currentEs) return
      errorCount = 0
      stopPolling()
      emitState('connected')
    }

    const bind = <T,>(event: string, fn: (data: T) => void) => {
      currentEs.addEventListener(event, (ev) => {
        if (closed || activeEs !== currentEs) return
        try {
          fn(JSON.parse((ev as MessageEvent).data) as T)
        } catch {
          // ignore malformed payload
        }
      })
    }

    bind<{ tasks: Task[]; hasMore?: boolean; stats: Stats }>('snapshot', handlers.onSnapshot)
    bind<{ task: Task; stats: Stats }>('task:update', handlers.onTaskUpdate)
    bind<{ task: Task; result: TaskResult; stats: Stats }>('task:result', handlers.onTaskResult)
    bind<{ task: Task; stats: Stats }>('task:done', handlers.onTaskDone)
    bind<{ id: string; stats: Stats }>('task:delete', handlers.onTaskDelete)

    currentEs.onerror = () => {
      if (closed || activeEs !== currentEs) return
      currentEs.close()
      activeEs = null
      errorCount += 1
      void wakePageHost()

      // Desktop direct-loopback self-heal: if Bun host was stopped by another plugin action,
      // navigate back to the Magpie bootstrap page so servePluginPage wakes pageHost.
      if (errorCount >= 6 && bootPageUrl && !window.location.pathname.includes('/_magpie/service/')) {
        window.location.replace(bootPageUrl)
        return
      }

      if (errorCount >= 3) {
        startPolling()
        scheduleReconnect(10_000)
      } else {
        emitState('reconnecting')
        scheduleReconnect(1200 * errorCount)
      }
    }
  }

  const unsubVisibility = magpieBridge.onVisibility((visible) => {
    if (!visible || closed) return
    if (connState !== 'connected') {
      void wakePageHost()
      scheduleReconnect(200)
    }
  })

  connect()

  return () => {
    closed = true
    unsubVisibility()
    clearReconnect()
    stopPolling()
    activeEs?.close()
    activeEs = null
  }
}
