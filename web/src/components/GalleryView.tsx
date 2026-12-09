import { useEffect, useMemo, useRef, useState } from 'react'
import { withTokenQuery } from '../lib/api'
import type { Stats, StorageUsage, Task, TaskResult } from '../types'

const STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '生成中',
  succeeded: '已完成',
  partial_failed: '部分成功',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
}

function formatTime(iso: string): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch {
    return iso
  }
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function formatElapsed(startIso: string, nowMs: number): string {
  if (!startIso) return ''
  const ms = Date.parse(startIso)
  if (!Number.isFinite(ms)) return ''
  const secs = Math.max(0, Math.floor((nowMs - ms) / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return `${mins}m${String(rem).padStart(2, '0')}s`
}

interface Props {
  allTasks: Task[]
  filteredTasks: Task[]
  stats: Stats
  storageUsage: StorageUsage | null
  hasMore: boolean
  loadingMore: boolean
  filterTab: 'all' | 'favorite' | 'text' | 'edit'
  searchQuery: string
  modelFilter: string
  connectionState: 'connected' | 'reconnecting' | 'polling'
  gatewayOk: boolean | null
  gatewayUrl: string
  busyTaskIds: Set<string>
  onFilterTabChange: (tab: 'all' | 'favorite' | 'text' | 'edit') => void
  onSearchChange: (q: string) => void
  onModelFilterChange: (m: string) => void
  onLoadMore: () => void
  onOpenLightbox: (task: Task, result: TaskResult) => void
  onCancelTask: (id: string) => void
  onRetryTask: (id: string) => void
  onRetryFailedTask: (id: string) => void
  onToggleFavorite: (task: Task) => void
  onDeleteTask: (id: string) => void
  onCleanupFailed: () => Promise<void>
  onBatchDeleteTasks: (ids: string[]) => Promise<void>
  onReuseTask: (task: Task) => void
  onUseResultAsRef: (task: Task, result: TaskResult) => void
  onReversePrompt: (task: Task, result: TaskResult) => void
}

export function GalleryView(props: Props) {
  const [confirmDeleteId, setConfirmDeleteId] = useState('')
  const [confirmCleanup, setConfirmCleanup] = useState(false)
  const [batchMode, setBatchMode] = useState(false)
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(() => new Set())
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const confirmTimerRef = useRef<number | null>(null)
  const cleanupTimerRef = useRef<number | null>(null)
  const batchConfirmTimerRef = useRef<number | null>(null)

  const hasActiveTasks = useMemo(
    () => props.filteredTasks.some((t) => t.status === 'queued' || t.status === 'running'),
    [props.filteredTasks],
  )

  useEffect(() => {
    if (!hasActiveTasks) return
    setNowMs(Date.now())
    const id = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [hasActiveTasks])

  const uniqueModels = useMemo(() => {
    const set = new Set<string>(props.stats.models || [])
    for (const t of props.allTasks) {
      if (t.model) set.add(t.model)
    }
    return Array.from(set).sort()
  }, [props.stats.models, props.allTasks])

  // Reset stale model filter if all tasks of that model were deleted from SQLite.
  useEffect(() => {
    if (props.modelFilter && uniqueModels.length > 0 && !uniqueModels.includes(props.modelFilter)) {
      props.onModelFilterChange('')
    }
  }, [props.modelFilter, uniqueModels, props.onModelFilterChange])

  // Prune selectedTaskIds that are no longer visible.
  useEffect(() => {
    if (!batchMode) return
    const visible = new Set(props.filteredTasks.map((t) => t.id))
    setSelectedTaskIds((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (visible.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [batchMode, props.filteredTasks])

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current)
      if (cleanupTimerRef.current !== null) window.clearTimeout(cleanupTimerRef.current)
      if (batchConfirmTimerRef.current !== null) window.clearTimeout(batchConfirmTimerRef.current)
    }
  }, [])

  const armDelete = (taskId: string) => {
    if (confirmDeleteId === taskId) {
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current)
      setConfirmDeleteId('')
      props.onDeleteTask(taskId)
      return
    }
    setConfirmDeleteId(taskId)
    if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current)
    confirmTimerRef.current = window.setTimeout(() => setConfirmDeleteId(''), 3500)
  }

  const armCleanupFailed = async () => {
    if (batchBusy) return
    if (confirmCleanup) {
      if (cleanupTimerRef.current !== null) window.clearTimeout(cleanupTimerRef.current)
      setConfirmCleanup(false)
      setBatchBusy(true)
      try {
        await props.onCleanupFailed()
      } finally {
        setBatchBusy(false)
      }
      return
    }
    setConfirmCleanup(true)
    if (cleanupTimerRef.current !== null) window.clearTimeout(cleanupTimerRef.current)
    cleanupTimerRef.current = window.setTimeout(() => setConfirmCleanup(false), 3500)
  }

  const armBatchDelete = async () => {
    if (batchBusy || selectedTaskIds.size === 0) return
    if (confirmBatchDelete) {
      if (batchConfirmTimerRef.current !== null) window.clearTimeout(batchConfirmTimerRef.current)
      setConfirmBatchDelete(false)
      setBatchBusy(true)
      try {
        await props.onBatchDeleteTasks(Array.from(selectedTaskIds))
        setSelectedTaskIds(new Set())
        setBatchMode(false)
      } finally {
        setBatchBusy(false)
      }
      return
    }
    setConfirmBatchDelete(true)
    if (batchConfirmTimerRef.current !== null) window.clearTimeout(batchConfirmTimerRef.current)
    batchConfirmTimerRef.current = window.setTimeout(() => setConfirmBatchDelete(false), 3500)
  }

  const toggleSelectTask = (id: string) => {
    setConfirmBatchDelete(false)
    setSelectedTaskIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const storageTooltip = props.storageUsage
    ? `生成图 ${formatBytes(props.storageUsage.outputsBytes)} · 参考图 ${formatBytes(
        props.storageUsage.uploadsBytes + props.storageUsage.refsBytes,
      )} · 导出 ${formatBytes(props.storageUsage.exportsBytes)} · 数据库 ${formatBytes(props.storageUsage.dbBytes)}`
    : ''

  return (
    <section className="gallery-main">
      <header className="gallery-toolbar">
        <div className="toolbar-row">
          <div className="status-pills">
            <span
              className={`chip ${
                props.gatewayOk === null ? 'chip-muted' : props.gatewayOk ? 'chip-ok' : 'chip-err'
              }`}
              title={props.gatewayUrl ? `Magpie 网关：${props.gatewayUrl}` : 'Magpie 网关'}
            >
              {props.gatewayOk === null
                ? '检测网关中…'
                : props.gatewayOk
                  ? 'Magpie 网关在线'
                  : '网关离线'}
            </span>
            <span className="chip chip-muted">
              {props.connectionState === 'connected'
                ? '实时流已连'
                : props.connectionState === 'polling'
                  ? '轮询模式'
                  : '重连中…'}
            </span>
            <span className="chip chip-muted">
              任务 {props.stats.totalTasks} · 进行中 {props.stats.runningTasks} · 出图 {props.stats.totalImages}
            </span>
            {props.storageUsage && (
              <span className="chip chip-muted" title={storageTooltip}>
                存储 {formatBytes(props.storageUsage.totalBytes)}
              </span>
            )}
          </div>

          <div className="filter-tabs">
            {([
              ['all', '全部'],
              ['favorite', '收藏'],
              ['text', '文生图'],
              ['edit', '图生图'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={props.filterTab === key ? 'active' : ''}
                onClick={() => props.onFilterTabChange(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="toolbar-row">
          <input
            type="text"
            className="text-input search-input"
            value={props.searchQuery}
            onChange={(e) => props.onSearchChange(e.target.value)}
            placeholder="搜索历史提示词或模型名称…"
          />
          {uniqueModels.length > 0 && (
            <select
              className="select-input model-filter"
              value={props.modelFilter}
              onChange={(e) => props.onModelFilterChange(e.target.value)}
            >
              <option value="">全部模型</option>
              {uniqueModels.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          )}
          <div className="inline-row">
            {props.stats.failedTasks > 0 && (
              <button
                type="button"
                className={`btn-ghost btn-xs danger-text ${confirmCleanup ? 'confirm-danger' : ''}`}
                disabled={batchBusy}
                onClick={() => void armCleanupFailed()}
                title="清理所有失败、已取消、已中断的任务及其本地缓存"
              >
                {confirmCleanup ? `确认清理 ${props.stats.failedTasks} 条？` : `清理失败 (${props.stats.failedTasks})`}
              </button>
            )}
            {props.filteredTasks.length > 0 && (
              <button
                type="button"
                className={batchMode ? 'btn-primary btn-xs' : 'btn-ghost btn-xs'}
                onClick={() => {
                  setBatchMode((v) => !v)
                  setSelectedTaskIds(new Set())
                  setConfirmBatchDelete(false)
                }}
              >
                {batchMode ? '退出批量' : '批量管理'}
              </button>
            )}
          </div>
        </div>

        {batchMode && (
          <div className="batch-bar">
            <span className="muted-sm">已选 {selectedTaskIds.size} / {props.filteredTasks.length} 条任务</span>
            <div className="inline-row">
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => setSelectedTaskIds(new Set(props.filteredTasks.map((t) => t.id)))}
              >
                全选当前
              </button>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => {
                  setSelectedTaskIds(new Set())
                  setConfirmBatchDelete(false)
                }}
              >
                清空选择
              </button>
              <button
                type="button"
                className={`btn-secondary btn-xs danger-text ${confirmBatchDelete ? 'confirm-danger' : ''}`}
                disabled={batchBusy || selectedTaskIds.size === 0}
                onClick={() => void armBatchDelete()}
              >
                {confirmBatchDelete
                  ? `确认删除 ${selectedTaskIds.size} 条？`
                  : `删除所选 (${selectedTaskIds.size})`}
              </button>
            </div>
          </div>
        )}
      </header>

      <div className="gallery-scroll">
        {props.filteredTasks.length === 0 ? (
          <div className="empty-state">
            <p className="empty-title">还没有符合条件的生图记录</p>
            <p className="muted-sm">在左侧输入提示词或粘贴参考图即可开始生成，任务将在后台持续运行，刷新或切页不会中断。</p>
          </div>
        ) : (
          <div className="task-feed">
            {props.filteredTasks.map((task) => {
              const isActive = task.status === 'queued' || task.status === 'running'
              const isBusy = props.busyTaskIds.has(task.id)
              const failedCount = task.status === 'partial_failed' ? task.results.filter((r) => !r.ok).length : 0
              const elapsedText = isActive ? formatElapsed(task.startedAt || task.createdAt, nowMs) : ''
              const sizeDesc =
                task.params?.customSize ||
                (task.params?.ratio && task.params.ratio !== 'auto' ? task.params.ratio : '自动尺寸')
              const resDesc =
                !task.params?.customSize && task.params?.resolution && task.params.resolution !== 'auto'
                  ? ` · ${task.params.resolution}`
                  : ''
              return (
                <article key={task.id} className={`task-card status-${task.status}`}>
                  <div className="task-card-head">
                    <div className="task-meta">
                      {batchMode && (
                        <input
                          type="checkbox"
                          className="task-check"
                          checked={selectedTaskIds.has(task.id)}
                          onChange={() => toggleSelectTask(task.id)}
                          aria-label={`选择任务 ${task.id}`}
                        />
                      )}
                      <span className={`badge badge-${task.status}`}>
                        {STATUS_LABELS[task.status] || task.status}
                      </span>
                      {elapsedText && (
                        <span className="badge badge-neutral elapsed-pill">已耗时 {elapsedText}</span>
                      )}
                      <span className="badge badge-neutral">
                        {task.mode === 'image-to-image' ? `图生图 (${task.references.length} 参考图)` : '文生图'}
                      </span>
                      <span className="meta-text">{task.model || 'Magpie 默认模型'}</span>
                      <span className="meta-text">{sizeDesc}{resDesc}</span>
                      <span className="meta-text">{formatTime(task.createdAt)}</span>
                    </div>
                    <div className="task-actions">
                      <button
                        type="button"
                        className={`btn-ghost btn-xs ${task.favorite ? 'fav-on' : ''}`}
                        disabled={isBusy}
                        onClick={() => props.onToggleFavorite(task)}
                        title={task.favorite ? '取消收藏' : '收藏'}
                      >
                        {task.favorite ? '★ 已收藏' : '☆ 收藏'}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => props.onReuseTask(task)}
                      >
                        复用参数
                      </button>
                      {failedCount > 0 && (
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          disabled={isBusy}
                          onClick={() => props.onRetryFailedTask(task.id)}
                          title={`仅重新生成失败的 ${failedCount} 张`}
                        >
                          补跑失败 ({failedCount})
                        </button>
                      )}
                      {isActive ? (
                        <button
                          type="button"
                          className="btn-ghost btn-xs danger-text"
                          disabled={isBusy}
                          onClick={() => props.onCancelTask(task.id)}
                        >
                          取消
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          disabled={isBusy}
                          onClick={() => props.onRetryTask(task.id)}
                        >
                          重试
                        </button>
                      )}
                      <button
                        type="button"
                        className={`btn-ghost btn-xs danger-text ${confirmDeleteId === task.id ? 'confirm-danger' : ''}`}
                        disabled={isBusy}
                        onClick={() => armDelete(task.id)}
                      >
                        {confirmDeleteId === task.id ? '确认删除？' : '删除'}
                      </button>
                    </div>
                  </div>

                  <p className="task-prompt">{task.prompt}</p>

                  {task.references.length > 0 && (
                    <div className="task-ref-strip">
                      <span className="muted-sm">参考图：</span>
                      {task.references.map((ref) => (
                        <img
                          key={ref.index}
                          className="mini-ref-img"
                          src={withTokenQuery(`api/tasks/${encodeURIComponent(task.id)}/refs/${ref.index}`)}
                          alt={ref.originalName}
                          title={ref.originalName}
                          loading="lazy"
                          decoding="async"
                          crossOrigin="anonymous"
                        />
                      ))}
                    </div>
                  )}

                  {isActive && (
                    <div className="progress-track">
                      <div className="progress-fill" style={{ width: `${Math.max(6, task.progress)}%` }} />
                    </div>
                  )}

                  {task.error && !isActive && (
                    <p className="task-error">{task.error}</p>
                  )}

                  <div className={`result-grid cols-${Math.min(4, Math.max(1, task.count))}`}>
                    {task.results.map((res) => (
                      <div key={res.index} className={`result-tile tile-${res.status}`}>
                        {res.ok && res.imageUrl ? (
                          <>
                            <div
                              className="result-img-wrap"
                              onClick={() => props.onOpenLightbox(task, res)}
                            >
                              <img
                                src={withTokenQuery(res.imageUrl)}
                                alt={`结果 #${res.index + 1}`}
                                loading="lazy"
                                decoding="async"
                                crossOrigin="anonymous"
                              />
                              <div className="result-overlay">
                                <span>
                                  {res.outputFormat?.toUpperCase() || 'IMG'}
                                  {res.bytes ? ` · ${formatBytes(res.bytes)}` : ''}
                                  {res.elapsedMs ? ` · ${(res.elapsedMs / 1000).toFixed(1)}s` : ''}
                                </span>
                              </div>
                            </div>
                            <div className="tile-bar">
                              <button
                                type="button"
                                className="btn-ghost btn-xs"
                                onClick={() => props.onOpenLightbox(task, res)}
                              >
                                预览
                              </button>
                              <button
                                type="button"
                                className="btn-ghost btn-xs"
                                onClick={() => props.onUseResultAsRef(task, res)}
                              >
                                设为参考图
                              </button>
                              <button
                                type="button"
                                className="btn-ghost btn-xs"
                                onClick={() => props.onReversePrompt(task, res)}
                              >
                                反推提示词
                              </button>
                            </div>
                          </>
                        ) : (
                          <div className="result-placeholder">
                            {res.status === 'running' || res.status === 'queued' ? (
                              <>
                                <div className="mini-spinner" />
                                <span className="muted-sm">
                                  #{res.index + 1}{' '}
                                  {res.status === 'running'
                                    ? elapsedText
                                      ? `正在绘制 · ${elapsedText}`
                                      : '正在绘制…'
                                    : '排队中…'}
                                </span>
                              </>
                            ) : (
                              <>
                                <span className="badge badge-failed">#{res.index + 1} {STATUS_LABELS[res.status] || res.status}</span>
                                {res.error && <p className="tile-err">{res.error}</p>}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </article>
              )
            })}

            {props.hasMore && (
              <div className="load-more-wrap">
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  disabled={props.loadingMore}
                  onClick={props.onLoadMore}
                >
                  {props.loadingMore ? '正在加载更多历史…' : '加载更多历史记录'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  )
}
