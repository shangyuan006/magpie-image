// Lightweight Magpie parent-window postMessage bridge client.

export interface MagpieTheme {
  dark: boolean
  lang?: string
  wall?: boolean
  tokens?: Record<string, string>
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: number
}

const MAX_BRIDGE_PNG_BYTES = 16 * 1024 * 1024
const TARGET_PNG_BYTES = 15.5 * 1024 * 1024
const MAX_BRIDGE_IMAGE_SIDE = 8192
const BRIDGE_IMAGE_TIMEOUT_MS = 35_000

class MagpieBridgeClient {
  private nextId = 1
  private pending = new Map<number, PendingCall>()
  private themeListeners = new Set<(theme: MagpieTheme) => void>()
  private visibilityListeners = new Set<(visible: boolean) => void>()
  private appliedTokenKeys = new Set<string>()
  private inIframe = window.parent !== window
  public theme: MagpieTheme = { dark: false, lang: 'zh', tokens: {} }
  public visible = true

  constructor() {
    window.addEventListener('message', (ev) => {
      if (ev.source !== window.parent) return
      const m = ev.data
      if (!m || typeof m !== 'object' || m.magpie !== 1) return

      if (m.event === 'theme' && m.data) {
        this.applyTheme(m.data as MagpieTheme)
        return
      }
      if (m.event === 'visibility') {
        this.visible = Boolean(m.data?.visible)
        for (const fn of this.visibilityListeners) fn(this.visible)
        return
      }
      if (typeof m.id === 'number') {
        const entry = this.pending.get(m.id)
        if (!entry) return
        this.pending.delete(m.id)
        window.clearTimeout(entry.timer)
        if (m.error) entry.reject(new Error(String(m.error)))
        else entry.resolve(m.result)
      }
    })
  }

  public isEmbedded(): boolean {
    return this.inIframe
  }

  public applyTheme(theme: MagpieTheme) {
    this.theme = theme
    const root = document.documentElement
    root.dataset.theme = theme.dark ? 'dark' : 'light'
    // Match Magpie pagebridge.js:123 ('light only' prevents browser auto-dark inversion).
    root.style.colorScheme = theme.dark ? 'dark' : 'light only'
    if (theme.lang) root.lang = theme.lang
    root.toggleAttribute('data-magpie-wall', Boolean(theme.wall))

    const nextKeys = new Set<string>()
    if (theme.tokens) {
      for (const [k, v] of Object.entries(theme.tokens)) {
        const prop = `--magpie-${k}`
        if (v) {
          root.style.setProperty(prop, v)
          nextKeys.add(prop)
        } else {
          root.style.removeProperty(prop)
        }
      }
    }
    for (const prev of this.appliedTokenKeys) {
      if (!nextKeys.has(prev)) root.style.removeProperty(prev)
    }
    this.appliedTokenKeys = nextKeys

    for (const fn of this.themeListeners) fn(theme)
  }

  public onTheme(fn: (theme: MagpieTheme) => void): () => void {
    this.themeListeners.add(fn)
    return () => this.themeListeners.delete(fn)
  }

  public onVisibility(fn: (visible: boolean) => void): () => void {
    this.visibilityListeners.add(fn)
    return () => this.visibilityListeners.delete(fn)
  }

