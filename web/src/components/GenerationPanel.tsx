import { useEffect, useRef, useState } from 'react'
import { withTokenQuery } from '../lib/api'
import type {
  GenerationMode,
  ImageModelItem,
  Preset,
  ReferenceUpload,
  RouteGroupItem,
} from '../types'
import { ModelPicker } from './ModelPicker'

const RATIOS = ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16']
const RESOLUTIONS = [
  { value: 'auto', label: '自动' },
  { value: '1K', label: '1K' },
  { value: '2K', label: '2K' },
  { value: '4K', label: '4K' },
]
const QUALITIES = [
  { value: 'auto', label: '自动' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
]
const BACKGROUNDS = [
  { value: 'auto', label: '自动' },
  { value: 'opaque', label: '不透明' },
  { value: 'transparent', label: '透明' },
]
const FORMATS = [
  { value: 'auto', label: '自动' },
  { value: 'png', label: 'PNG' },
  { value: 'webp', label: 'WebP' },
  { value: 'jpeg', label: 'JPEG' },
]

interface Props {
  mode: GenerationMode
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
  uploads: ReferenceUpload[]
  selectedUploadIds: string[]
  imageModels: ImageModelItem[]
  groups: RouteGroupItem[]
  presets: Preset[]
  loadingModels: boolean
  uploading: boolean
  submitting: boolean
  onModeChange: (m: GenerationMode) => void
  onModelChange: (v: string) => void
  onPromptChange: (v: string) => void
  onRatioChange: (v: string) => void
  onResolutionChange: (v: string) => void
  onCustomSizeChange: (v: string) => void
  onQualityChange: (v: string) => void
  onBackgroundChange: (v: string) => void
  onOutputFormatChange: (v: string) => void
  onCountChange: (v: number) => void
  onConcurrencyChange: (v: number) => void
  onExtraJsonChange: (v: string) => void
  onUploadFiles: (files: File[]) => void
  onToggleUploadSelect: (id: string) => void
  onMoveUploadSelect: (id: string, delta: -1 | 1) => void
  onDeleteUpload: (id: string) => void
  onClearSelectedUploads: () => void
  onRefreshModels: () => void
  onSaveDefaults: () => void
  onApplyPreset: (preset: Preset) => void
  onSavePreset: (name: string) => void
  onDeletePreset: (id: string) => void
  onOpenAssistant: () => void
  onSubmit: () => void
}

export function GenerationPanel(props: Props) {
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [showPresets, setShowPresets] = useState(false)
  const [presetName, setPresetName] = useState('')
  const [dragActive, setDragActive] = useState(false)
  const [countDraft, setCountDraft] = useState(String(props.count))
  const [concDraft, setConcDraft] = useState(String(props.concurrency))

  useEffect(() => {
    setCountDraft(String(props.count))
  }, [props.count])

  useEffect(() => {
    setConcDraft(String(props.concurrency))
  }, [props.concurrency])

  const trimmedCustomSize = props.customSize.trim()
  const hasCustomSize = Boolean(trimmedCustomSize)
  const customSizeInvalid = hasCustomSize && !/^\d{2,5}x\d{2,5}$/i.test(trimmedCustomSize)
  const isTransparent = props.background === 'transparent'
  const isEditMode = props.mode === 'image-to-image'

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setDragActive(false)
    const files = Array.from(e.dataTransfer.files || []).filter(
      (f) => f.type.startsWith('image/') || (!f.type && /\.(png|jpe?g|webp|gif|avif)$/i.test(f.name)),
    )
    if (files.length > 0) props.onUploadFiles(files)
  }

  return (
    <aside className="studio-sidebar">
      <div className="sidebar-scroll">
        <div className="field-block">
          <div className="field-head">
            <span className="field-label">画面提示词</span>
            <button
              type="button"
              className="btn-accent-soft btn-xs"
              onClick={props.onOpenAssistant}
            >
              提示词助手
            </button>
          </div>
          <textarea
            className="prompt-textarea"
            rows={5}
            value={props.prompt}
            onChange={(e) => props.onPromptChange(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing && !props.submitting) {
                e.preventDefault()
                props.onSubmit()
              }
            }}
            placeholder="描述你想生成的画面，支持 Ctrl+Enter 快速提交，也可直接 Ctrl+V 粘贴参考图…"
          />
        </div>

        <div className="field-block">
          <div className="field-head">
            <div className="seg-control">
              <button
                type="button"
                className={props.mode === 'text-to-image' ? 'active' : ''}
                onClick={() => props.onModeChange('text-to-image')}
              >
                文生图
              </button>
              <button
                type="button"
                className={props.mode === 'image-to-image' ? 'active' : ''}
                onClick={() => props.onModeChange('image-to-image')}
              >
                图生图 {props.selectedUploadIds.length > 0 ? `(${props.selectedUploadIds.length})` : ''}
              </button>
            </div>
            {props.selectedUploadIds.length > 0 && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={props.onClearSelectedUploads}
              >
                取消选中
              </button>
            )}
          </div>

          <div
            className={`dropzone ${dragActive ? 'drag-active' : ''} ${isEditMode ? 'edit-highlight' : ''}`}
            onDragOver={(e) => {
              e.preventDefault()
              setDragActive(true)
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragActive(false)
              }
            }}
            onDrop={handleDrop}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
              style={{ display: 'none' }}
              onChange={(e) => {
                const files = Array.from(e.target.files || [])
                e.target.value = ''
                if (files.length > 0) props.onUploadFiles(files)
              }}
            />
            <div className="dropzone-bar">
              <span className="muted-sm">
                {props.uploading
                  ? '正在上传参考图…'
                  : '拖拽 / Ctrl+V 粘贴 / 选择参考图（自动切图生图，最多 8 张）'}
              </span>
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={() => fileInputRef.current?.click()}
                disabled={props.uploading}
              >
                上传图片
              </button>
            </div>

            {props.uploads.length > 0 && (
              <div className="ref-thumb-grid">
                {props.uploads.map((up) => {
                  const selectedIdx = props.selectedUploadIds.indexOf(up.id)
                  const selected = selectedIdx >= 0
                  return (
                    <div
                      key={up.id}
                      className={`ref-thumb ${selected ? 'selected' : ''}`}
                      onClick={() => props.onToggleUploadSelect(up.id)}
                      title={`${up.originalName}（点击勾选/取消作为本次参考图）`}
                    >
                      <img
                        src={withTokenQuery(up.imageUrl)}
                        alt={up.originalName}
                        loading="lazy"
                        decoding="async"
                        crossOrigin="anonymous"
                      />
                      {selected && <span className="ref-order">{selectedIdx + 1}</span>}
                      {selected && props.selectedUploadIds.length > 1 && (
                        <div className="ref-order-controls" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="ref-move"
                            title="前移参考图顺序"
                            disabled={selectedIdx === 0}
                            onClick={() => props.onMoveUploadSelect(up.id, -1)}
                          >
                            ‹
                          </button>
                          <button
                            type="button"
                            className="ref-move"
                            title="后移参考图顺序"
                            disabled={selectedIdx === props.selectedUploadIds.length - 1}
                            onClick={() => props.onMoveUploadSelect(up.id, 1)}
                          >
                            ›
                          </button>
                        </div>
                      )}
                      <button
                        type="button"
                        className="ref-remove"
                        title="删除此参考图"
                        onClick={(e) => {
                          e.stopPropagation()
                          props.onDeleteUpload(up.id)
                        }}
                      >
                        ×
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        <ModelPicker
          value={props.model}
          imageModels={props.imageModels}
          groups={props.groups}
          isEditMode={isEditMode}
          loading={props.loadingModels}
          onChange={props.onModelChange}
          onRefresh={props.onRefreshModels}
        />

        <div className="field-block">
          <div className="field-head">
            <span className="field-label">画幅比例与清晰度</span>
            {hasCustomSize && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => props.onCustomSizeChange('')}
              >
                清除自定义像素
              </button>
            )}
          </div>

          <div className={`pill-grid ${hasCustomSize ? 'dimmed' : ''}`}>
            {RATIOS.map((r) => (
              <button
                key={r}
                type="button"
                className={`pill ${!hasCustomSize && props.ratio === r ? 'active' : ''}`}
                onClick={() => {
                  props.onCustomSizeChange('')
                  props.onRatioChange(r)
                }}
              >
                {r === 'auto' ? '自动' : r}
              </button>
            ))}
          </div>

          <div className="two-col">
            <div>
              <span className="sub-label">清晰度档位</span>
              <div className={`pill-row ${hasCustomSize ? 'dimmed' : ''}`}>
                {RESOLUTIONS.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    disabled={hasCustomSize}
                    className={`pill ${!hasCustomSize && props.resolution === item.value ? 'active' : ''}`}
                    onClick={() => props.onResolutionChange(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <span className="sub-label">自定义像素 (WxH)</span>
              <input
                type="text"
                className={`text-input ${customSizeInvalid ? 'input-warn' : ''}`}
                value={props.customSize}
                onChange={(e) => props.onCustomSizeChange(e.target.value.replace(/[*×X]/g, 'x'))}
                onBlur={() => props.onCustomSizeChange(props.customSize.trim().replace(/[*×X]/g, 'x').replace(/\s+/g, ''))}
                placeholder="如 1536x1024"
              />
              {customSizeInvalid && (
                <span className="field-warn-text">格式应为 宽x高（如 1536x1024）</span>
              )}
            </div>
          </div>
        </div>

        <div className="field-block">
          <div className="three-col">
            <div>
              <span className="sub-label">画面质量</span>
              <select
                className="select-input"
                value={props.quality}
                onChange={(e) => props.onQualityChange(e.target.value)}
              >
                {QUALITIES.map((q) => (
                  <option key={q.value} value={q.value}>{q.label}</option>
                ))}
              </select>
            </div>
            <div>
              <span className="sub-label">背景模式</span>
              <select
                className="select-input"
                value={props.background}
                onChange={(e) => {
                  const nextBg = e.target.value
                  props.onBackgroundChange(nextBg)
                  if (nextBg === 'transparent' && props.outputFormat === 'jpeg') {
                    props.onOutputFormatChange('png')
                  }
                }}
              >
                {BACKGROUNDS.map((b) => (
                  <option key={b.value} value={b.value}>{b.label}</option>
                ))}
              </select>
            </div>
            <div>
              <span className="sub-label">输出格式</span>
              <select
                className="select-input"
                value={props.outputFormat}
                onChange={(e) => props.onOutputFormatChange(e.target.value)}
              >
                {FORMATS.map((f) => (
                  <option
                    key={f.value}
                    value={f.value}
                    disabled={isTransparent && f.value === 'jpeg'}
                  >
                    {f.label}{isTransparent && f.value === 'jpeg' ? ' (不支持透明)' : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="field-block">
          <div className="two-col">
            <div>
              <span className="sub-label">生成张数 (1-12)</span>
              <input
                type="number"
                className="text-input"
                min={1}
                max={12}
                value={countDraft}
                onChange={(e) => {
                  const raw = e.target.value
                  setCountDraft(raw)
                  const n = Number(raw)
                  if (raw !== '' && Number.isFinite(n)) {
                    props.onCountChange(Math.max(1, Math.min(12, Math.floor(n))))
                  }
                }}
                onBlur={() => {
                  const n = Math.max(1, Math.min(12, Math.floor(Number(countDraft) || 1)))
                  props.onCountChange(n)
                  setCountDraft(String(n))
                }}
              />
            </div>
            <div>
              <span className="sub-label">并发数 (1-4)</span>
              <input
                type="number"
                className="text-input"
                min={1}
                max={4}
                value={concDraft}
                onChange={(e) => {
                  const raw = e.target.value
                  setConcDraft(raw)
                  const n = Number(raw)
                  if (raw !== '' && Number.isFinite(n)) {
                    props.onConcurrencyChange(Math.max(1, Math.min(4, Math.floor(n))))
                  }
                }}
                onBlur={() => {
                  const n = Math.max(1, Math.min(4, Math.floor(Number(concDraft) || 1)))
                  props.onConcurrencyChange(n)
                  setConcDraft(String(n))
                }}
              />
            </div>
          </div>
        </div>

        <div className="field-block compact-toggles">
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => setShowPresets((v) => !v)}
          >
            {showPresets ? '▾' : '▸'} 参数预设 ({props.presets.length})
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced ? '▾' : '▸'} 高级透传参数 (Extra JSON)
          </button>
        </div>

        {showPresets && (
          <div className="sub-card">
            <div className="inline-row">
              <input
                type="text"
                className="text-input"
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                placeholder="给当前参数组合起个预设名…"
              />
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={() => {
                  const name = presetName.trim()
                  if (!name) return
                  props.onSavePreset(name)
                  setPresetName('')
                }}
              >
                存为预设
              </button>
            </div>
            {props.presets.length === 0 ? (
              <p className="muted-sm">暂无已保存预设</p>
            ) : (
              <div className="preset-list">
                {props.presets.map((p) => (
                  <div key={p.id} className="preset-item">
                    <button
                      type="button"
                      className="preset-apply"
                      onClick={() => props.onApplyPreset(p)}
                    >
                      {p.name}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-xs danger-text"
                      onClick={() => props.onDeletePreset(p.id)}
                    >
                      删
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {showAdvanced && (
          <div className="sub-card">
            <span className="sub-label">额外透传 JSON（直传 Magpie extra 字段，如 seed、guidance_scale）</span>
            <textarea
              className="code-textarea"
              rows={3}
              value={props.extraJson}
              onChange={(e) => props.onExtraJsonChange(e.target.value)}
              placeholder='例如：{"seed": 42, "guidance_scale": 7.5}'
            />
          </div>
        )}
      </div>

      <div className="sidebar-footer">
        <button
          type="button"
          className="btn-secondary"
          onClick={props.onSaveDefaults}
          title="将当前模型和规格保存为下次打开的默认参数"
        >
          存为默认
        </button>
        <button
          type="button"
          className="btn-primary flex-1"
          disabled={props.submitting}
          onClick={props.onSubmit}
        >
          {props.submitting
            ? '提交中…'
            : isEditMode
              ? `开始图生图 (${props.count} 张)`
              : `开始生图 (${props.count} 张)`}
        </button>
      </div>
    </aside>
  )
}
