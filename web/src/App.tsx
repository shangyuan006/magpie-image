import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { GalleryView } from './components/GalleryView'
import { GenerationPanel } from './components/GenerationPanel'
import { ImageLightbox } from './components/ImageLightbox'
import { PromptAssistantDrawer, type ReverseTarget } from './components/PromptAssistantDrawer'
import {
  api,
  connectEventStream,
  ensureSessionToken,
  initSessionFromHash,
} from './lib/api'
import { magpieBridge } from './lib/bridge'
import type {
  ChatModelItem,
  GenerationMode,
  ImageModelItem,
  Preset,
  ReferenceUpload,
  RouteGroupItem,
  Stats,
  StorageUsage,
  Task,
  TaskResult,
} from './types'

interface Toast {
  id: number
  text: string
  isError: boolean
}

const EMPTY_STATS: Stats = {
  totalTasks: 0,
  runningTasks: 0,
  succeededTasks: 0,
  failedTasks: 0,
  totalImages: 0,
}

const MAX_REFS = 8
const PAGE_SIZE = 40
const VALID_RATIOS = new Set(['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16'])

function isLikelyImageFile(file: File): boolean {
  return file.type.startsWith('image/') || (!file.type && /\.(png|jpe?g|webp|gif|avif)$/i.test(file.name))
}