  public call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 8000): Promise<T> {
    if (!this.inIframe) {
      return Promise.reject(new Error('当前未嵌入在 Magpie 窗口中'))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Magpie 桥接调用超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      })
      window.parent.postMessage({ magpie: 1, id, method, params }, '*')
    })
  }

  public async syncInitialTheme(hashDark?: boolean, hashLang?: string, hashWall?: boolean): Promise<void> {
    if (hashDark !== undefined) {
      this.applyTheme({ dark: hashDark, lang: hashLang || 'zh', wall: hashWall, tokens: {} })
    } else {
      const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches
      this.applyTheme({ dark: Boolean(prefersDark), lang: hashLang || 'zh', wall: hashWall, tokens: {} })
    }
    if (!this.inIframe) return
    try {
      const theme = await this.call<MagpieTheme>('theme', undefined, 3000)
      if (theme && typeof theme === 'object') {
        this.applyTheme(theme)
      }
    } catch {
      // Keep hash / prefers-color-scheme fallback
    }
  }

  public async getOptions(): Promise<Record<string, unknown>> {
    if (!this.inIframe) return {}
    try {
      const opts = await this.call<Record<string, unknown>>('options.get', undefined, 3000)
      return opts && typeof opts === 'object' ? opts : {}
    } catch {
      return {}
    }
  }

  public async copyImage(imageUrl: string): Promise<{ adapted: boolean }> {
    const { blob, adapted } = await fetchAsBridgePng(imageUrl)
    if (this.inIframe) {
      await this.call('image.copy', { png: blob }, BRIDGE_IMAGE_TIMEOUT_MS)
      return { adapted }
    }
    if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      return { adapted }
    }
    throw new Error('当前浏览器环境不支持直接复制图片，请右键图片复制或保存')
  }

  public async saveImage(imageUrl: string, name: string, origExt = 'png'): Promise<{ adapted: boolean; path?: string }> {
    if (this.inIframe) {
      const { blob, adapted } = await fetchAsBridgePng(imageUrl)
      const res = await this.call<{ path?: string }>('image.save', { png: blob, name }, BRIDGE_IMAGE_TIMEOUT_MS)
      return { adapted, path: res?.path }
    }
    // Standalone browser download: preserve original lossless file without forced PNG transcode.
    const res = await fetch(imageUrl, { mode: 'cors', cache: 'default' })
    if (!res.ok) throw new Error(`读取图片失败（HTTP ${res.status}）`)
    const raw = await res.blob()
    const ext = origExt.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png'
    const a = document.createElement('a')
    const url = URL.createObjectURL(raw)
    a.href = url
    a.download = `${name.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').slice(0, 64) || 'image'}.${ext}`
    a.style.display = 'none'
    document.body.appendChild(a)
    try {
      a.click()
    } finally {
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
    }
    return { adapted: false }
  }
}

async function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('图片转换为 PNG 失败'))
    }, 'image/png')
  })
}

async function fetchAsBridgePng(imageUrl: string): Promise<{ blob: Blob; adapted: boolean }> {
  const res = await fetch(imageUrl, { mode: 'cors', cache: 'default' })
  if (!res.ok) throw new Error(`读取图片失败（HTTP ${res.status}）`)
  const raw = await res.blob()

  // Decode dimensions so we enforce Magpie pageimage.go's 8192px max side limit too.
  const bitmap = await createImageBitmap(raw)
  try {
    const withinSide = bitmap.width <= MAX_BRIDGE_IMAGE_SIDE && bitmap.height <= MAX_BRIDGE_IMAGE_SIDE
    if (raw.type === 'image/png' && raw.size > 0 && raw.size <= MAX_BRIDGE_PNG_BYTES && withinSide) {
      return { blob: raw, adapted: false }
    }

    let width = bitmap.width
    let height = bitmap.height
    const maxSide = Math.max(width, height)
    if (maxSide > MAX_BRIDGE_IMAGE_SIDE) {
      const scale = MAX_BRIDGE_IMAGE_SIDE / maxSide
      width *= scale
      height *= scale
    }

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(width))
      canvas.height = Math.max(1, Math.round(height))
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('浏览器不支持 Canvas 绘图上下文')
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      const png = await canvasToPngBlob(canvas)
      if (png.size <= TARGET_PNG_BYTES) {
        return { blob: png, adapted: true }
      }
      width *= 0.85
      height *= 0.85
    }
    throw new Error('图片体积过大，无法适配 16 MB / 8192px PNG 限制，请右键图片另存或存到持久卷')
  } finally {
    bitmap.close()
  }
}

export async function copyTextSafe(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // Fall through to execCommand fallback
    }
  }
  const prevFocus = document.activeElement as HTMLElement | null
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
  document.body.appendChild(ta)
  let ok = false
  try {
    ta.focus({ preventScroll: true })
    ta.select()
    ok = document.execCommand('copy')
  } finally {
    ta.remove()
    prevFocus?.focus?.({ preventScroll: true })
  }
  if (!ok) {
    throw new Error('当前环境禁止自动复制，请手动全选复制')
  }
}

export const magpieBridge = new MagpieBridgeClient()
