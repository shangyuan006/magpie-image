import { useEffect, useMemo, useRef, useState } from 'react'
import { withTokenQuery } from '../lib/api'
import type { Stats, Task, TaskResult } from '../types'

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
  if (!bytes) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

interface Props {
  allTasks: Task[]
  filteredTasks: Task[]
  stats: Stats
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
  onOpenLightbox: (task: Task, result: TaskResult) => void
  onCancelTask: (id: string) => void
  onRetryTask: (id: string) => void
  onToggleFavorite: (task: Task) => void
  onDeleteTask: (id: string) => void
  onReuseTask: (task: Task) => void
  onUseResultAsRef: (task: Task, result: TaskResult) => void
  onReversePrompt: (task: Task, result: TaskResult) => void
}

export function GalleryView(props: Props) {
  const [confirmDeleteId, setConfirmDeleteId] = useState('')
  const confirmTimerRef = useRef<number | null>(null)

  const uniqueModels = useMemo(() => {
    const set = new Set<string>()
    for (const t of props.allTasks) {
      if (t.model) set.add(t.model)
    }
    return Array.from(set)
  }, [props.allTasks])

  // Reset stale model filter if all tasks of that model were deleted.
  useEffect(() => {
    if (props.modelFilter && !uniqueModels.includes(props.modelFilter)) {
      props.onModelFilterChange('')
    }
  }, [props.modelFilter, uniqueModels, props.onModelFilterChange])

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current)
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
        </div>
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
                      <span className={`badge badge-${task.status}`}>
                        {STATUS_LABELS[task.status] || task.status}
                      </span>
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
                                  #{res.index + 1} {res.status === 'running' ? '正在绘制…' : '排队中…'}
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
          </div>
        )}
      </div>
    </section>
  )
}
