import { useMemo, useState } from 'react'
import type { ImageModelItem, RouteGroupItem } from '../types'

interface Props {
  value: string
  imageModels: ImageModelItem[]
  groups: RouteGroupItem[]
  isEditMode: boolean
  loading: boolean
  onChange: (modelId: string) => void
  onRefresh: () => void
}

export function ModelPicker({
  value,
  imageModels,
  groups,
  isEditMode,
  loading,
  onChange,
  onRefresh,
}: Props) {
  const [customMode, setCustomMode] = useState(false)

  const grouped = useMemo(() => {
    const map = new Map<string, ImageModelItem[]>()
    for (const m of imageModels) {
      const key = m.ownedBy || 'other'
      const list = map.get(key) || []
      list.push(m)
      map.set(key, list)
    }
    return Array.from(map.entries())
  }, [imageModels])

  const selectedMeta = useMemo(
    () => imageModels.find((m) => m.id === value) || null,
    [imageModels, value],
  )

  const isCustomValue =
    Boolean(value) &&
    !imageModels.some((m) => m.id === value) &&
    !groups.some((g) => g.id === value)

  return (
    <div className="field-block">
      <div className="field-head">
        <span className="field-label">生图模型（复用 Magpie）</span>
        <div className="field-actions">
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => setCustomMode((v) => !v)}
          >
            {customMode ? '列表选择' : '手填模型/分组'}
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={onRefresh}
            disabled={loading}
          >
            {loading ? '刷新中…' : '刷新模型'}
          </button>
        </div>
      </div>

      {customMode ? (
        <input
          type="text"
          className="text-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="留空走 Magpie 默认，或输入 provider/model / group/分组名"
        />
      ) : (
        <select
          className="select-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">自动（使用 Magpie 默认生图模型）</option>
          {isCustomValue && (
            <option value={value}>自定义：{value}</option>
          )}
          {grouped.map(([provider, items]) => (
            <optgroup key={provider} label={provider}>
              {items.map((m) => {
                const badges: string[] = []
                if (m.supportsEdit) badges.push('支持图生图')
                if (m.pickedOnly) badges.push('仅手选')
                const suffix = badges.length ? ` [${badges.join(' · ')}]` : ''
                return (
                  <option key={m.id} value={m.id}>
                    {m.displayName} ({m.id}){suffix}
                  </option>
                )
              })}
            </optgroup>
          ))}
          {groups.length > 0 && (
            <optgroup label="Magpie 路由分组">
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.displayName} ({g.id})
                </option>
              ))}
            </optgroup>
          )}
        </select>
      )}

      <div className="model-hints">
        {selectedMeta ? (
          <>
            <span className={`chip ${selectedMeta.supportsEdit ? 'chip-ok' : 'chip-muted'}`}>
              {selectedMeta.supportsEdit ? '支持文生图 + 图生图' : '仅标注文生图'}
            </span>
            {selectedMeta.pickedOnly && (
              <span className="chip chip-warn">按次/仅手选模型</span>
            )}
            {isEditMode && !selectedMeta.supportsEdit && (
              <span className="chip chip-warn">当前为图生图，此模型可能不支持参考图编辑</span>
            )}
          </>
        ) : value ? (
          <span className="chip chip-muted">
            {value.startsWith('group/') ? '路由分组（按 Magpie 分组故障转移）' : `自定义模型：${value}`}
          </span>
        ) : (
          <span className="chip chip-muted">跟随 Magpie 默认生图模型（纯生图分组可点右上「手填模型/分组」输入 group/分组名）</span>
        )}
      </div>
    </div>
  )
}