function scrollToStudioTopOnNarrow(): void {
  if (typeof window !== 'undefined' && window.innerWidth <= 920) {
    document.querySelector('.studio-sidebar')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
}

function matchesGalleryFilter(
  t: Task,
  filterTab: 'all' | 'favorite' | 'text' | 'edit',
  modelFilter: string,
  searchQuery: string,
): boolean {
  const q = searchQuery.trim().toLowerCase()
  if (filterTab === 'favorite' && !t.favorite) return false
  if (filterTab === 'text' && t.mode !== 'text-to-image') return false
  if (filterTab === 'edit' && t.mode !== 'image-to-image') return false
  if (modelFilter && t.model !== modelFilter) return false
  if (q && !t.prompt.toLowerCase().includes(q) && !t.model.toLowerCase().includes(q)) return false
  return true
}

export function App() {
  const [mode, setMode] = useState<GenerationMode>('text-to-image')
  const [model, setModel] = useState('')
  const [prompt, setPrompt] = useState('')
  const [ratio, setRatio] = useState('auto')
  const [resolution, setResolution] = useState('auto')
  const [customSize, setCustomSize] = useState('')
  const [quality, setQuality] = useState('auto')
  const [background, setBackground] = useState('auto')
  const [outputFormat, setOutputFormat] = useState('auto')
  const [count, setCount] = useState(1)
  const [concurrency, setConcurrency] = useState(2)
  const [extraJson, setExtraJson] = useState('')

  const [promptModel, setPromptModel] = useState('')
  const [visionModel, setVisionModel] = useState('')

  const [imageModels, setImageModels] = useState<ImageModelItem[]>([])
  const [chatModels, setChatModels] = useState<ChatModelItem[]>([])
  const [groups, setGroups] = useState<RouteGroupItem[]>([])
  const [presets, setPresets] = useState<Preset[]>([])
  const [uploads, setUploads] = useState<ReferenceUpload[]>([])
  const [selectedUploadIds, setSelectedUploadIds] = useState<string[]>([])
  const [tasks, setTasks] = useState<Task[]>([])
  const [hasMoreTasks, setHasMoreTasks] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [stats, setStats] = useState<Stats>(EMPTY_STATS)
  const [storageUsage, setStorageUsage] = useState<StorageUsage | null>(null)
  const [busyTaskIds, setBusyTaskIds] = useState<Set<string>>(() => new Set())

  const [gatewayOk, setGatewayOk] = useState<boolean | null>(null)
  const [gatewayUrl, setGatewayUrl] = useState('')
  const [connectionState, setConnectionState] = useState<'connected' | 'reconnecting' | 'polling'>('reconnecting')
  const [loadingModels, setLoadingModels] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [toast, setToast] = useState<Toast | null>(null)

  const [filterTab, setFilterTab] = useState<'all' | 'favorite' | 'text' | 'edit'>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [modelFilter, setModelFilter] = useState('')
  const [serverFilteredTasks, setServerFilteredTasks] = useState<Task[] | null>(null)
  const [serverHasMore, setServerHasMore] = useState(false)

  const [lightboxKey, setLightboxKey] = useState<{ taskId: string; index: number } | null>(null)
  const [assistantOpen, setAssistantOpen] = useState(false)
  const [assistantTab, setAssistantTab] = useState<'text' | 'image' | 'inspiration' | 'sessions'>('text')
  const [reverseTarget, setReverseTarget] = useState<ReverseTarget | null>(null)

  const toastSeqRef = useRef(0)
  const toastTimerRef = useRef<number | null>(null)
  const filterReqSeqRef = useRef(0)
  const lightboxOpenRef = useRef(false)
  const filterStateRef = useRef({ filterTab, modelFilter, searchQuery })
  filterStateRef.current = { filterTab, modelFilter, searchQuery }

  const showToast = useCallback((text: string, isError = false) => {
    const id = ++toastSeqRef.current
    setToast({ id, text, isError })
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToast((cur) => (cur?.id === id ? null : cur))
    }, isError ? 5000 : 3000)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  const loadModels = useCallback(async (force = false) => {
    setLoadingModels(true)
    try {
      const res = await api.listModels(force)
      setImageModels(res.imageModels)
      setChatModels(res.chatModels)
      setGroups(res.groups)
      setGatewayUrl(res.gatewayUrl)
      if (force) setGatewayOk(true)
    } catch (err) {
      if (force) setGatewayOk(false)
      showToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setLoadingModels(false)
    }
  }, [showToast])

  const refreshStorage = useCallback(() => {
    api
      .getStorageUsage()
      .then((res) => setStorageUsage(res.usage))
      .catch(() => {})
  }, [])

  const handleUploadFiles = useCallback(async (files: File[]) => {
    const valid = files.filter(isLikelyImageFile)
    if (valid.length === 0) return
    setUploading(true)
    try {
      const res = await api.uploadReferences(valid.slice(0, MAX_REFS))
      setUploads((prev) => [...res.uploads, ...prev])
      refreshStorage()
      const remaining = MAX_REFS - selectedUploadIds.length
      if (remaining <= 0) {
        showToast(`已上传 ${res.uploads.length} 张参考图；当前已选满 ${MAX_REFS} 张，请先取消部分选中`, true)
      } else {
        const toAdd = res.uploads.slice(0, remaining).map((u) => u.id)
        setSelectedUploadIds((prev) => [...prev, ...toAdd].slice(0, MAX_REFS))
        setMode('image-to-image')
        showToast(
          res.uploads.length > remaining
            ? `已上传 ${res.uploads.length} 张，自动勾选前 ${remaining} 张（上限 ${MAX_REFS} 张）`
            : `已添加 ${res.uploads.length} 张参考图并切换为图生图`,
        )
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setUploading(false)
    }
  }, [selectedUploadIds.length, showToast, refreshStorage])

  useEffect(() => {
    let cleanupStream: (() => void) | null = null
    let cancelled = false

    const boot = async () => {
      const hashInfo = initSessionFromHash()
      // Non-blocking theme sync so initial data load never stalls 3s on bridge timeout.
      void magpieBridge.syncInitialTheme(hashInfo.dark, hashInfo.lang, hashInfo.wall)
      await ensureSessionToken()
      if (cancelled) return

      api
        .health()
        .then((health) => {
          if (!cancelled) setGatewayOk(health.gateway.ok)
        })
        .catch(() => {
          if (!cancelled) setGatewayOk(false)
        })

      void loadModels(false)
      refreshStorage()

      try {
        const [prefRes, presetRes, upRes] = await Promise.all([
          api.getPreferences(),
          api.listPresets(),
          api.listUploads(),
        ])
        if (cancelled) return
        const p = prefRes.preferences
        setModel(p.imageModel || '')
        setPromptModel(p.promptModel || '')
        setVisionModel(p.visionModel || '')
        setRatio(p.ratio || 'auto')
        setResolution(p.resolution || 'auto')
        setCustomSize(p.customSize || '')
        setQuality(p.quality || 'auto')
        setBackground(p.background || 'auto')
        setOutputFormat(p.background === 'transparent' && p.outputFormat === 'jpeg' ? 'png' : p.outputFormat || 'auto')
        setCount(p.count || 1)
        setConcurrency(p.concurrency || 2)
        setExtraJson(p.extraJson || '')
        setPresets(presetRes.presets)
        setUploads(upRes.uploads)
      } catch (err) {
        if (!cancelled) showToast(err instanceof Error ? err.message : String(err), true)
      }

      if (cancelled) return
      const upsertTask = (incoming: Task) => {
        setTasks((prev) => {
          const idx = prev.findIndex((t) => t.id === incoming.id)
          if (idx < 0) return [incoming, ...prev]
          const next = prev.slice()
          next[idx] = incoming
          return next
        })
        setServerFilteredTasks((prev) => {
          if (prev === null) return null
          const { filterTab: ft, modelFilter: mf, searchQuery: sq } = filterStateRef.current
          const matches = matchesGalleryFilter(incoming, ft, mf, sq)
          const idx = prev.findIndex((t) => t.id === incoming.id)
          if (!matches) {
            return idx < 0 ? prev : prev.filter((t) => t.id !== incoming.id)
          }
          if (idx < 0) return [incoming, ...prev]
          const next = prev.slice()
          next[idx] = incoming
          return next
        })
      }

      cleanupStream = connectEventStream({
        onSnapshot: ({ tasks: list, hasMore, stats: st }) => {
          if (cancelled) return
          setTasks(list)
          setHasMoreTasks(Boolean(hasMore))
          setStats(st)
          refreshStorage()
        },
        onTaskUpdate: ({ task, stats: st }) => {
          if (cancelled) return
          upsertTask(task)
          setStats(st)
        },
        onTaskResult: ({ task, stats: st }) => {
          if (cancelled) return
          upsertTask(task)
          setStats(st)
        },
        onTaskDone: ({ task, stats: st }) => {
          if (cancelled) return
          upsertTask(task)
          setStats(st)
          refreshStorage()
        },
        onTaskDelete: ({ id, stats: st }) => {
          if (cancelled) return
          setTasks((prev) => prev.filter((t) => t.id !== id))
          setServerFilteredTasks((prev) => (prev === null ? null : prev.filter((t) => t.id !== id)))
          setStats(st)
          refreshStorage()
        },
        onConnectionChange: (s) => {
          if (!cancelled) setConnectionState(s)
        },
      })
    }

    void boot()
    return () => {
      cancelled = true
      cleanupStream?.()
    }
  }, [loadModels, showToast, refreshStorage])

  useEffect(() => {
    const onDragOver = (e: DragEvent) => e.preventDefault()
    const onDrop = (e: DragEvent) => e.preventDefault()
    const onPaste = (e: ClipboardEvent) => {
      // Do not hijack clipboard paste while Lightbox or Prompt Assistant modal is open.
      if (lightboxOpenRef.current || assistantOpen) return
      const items = Array.from(e.clipboardData?.items || [])
      const imageFiles: File[] = []
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) imageFiles.push(file)
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault()
        void handleUploadFiles(imageFiles)
      }
    }
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    window.addEventListener('paste', onPaste)
    return () => {
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('paste', onPaste)
    }
  }, [handleUploadFiles, assistantOpen])

  const handleToggleUploadSelect = (id: string) => {
    const exists = selectedUploadIds.includes(id)
    if (!exists && selectedUploadIds.length >= MAX_REFS) {
      showToast(`单次图生图最多选择 ${MAX_REFS} 张参考图`, true)
      return
    }
    const next = exists ? selectedUploadIds.filter((x) => x !== id) : [...selectedUploadIds, id]
    setSelectedUploadIds(next)
    setMode(next.length > 0 ? 'image-to-image' : 'text-to-image')
  }

  const handleMoveUploadSelect = (id: string, delta: -1 | 1) => {
    setSelectedUploadIds((prev) => {
      const idx = prev.indexOf(id)
      const target = idx + delta
      if (idx < 0 || target < 0 || target >= prev.length) return prev
      const next = prev.slice()
      const [item] = next.splice(idx, 1)
      next.splice(target, 0, item)
      return next
    })
  }

  const handleDeleteUpload = async (id: string) => {
    try {
      await api.deleteUpload(id)
      setUploads((prev) => prev.filter((u) => u.id !== id))
      refreshStorage()
      const wasSelected = selectedUploadIds.includes(id)
      if (wasSelected) {
        const next = selectedUploadIds.filter((x) => x !== id)
        setSelectedUploadIds(next)
        if (next.length === 0) setMode('text-to-image')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleSubmit = async () => {
    if (submitting) return
    let parsedExtra: Record<string, unknown> = {}
    if (extraJson.trim()) {
      try {
        const parsed = JSON.parse(extraJson)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not object')
        }
        parsedExtra = parsed as Record<string, unknown>
      } catch {
        showToast('高级透传参数必须是合法 JSON 对象，例如 {"seed": 42}', true)
        return
      }
    }
    const trimmedPrompt = prompt.trim()
    const allowEmptyForLayer = Boolean(parsedExtra.layer_decomposition) && selectedUploadIds.length > 0
    if (!trimmedPrompt && !allowEmptyForLayer) {
      showToast('请先输入提示词', true)
      return
    }
    if (mode === 'image-to-image' && selectedUploadIds.length === 0) {
      showToast('图生图模式请至少勾选 1 张参考图', true)
      return
    }
    setSubmitting(true)
    try {
      await api.createTask({
        mode,
        model: model.trim(),
        prompt: trimmedPrompt,
        ratio,
        resolution,
        customSize: customSize.trim(),
        quality,
        background,
        outputFormat,
        count,
        concurrency,
        extraJson: extraJson.trim(),
        uploadIds: mode === 'image-to-image' ? selectedUploadIds : [],
      })
      showToast('任务已提交，后台正在绘制中…')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setSubmitting(false)
    }
  }

  const handleSaveDefaults = async () => {
    try {
      await api.savePreferences({
        imageModel: model,
        promptModel,
        visionModel,
        ratio,
        resolution,
        customSize,
        quality,
        background,
        outputFormat,
        count,
        concurrency,
        extraJson,
      })
      showToast('已将当前参数保存为默认设置')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleSavePreset = async (name: string) => {
    try {
      const res = await api.savePreset({
        name,
        config: {
          model,
          ratio,
          resolution,
          customSize,
          quality,
          background,
          outputFormat,
          count,
          concurrency,
          extraJson,
        },
      })
      setPresets((prev) => [res.preset, ...prev.filter((p) => p.id !== res.preset.id)])
      showToast(`已保存预设「${res.preset.name}」`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleApplyPreset = (preset: Preset) => {
    const c = preset.config || {}
    const nextBg = c.background !== undefined ? c.background : background
    const rawFmt = c.outputFormat !== undefined ? c.outputFormat : outputFormat
    const safeFmt = nextBg === 'transparent' && rawFmt === 'jpeg' ? 'png' : rawFmt
    if (c.model !== undefined) setModel(c.model)
    if (c.ratio !== undefined) setRatio(c.ratio)
    if (c.resolution !== undefined) setResolution(c.resolution)
    if (c.customSize !== undefined) setCustomSize(c.customSize)
    if (c.quality !== undefined) setQuality(c.quality)
    if (c.background !== undefined) setBackground(c.background)
    setOutputFormat(safeFmt)
    if (c.count !== undefined) setCount(c.count)
    if (c.concurrency !== undefined) setConcurrency(c.concurrency)
    if (c.extraJson !== undefined) setExtraJson(c.extraJson)
    showToast(`已应用预设「${preset.name}」`)
  }

  const handleDeletePreset = async (id: string) => {
    try {
      await api.deletePreset(id)
      setPresets((prev) => prev.filter((p) => p.id !== id))
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleReuseTask = (task: Task) => {
    const nextBg = task.params?.background || 'auto'
    const rawFmt = task.params?.outputFormat || 'auto'
    setPrompt(task.prompt)
    setModel(task.model || '')
    setRatio(task.params?.ratio || 'auto')
    setResolution(task.params?.resolution || 'auto')
    setCustomSize(task.params?.customSize || '')
    setQuality(task.params?.quality || 'auto')
    setBackground(nextBg)
    setOutputFormat(nextBg === 'transparent' && rawFmt === 'jpeg' ? 'png' : rawFmt)
    setCount(task.count || 1)
    setConcurrency(task.concurrency || 2)
    setExtraJson(
      task.params?.extra && Object.keys(task.params.extra).length > 0
        ? JSON.stringify(task.params.extra, null, 2)
        : '',
    )
    if (task.mode === 'text-to-image') {
      setSelectedUploadIds([])
      setMode('text-to-image')
      showToast('已复用文生图参数到左侧工作台')
    } else {
      const availableIds = new Set(uploads.map((u) => u.id))
      const matched = (task.references || [])
        .map((r) => r.uploadId)
        .filter((id): id is string => Boolean(id) && availableIds.has(id))
        .slice(0, MAX_REFS)
      setSelectedUploadIds(matched)
      setMode('image-to-image')
      if (matched.length > 0) {
        showToast(`已复用图生图参数并自动勾选 ${matched.length} 张原参考图`)
      } else {
        showToast('已复用图生图参数（原参考图不在上传区，如需沿用可直接点卡片「重试」）')
      }
    }
    scrollToStudioTopOnNarrow()
  }

  const handleUseResultAsRef = async (task: Task, result: TaskResult) => {
    try {
      const res = await api.addResultAsReference(task.id, result.index)
      setUploads((prev) => [res.upload, ...prev])
      refreshStorage()
      if (selectedUploadIds.length >= MAX_REFS) {
        showToast(`已保存到参考图列表，但当前已选满 ${MAX_REFS} 张`, true)
      } else {
        setSelectedUploadIds((prev) => [...prev, res.upload.id].slice(0, MAX_REFS))
        setMode('image-to-image')
        showToast('已将该结果图加入参考图并切换为图生图')
      }
      scrollToStudioTopOnNarrow()
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleReversePrompt = (task: Task, result: TaskResult) => {
    setReverseTarget({ sourceType: 'result', taskId: task.id, imageIndex: result.index })
    setAssistantTab('image')
    setAssistantOpen(true)
  }

  const runTaskAction = async (id: string, fn: () => Promise<void>) => {
    setBusyTaskIds((prev) => new Set(prev).add(id))
    try {
      await fn()
    } finally {
      setBusyTaskIds((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }

  const isServerFiltered = filterTab !== 'all' || Boolean(modelFilter) || Boolean(searchQuery.trim())

  useEffect(() => {
    if (!isServerFiltered) {
      filterReqSeqRef.current += 1
      setServerFilteredTasks(null)
      setServerHasMore(false)
      return
    }
    const seq = ++filterReqSeqRef.current
    const delay = searchQuery.trim() ? 220 : 0
    const timer = window.setTimeout(() => {
      const modeParam =
        filterTab === 'text' ? 'text-to-image' : filterTab === 'edit' ? 'image-to-image' : ''
      api
        .listTasks({
          limit: PAGE_SIZE,
          favorite: filterTab === 'favorite',
          mode: modeParam,
          model: modelFilter,
          q: searchQuery.trim(),
        })
        .then((res) => {
          if (filterReqSeqRef.current === seq) {
            setServerFilteredTasks(res.tasks)
            setServerHasMore(Boolean(res.hasMore))
          }
        })
        .catch(() => {
          // Fall back to local filtered slice if offline/transient error
        })
    }, delay)
    return () => window.clearTimeout(timer)
  }, [isServerFiltered, filterTab, modelFilter, searchQuery])

  const filteredTasks = useMemo(() => {
    if (isServerFiltered && serverFilteredTasks !== null) {
      return serverFilteredTasks
    }
    return tasks.filter((t) => matchesGalleryFilter(t, filterTab, modelFilter, searchQuery))
  }, [isServerFiltered, serverFilteredTasks, tasks, filterTab, modelFilter, searchQuery])

  const activeHasMore = isServerFiltered ? serverHasMore : hasMoreTasks

  const handleLoadMore = async () => {
    if (loadingMore || !activeHasMore) return
    const currentList = isServerFiltered && serverFilteredTasks !== null ? serverFilteredTasks : tasks
    const last = currentList[currentList.length - 1]
    if (!last) return
    setLoadingMore(true)
    const seq = filterReqSeqRef.current
    try {
      const modeParam =
        filterTab === 'text' ? 'text-to-image' : filterTab === 'edit' ? 'image-to-image' : ''
      const res = await api.listTasks({
        limit: PAGE_SIZE,
        favorite: isServerFiltered && filterTab === 'favorite',
        mode: isServerFiltered ? modeParam : '',
        model: isServerFiltered ? modelFilter : '',
        q: isServerFiltered ? searchQuery.trim() : '',
        beforeCreatedAt: last.createdAt,
        beforeId: last.id,
      })
      if (isServerFiltered && filterReqSeqRef.current !== seq) return
      const appendUnique = (prev: Task[]) => {
        const seen = new Set(prev.map((t) => t.id))
        const extra = res.tasks.filter((t) => !seen.has(t.id))
        return extra.length > 0 ? [...prev, ...extra] : prev
      }
      if (isServerFiltered) {
        setServerFilteredTasks((prev) => appendUnique(prev || []))
        setServerHasMore(Boolean(res.hasMore))
      } else {
        setTasks(appendUnique)
        setHasMoreTasks(Boolean(res.hasMore))
      }
      setStats(res.stats)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setLoadingMore(false)
    }
  }

  const handleCleanupFailed = async () => {
    try {
      const res = await api.cleanupFailedTasks()
      setStats(res.stats)
      setStorageUsage(res.usage)
      if (isServerFiltered) {
        setServerFilteredTasks((prev) =>
          prev === null ? null : prev.filter((t) => !['failed', 'cancelled', 'interrupted'].includes(t.status)),
        )
      }
      showToast(res.deletedCount > 0 ? `已清理 ${res.deletedCount} 条失败/取消记录` : '没有需要清理的失败记录')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleBatchDeleteTasks = async (ids: string[]) => {
    try {
      const res = await api.batchDeleteTasks(ids)
      const idSet = new Set(ids)
      setTasks((prev) => prev.filter((t) => !idSet.has(t.id)))
      setServerFilteredTasks((prev) => (prev === null ? null : prev.filter((t) => !idSet.has(t.id))))
      setStats(res.stats)
      setStorageUsage(res.usage)
      showToast(`已批量删除 ${res.deletedCount} 条任务及本地原图`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true)
    }
  }

  // Lightbox navigates within the currently visible (filtered) gallery entries.
  const lightboxEntries = useMemo(() => {
    const list: { task: Task; result: TaskResult }[] = []
    for (const t of filteredTasks) {
      for (const r of t.results) {
        if (r.ok && r.imageUrl) list.push({ task: t, result: r })
      }
    }
    return list
  }, [filteredTasks])

  const lightboxIndex = useMemo(() => {
    if (!lightboxKey) return -1
    return lightboxEntries.findIndex(
      (e) => e.task.id === lightboxKey.taskId && e.result.index === lightboxKey.index,
    )
  }, [lightboxEntries, lightboxKey])

  lightboxOpenRef.current = lightboxIndex >= 0

  // Clear stale lightboxKey if its target task was deleted or filtered out.
  useEffect(() => {
    if (lightboxKey && lightboxIndex < 0) {
      setLightboxKey(null)
    }
  }, [lightboxKey, lightboxIndex])

  return (
    <div className="studio-layout">
      <GenerationPanel
        mode={mode}
        model={model}
        prompt={prompt}
        ratio={ratio}
        resolution={resolution}
        customSize={customSize}
        quality={quality}
        background={background}
        outputFormat={outputFormat}
        count={count}
        concurrency={concurrency}
        extraJson={extraJson}
        uploads={uploads}
        selectedUploadIds={selectedUploadIds}
        imageModels={imageModels}
        groups={groups}
        presets={presets}
        loadingModels={loadingModels}
        uploading={uploading}
        submitting={submitting}
        onModeChange={setMode}
        onModelChange={setModel}
        onPromptChange={setPrompt}
        onRatioChange={setRatio}
        onResolutionChange={setResolution}
        onCustomSizeChange={setCustomSize}
        onQualityChange={setQuality}
        onBackgroundChange={setBackground}
        onOutputFormatChange={setOutputFormat}
        onCountChange={setCount}
        onConcurrencyChange={setConcurrency}
        onExtraJsonChange={setExtraJson}
        onUploadFiles={handleUploadFiles}
        onToggleUploadSelect={handleToggleUploadSelect}
        onMoveUploadSelect={handleMoveUploadSelect}
        onDeleteUpload={handleDeleteUpload}
        onClearSelectedUploads={() => {
          setSelectedUploadIds([])
          setMode('text-to-image')
        }}
        onRefreshModels={() => loadModels(true)}
        onSaveDefaults={handleSaveDefaults}
        onApplyPreset={handleApplyPreset}
        onSavePreset={handleSavePreset}
        onDeletePreset={handleDeletePreset}
        onOpenAssistant={() => {
          setReverseTarget(null)
          setAssistantTab('text')
          setAssistantOpen(true)
        }}
        onSubmit={handleSubmit}
      />

      <GalleryView
        allTasks={tasks}
        filteredTasks={filteredTasks}
        stats={stats}
        storageUsage={storageUsage}
        hasMore={activeHasMore}
        loadingMore={loadingMore}
        filterTab={filterTab}
        searchQuery={searchQuery}
        modelFilter={modelFilter}
        connectionState={connectionState}
        gatewayOk={gatewayOk}
        gatewayUrl={gatewayUrl}
        busyTaskIds={busyTaskIds}
        onFilterTabChange={setFilterTab}
        onSearchChange={setSearchQuery}
        onModelFilterChange={setModelFilter}
        onLoadMore={() => void handleLoadMore()}
        onOpenLightbox={(task, result) => setLightboxKey({ taskId: task.id, index: result.index })}
        onCancelTask={(id) =>
          void runTaskAction(id, async () => {
            try {
              await api.cancelTask(id)
              showToast('已取消任务')
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), true)
            }
          })
        }
        onRetryTask={(id) =>
          void runTaskAction(id, async () => {
            try {
              await api.retryTask(id, false)
              showToast('已重新提交任务')
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), true)
            }
          })
        }
        onRetryFailedTask={(id) =>
          void runTaskAction(id, async () => {
            try {
              await api.retryTask(id, true)
              showToast('已仅补跑失败图片')
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), true)
            }
          })
        }
        onToggleFavorite={(task) =>
          void runTaskAction(task.id, async () => {
            try {
              await api.toggleFavorite(task.id, !task.favorite)
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), true)
            }
          })
        }
        onDeleteTask={(id) =>
          void runTaskAction(id, async () => {
            try {
              await api.deleteTask(id)
              showToast('已删除任务及本地原图')
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), true)
            }
          })
        }
        onCleanupFailed={handleCleanupFailed}
        onBatchDeleteTasks={handleBatchDeleteTasks}
        onReuseTask={handleReuseTask}
        onUseResultAsRef={handleUseResultAsRef}
        onReversePrompt={handleReversePrompt}
      />

      {lightboxIndex >= 0 && (
        <ImageLightbox
          entries={lightboxEntries}
          currentIndex={lightboxIndex}
          onClose={() => setLightboxKey(null)}
          onNavigate={(nextIdx) => {
            const target = lightboxEntries[nextIdx]
            if (target) setLightboxKey({ taskId: target.task.id, index: target.result.index })
          }}
          onUseAsReference={handleUseResultAsRef}
          onReversePrompt={handleReversePrompt}
          onReuseTask={handleReuseTask}
          onToast={showToast}
        />
      )}

      <PromptAssistantDrawer
        open={assistantOpen}
        initialTab={assistantTab}
        initialReverse={reverseTarget}
        chatModels={chatModels}
        promptModel={promptModel}
        visionModel={visionModel}
        uploads={uploads}
        tasks={tasks}
        onPromptModelChange={(m) => {
          setPromptModel(m)
          void api.savePreferences({ promptModel: m }).catch(() => {})
        }}
        onVisionModelChange={(m) => {
          setVisionModel(m)
          void api.savePreferences({ visionModel: m }).catch(() => {})
        }}
        onApplyPrompt={(nextPrompt, recRatio) => {
          setPrompt(nextPrompt)
          if (recRatio && recRatio !== 'auto' && VALID_RATIOS.has(recRatio) && !customSize) {
            setRatio(recRatio)
          }
          showToast('已将提示词填入主输入框')
        }}
        onClose={() => setAssistantOpen(false)}
        onToast={showToast}
      />

      {toast && (
        <div className={`toast ${toast.isError ? 'toast-err' : 'toast-ok'}`} role="status">
          {toast.text}
        </div>
      )}
    </div>
  )
}
