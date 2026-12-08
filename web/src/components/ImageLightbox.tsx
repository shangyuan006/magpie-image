import { useEffect, useMemo, useRef, useState } from 'react'
import { api, withTokenQuery } from '../lib/api'
import { copyTextSafe, magpieBridge } from '../lib/bridge'
import type { Task, TaskResult } from '../types'

interface LightboxEntry {
  task: Task
  result: TaskResult
}

interface Props {
  entries: LightboxEntry[]
  currentIndex: number
  onClose: () => void
  onNavigate: (nextIndex: number) => void
  onUseAsReference: (task: Task, result: TaskResult) => void
  onReversePrompt: (task: Task, result: TaskResult) => void
  onReuseTask: (task: Task) => void
  onToast: (msg: string, isError?: boolean) => void
}

export function ImageLightbox(props: Props) {
  const { entries, currentIndex, onClose, onNavigate, onUseAsReference, onReversePrompt, onReuseTask, onToast } = props
  const entry = entries[currentIndex]
  const entryTaskId = entry?.task.id || ''
  const entryResultIndex = entry?.result.index ?? -1

  const [zoomed, setZoomed] = useState(false)
  const [compareMode, setCompareMode] = useState(false)
  const [compareRatio, setCompareRatio] = useState(50)
  const [busyAction, setBusyAction] = useState('')
  const compareBoxRef = useRef<HTMLDivElement | null>(null)

  const updateCompareFromClientX = (clientX: number) => {
    const el = compareBoxRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return
    const pct = ((clientX - rect.left) / rect.width) * 100
    setCompareRatio(Math.max(0, Math.min(100, pct)))
  }

  const hasRef = Boolean(entry?.task.references && entry.task.references.length > 0)
  const imgUrl = useMemo(
    () => (entry ? withTokenQuery(entry.result.imageUrl) : ''),
    [entry],
  )
  const firstRefUrl = useMemo(
    () =>
      entry && hasRef
        ? withTokenQuery(`api/tasks/${encodeURIComponent(entry.task.id)}/refs/0`)
        : '',
    [entry, hasRef],
  )

  // Reset zoom/compare only when the actual displayed image identity changes,
  // not when background SSE shifts `currentIndex`.
  useEffect(() => {
    setZoomed(false)
    setCompareMode(false)
    setCompareRatio(50)
  }, [entryTaskId, entryResultIndex])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
        return
      }
      const target = e.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase()
      if (
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        target?.isContentEditable ||
        target?.getAttribute('role') === 'slider'
      ) {
        return
      }
      if (e.key === 'ArrowLeft' && currentIndex > 0) {
        onNavigate(currentIndex - 1)
      } else if (e.key === 'ArrowRight' && currentIndex < entries.length - 1) {
        onNavigate(currentIndex + 1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [currentIndex, entries.length, onClose, onNavigate])

  if (!entry) return null
  const { task, result } = entry
  const isNonPngOrLarge = result.mime !== 'image/png' || result.bytes > 16 * 1024 * 1024

  const handleCopyImage = async () => {
    setBusyAction('copy')
    try {
      const { adapted } = await magpieBridge.copyImage(imgUrl)
      onToast(adapted ? '已转 PNG 并复制到剪贴板' : '已复制图片到剪贴板')
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setBusyAction('')
    }
  }

  const handleSavePng = async () => {
    setBusyAction('save')
    try {
      const name = `${task.id}-${result.index + 1}`
      const { adapted, path } = await magpieBridge.saveImage(imgUrl, name, result.outputFormat || 'png')
      onToast(
        path
          ? `已保存到 ${path}`
          : adapted
            ? '已适配导出为 PNG 下载'
            : '已触发下载',
      )
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setBusyAction('')
    }
  }

  const handleExportVolume = async () => {
    setBusyAction('export')
    try {
      const res = await api.exportImageToVolume(task.id, result.index)
      onToast(`已无损导出至持久卷：${res.exported.fileName}`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setBusyAction('')
    }
  }

  const handleCopyText = async (label: string, text: string) => {
    try {
      await copyTextSafe(text)
      onToast(`已复制${label}`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true)
    }
  }

  return (
    <div className="lightbox-backdrop" onClick={onClose}>
      <div className="lightbox-shell" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-stage">
          <div className="lightbox-top-controls">
            <span className="chip chip-muted">
              {currentIndex + 1} / {entries.length}
            </span>
            <div className="inline-row">
              {hasRef && (
                <button
                  type="button"
                  className={compareMode ? 'btn-primary btn-xs' : 'btn-secondary btn-xs'}
                  onClick={() => {
                    setZoomed(false)
                    setCompareMode((v) => !v)
                  }}
                >
                  {compareMode ? '退出原图对比' : '原图/结果对比'}
                </button>
              )}
              {!compareMode && (
                <button
                  type="button"
                  className="btn-secondary btn-xs"
                  onClick={() => setZoomed((z) => !z)}
                >
                  {zoomed ? '适应窗口' : '放大查看'}
                </button>
              )}
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={onClose}
              >
                关闭 (Esc)
              </button>
            </div>
          </div>

          <div className={`lightbox-canvas ${!compareMode && zoomed ? 'zoomed' : ''}`}>
            {compareMode && firstRefUrl ? (
              <div
                ref={compareBoxRef}
                className="compare-box"
                role="slider"
                tabIndex={0}
                aria-label="原图与生成结果对比滑块"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(compareRatio)}
                onPointerDown={(e) => {
                  if (e.button !== 0) return
                  e.preventDefault()
                  e.currentTarget.setPointerCapture(e.pointerId)
                  updateCompareFromClientX(e.clientX)
                }}
                onPointerMove={(e) => {
                  if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
                  updateCompareFromClientX(e.clientX)
                }}
                onPointerUp={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId)
                  }
                }}
                onPointerCancel={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId)
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowLeft') {
                    e.preventDefault()
                    e.stopPropagation()
                    setCompareRatio((r) => Math.max(0, r - 5))
                  } else if (e.key === 'ArrowRight') {
                    e.preventDefault()
                    e.stopPropagation()
                    setCompareRatio((r) => Math.min(100, r + 5))
                  } else if (e.key === 'Home') {
                    e.preventDefault()
                    e.stopPropagation()
                    setCompareRatio(0)
                  } else if (e.key === 'End') {
                    e.preventDefault()
                    e.stopPropagation()
                    setCompareRatio(100)
                  }
                }}
              >
                <img className="compare-base" src={imgUrl} alt="生成图" crossOrigin="anonymous" draggable={false} />
                <img
                  className="compare-overlay"
                  src={firstRefUrl}
                  alt="参考原图"
                  crossOrigin="anonymous"
                  draggable={false}
                  style={{ clipPath: `inset(0 ${100 - compareRatio}% 0 0)` }}
                />
                <div className="compare-divider" style={{ left: `${compareRatio}%` }}>
                  <span className="compare-handle" aria-hidden="true">↔</span>
                </div>
                <span className="compare-tag left">参考原图</span>
                <span className="compare-tag right">生成结果</span>
              </div>
            ) : (
              <img
                src={imgUrl}
                alt={task.prompt}
                crossOrigin="anonymous"
                onClick={() => setZoomed((z) => !z)}
              />
            )}

            {currentIndex > 0 && (
              <button
                type="button"
                className="lightbox-nav prev"
                onClick={() => onNavigate(currentIndex - 1)}
              >
                ‹
              </button>
            )}
            {currentIndex < entries.length - 1 && (
              <button
                type="button"
                className="lightbox-nav next"
                onClick={() => onNavigate(currentIndex + 1)}
              >
                ›
              </button>
            )}
          </div>
        </div>

        <aside className="lightbox-info">
          <div className="lightbox-actions">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={busyAction !== ''}
              onClick={handleCopyImage}
            >
              {busyAction === 'copy' ? '处理中…' : '复制图片'}
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={busyAction !== ''}
              onClick={handleSavePng}
            >
              {busyAction === 'save' ? '处理中…' : isNonPngOrLarge && magpieBridge.isEmbedded() ? '导出 PNG' : '保存图片'}
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={busyAction !== ''}
              onClick={handleExportVolume}
              title="直接无损复制到容器 /config/magpie/image-workbench/exports 目录"
            >
              {busyAction === 'export' ? '导出中…' : '存到持久卷'}
            </button>
          </div>

          {isNonPngOrLarge && (
            <p className="sandbox-tip">
              原图为 {result.outputFormat?.toUpperCase() || result.mime}（{(result.bytes / 1024 / 1024).toFixed(2)} MB）：
              可直接在左侧图片上 <strong>右键 → 图片另存为</strong> 无损保存原格式，或点「存到持久卷」。
            </p>
          )}

          <div className="lightbox-actions secondary">
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => {
                onUseAsReference(task, result)
                onClose()
              }}
            >
              设为图生图参考图
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => {
                onReversePrompt(task, result)
                onClose()
              }}
            >
              反推提示词
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => {
                onReuseTask(task)
                onClose()
              }}
            >
              复用全部参数
            </button>
          </div>

          <div className="info-section">
            <div className="field-head">
              <span className="sub-label">原始提示词</span>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => handleCopyText('提示词', task.prompt)}
              >
                复制
              </button>
            </div>
            <p className="info-text">{task.prompt}</p>
          </div>

          {result.revisedPrompt && (
            <div className="info-section">
              <div className="field-head">
                <span className="sub-label">模型返回提示词 (revised_prompt)</span>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => handleCopyText('模型返回提示词', result.revisedPrompt)}
                >
                  复制
                </button>
              </div>
              <p className="info-text muted-block">{result.revisedPrompt}</p>
            </div>
          )}

          <div className="info-section">
            <span className="sub-label">生成参数详情</span>
            <dl className="kv-grid">
              <dt>模型</dt>
              <dd>{task.model || 'Magpie 默认'}</dd>
              <dt>模式</dt>
              <dd>{task.mode === 'image-to-image' ? '图生图' : '文生图'}</dd>
              <dt>规格</dt>
              <dd>
                {result.actualSize ||
                  task.params?.customSize ||
                  `${task.params?.ratio || 'auto'} / ${task.params?.resolution || 'auto'}`}
              </dd>
              <dt>质量 / 背景</dt>
              <dd>{result.actualQuality || task.params?.quality || 'auto'} / {task.params?.background || 'auto'}</dd>
              <dt>格式 / 大小</dt>
              <dd>{result.mime || result.outputFormat} · {(result.bytes / 1024).toFixed(1)} KB</dd>
              <dt>耗时</dt>
              <dd>{(result.elapsedMs / 1000).toFixed(2)} 秒</dd>
            </dl>
          </div>
        </aside>
      </div>
    </div>
  )
}
