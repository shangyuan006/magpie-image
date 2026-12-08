import { useEffect, useMemo, useState } from 'react'
import { api, withTokenQuery } from '../lib/api'
import { copyTextSafe } from '../lib/bridge'
import type {
  ChatModelItem,
  InspirationIdea,
  PromptHistoryItem,
  PromptSession,
  ReferenceUpload,
  Task,
} from '../types'

type AssistantTab = 'text' | 'image' | 'inspiration' | 'sessions'

const STYLES = [
  { value: 'auto', label: '自动判断' },
  { value: 'cinematic', label: '电影感' },
  { value: 'photo', label: '写实摄影' },
  { value: 'poster', label: '商业海报' },
  { value: 'anime', label: '二次元插画' },
  { value: 'product', label: '产品棚拍' },
  { value: 'illustration', label: '概念艺术' },
  { value: '3d', label: '3D 渲染' },
]
const RATIOS = ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16']
const CATEGORIES = ['随机', '人像', '场景', '产品', '海报', '插画', '壁纸', '建筑', '美食']
const MOODS = ['随机', '治愈', '高级', '梦幻', '赛博', '温暖', '冷峻', '浪漫', '荒诞']
const INSP_STYLES = ['随机', '写实摄影', '电影感', '日系胶片', '二次元', '3D 渲染', '极简设计', '国风']
const QUICK_REFINES = [
  '更写实细腻',
  '更电影感',
  '增强光影层次',
  '画面更简洁高级',
  '改为竖屏构图',
  '改为商业海报风格',
  '增加环境细节',
  '翻译为英文提示词',
]

export interface ReverseTarget {
  sourceType: 'upload' | 'result'
  uploadId?: string
  taskId?: string
  imageIndex?: number
}

interface Props {
  open: boolean
  initialTab?: AssistantTab
  initialReverse?: ReverseTarget | null
  chatModels: ChatModelItem[]
  promptModel: string
  visionModel: string
  uploads: ReferenceUpload[]
  tasks: Task[]
  onPromptModelChange: (m: string) => void
  onVisionModelChange: (m: string) => void
  onApplyPrompt: (prompt: string, recommendedRatio?: string) => void
  onClose: () => void
  onToast: (msg: string, isError?: boolean) => void
}

function parseResultKey(key: string): { taskId: string; index: number } {
  const sep = key.lastIndexOf(':')
  if (sep <= 0) return { taskId: '', index: 0 }
  return { taskId: key.slice(0, sep), index: Number(key.slice(sep + 1) || 0) }
}

export function PromptAssistantDrawer(props: Props) {
  const { open, onClose } = props
  const [tab, setTab] = useState<AssistantTab>(props.initialTab || 'text')
  const [idea, setIdea] = useState('')
  const [style, setStyle] = useState('auto')
  const [ratio, setRatio] = useState('auto')
  const [language, setLanguage] = useState('zh')

  const [sourceType, setSourceType] = useState<'upload' | 'result'>('upload')
  const [uploadId, setUploadId] = useState('')
  const [resultKey, setResultKey] = useState('')
  const [focus, setFocus] = useState('')
  const [showAllVision, setShowAllVision] = useState(false)

  const [category, setCategory] = useState('随机')
  const [mood, setMood] = useState('随机')
  const [inspStyle, setInspStyle] = useState('随机')
  const [seed, setSeed] = useState('')
  const [ideas, setIdeas] = useState<InspirationIdea[]>([])

  const [sessions, setSessions] = useState<PromptSession[]>([])
  const [history, setHistory] = useState<PromptHistoryItem[]>([])
  const [activeSession, setActiveSession] = useState<PromptSession | null>(null)
  const [activeVersionId, setActiveVersionId] = useState('')
  const [refineText, setRefineText] = useState('')
  const [loading, setLoading] = useState(false)

  const resultOptions = useMemo(
    () =>
      props.tasks.flatMap((t) =>
        t.results
          .filter((r) => r.ok && r.imageUrl)
          .map((r) => ({
            key: `${t.id}:${r.index}`,
            taskId: t.id,
            index: r.index,
            label: `${t.prompt.slice(0, 28) || t.id} · #${r.index + 1}`,
            url: r.imageUrl,
          })),
      ),
    [props.tasks],
  )

  const displayedResultOptions = useMemo(() => {
    const top = resultOptions.slice(0, 24)
    if (!resultKey || top.some((r) => r.key === resultKey)) return top
    const picked = resultOptions.find((r) => r.key === resultKey)
    return picked ? [picked, ...top] : top
  }, [resultOptions, resultKey])

  const visionCandidates = useMemo(() => {
    const filtered = props.chatModels.filter((m) => m.supportsVision)
    if (showAllVision || filtered.length === 0) return props.chatModels
    return filtered
  }, [props.chatModels, showAllVision])

  const missingPromptSelection =
    Boolean(props.promptModel) && !props.chatModels.some((m) => m.id === props.promptModel)

  const missingVisionSelection =
    Boolean(props.visionModel) && !visionCandidates.some((m) => m.id === props.visionModel)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  useEffect(() => {
    if (!props.open) return
    if (props.initialTab) setTab(props.initialTab)
    if (props.initialReverse) {
      setTab('image')
      setSourceType(props.initialReverse.sourceType)
      setActiveSession(null)
      setActiveVersionId('')
      setRefineText('')
      if (props.initialReverse.sourceType === 'result' && props.initialReverse.taskId) {
        setResultKey(`${props.initialReverse.taskId}:${props.initialReverse.imageIndex ?? 0}`)
      } else if (props.initialReverse.uploadId) {
        setUploadId(props.initialReverse.uploadId)
      }
    }
    void refreshLists()
  }, [props.open, props.initialTab, props.initialReverse])

  // Keep selected uploadId/resultKey valid even if items are deleted.
  useEffect(() => {
    if (uploadId && props.uploads.some((u) => u.id === uploadId)) return
    setUploadId(props.uploads[0]?.id || '')
  }, [props.uploads, uploadId])

  useEffect(() => {
    if (resultKey && resultOptions.some((r) => r.key === resultKey)) return
    setResultKey(resultOptions[0]?.key || '')
  }, [resultOptions, resultKey])

  async function refreshLists() {
    try {
      const [sRes, hRes] = await Promise.all([api.listPromptSessions(), api.listPromptHistory()])
      setSessions(sRes.sessions)
      setHistory(hRes.history)
    } catch {
      // non-fatal
    }
  }

  function openSession(session: PromptSession) {
    setActiveSession(session)
    const last = session.versions[session.versions.length - 1]
    setActiveVersionId(last?.id || '')
    setSessions((prev) => [session, ...prev.filter((s) => s.id !== session.id)])
  }

  const activeVersion = useMemo(() => {
    if (!activeSession) return null
    return (
      activeSession.versions.find((v) => v.id === activeVersionId) ||
      activeSession.versions[activeSession.versions.length - 1] ||
      null
    )
  }, [activeSession, activeVersionId])

  async function handleTextExpand() {
    if (loading) return
    if (!idea.trim()) return props.onToast('请先输入你的画面想法', true)
    setLoading(true)
    try {
      const res = await api.textToPrompt({
        idea,
        style,
        ratio,
        language,
        model: props.promptModel,
      })
      openSession(res.session)
      props.onToast('扩写完成，可继续多轮精修或一键应用')
      void refreshLists()
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setLoading(false)
    }
  }

  async function handleImageReverse() {
    if (loading) return
    setLoading(true)
    try {
      let payload: Parameters<typeof api.imageToPrompt>[0]
      if (sourceType === 'result') {
        const { taskId, index } = parseResultKey(resultKey)
        if (!taskId) throw new Error('请选择一张历史生成图')
        payload = {
          sourceType: 'result',
          taskId,
          imageIndex: index,
          focus,
          language,
          model: props.visionModel || props.promptModel,
        }
      } else {
        if (!uploadId) throw new Error('请先在左侧上传一张参考图')
        payload = {
          sourceType: 'upload',
          uploadId,
          focus,
          language,
          model: props.visionModel || props.promptModel,
        }
      }
      const res = await api.imageToPrompt(payload)
      openSession(res.session)
      props.onToast('图片反推完成')
      void refreshLists()
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setLoading(false)
    }
  }

  async function handleInspiration() {
    if (loading) return
    setLoading(true)
    try {
      const res = await api.inspirationIdeas({
        category,
        mood,
        style: inspStyle,
        seed,
        ratio,
        model: props.promptModel,
      })
      setIdeas(res.ideas)
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setLoading(false)
    }
  }

  async function handleExpandIdea(item: InspirationIdea) {
    if (loading) return
    setLoading(true)
    try {
      const res = await api.expandIdea({
        title: item.title,
        summary: item.summary,
        style,
        ratio: item.recommendedRatio || ratio,
        language,
        model: props.promptModel,
      })
      openSession(res.session)
      props.onToast(`已展开灵感「${item.title}」`)
      void refreshLists()
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setLoading(false)
    }
  }

  async function handleRefine(instructionText?: string) {
    if (loading || !activeSession) return
    const text = (instructionText ?? refineText).trim()
    if (!text) return
    setLoading(true)
    try {
      const res = await api.refinePromptSession(activeSession.id, {
        instruction: text,
        baseVersionId: activeVersion?.id,
        model: props.promptModel,
      })
      openSession(res.session)
      setActiveVersionId(res.versionId)
      setRefineText('')
      void refreshLists()
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), true)
    } finally {
      setLoading(false)
    }
  }

  if (!props.open) return null

  return (
    <div className="drawer-backdrop" onClick={props.onClose}>
      <div className="drawer-panel" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-header">
          <div>
            <h3>提示词助手（复用 Magpie 对话/识图模型）</h3>
            <p className="muted-sm">支持文字扩写、上传图/历史图反推、灵感抽卡与多轮精修</p>
          </div>
          <button type="button" className="btn-secondary btn-xs" onClick={props.onClose}>
            关闭 (Esc)
          </button>
        </header>

        <div className="drawer-models">
          <div className="flex-1">
            <span className="sub-label">对话/扩写模型</span>
            <select
              className="select-input"
              value={props.promptModel}
              onChange={(e) => props.onPromptModelChange(e.target.value)}
            >
              <option value="">自动选取首个对话模型</option>
              {missingPromptSelection && (
                <option value={props.promptModel}>{props.promptModel} (已选)</option>
              )}
              {props.chatModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName} ({m.id})
                </option>
              ))}
            </select>
          </div>
          <div className="flex-1">
            <div className="field-head">
              <span className="sub-label">图片反推模型</span>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => setShowAllVision((v) => !v)}
              >
                {showAllVision ? '仅看多模态' : '显示全部'}
              </button>
            </div>
            <select
              className="select-input"
              value={props.visionModel}
              onChange={(e) => props.onVisionModelChange(e.target.value)}
            >
              <option value="">自动选取识图/对话模型</option>
              {missingVisionSelection && (
                <option value={props.visionModel}>{props.visionModel} (已选)</option>
              )}
              {visionCandidates.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName} ({m.id}){m.supportsVision ? ' [识图]' : ''}
                </option>
              ))}
            </select>
          </div>
          <div>
            <span className="sub-label">输出语言</span>
            <select
              className="select-input"
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
            >
              <option value="zh">中文</option>
              <option value="en">英文</option>
              <option value="bilingual">中英对照</option>
            </select>
          </div>
        </div>

        <div className="drawer-tabs">
          {([
            ['text', '文字扩写'],
            ['image', '图片反推'],
            ['inspiration', '灵感抽卡'],
            ['sessions', `会话与历史 (${sessions.length})`],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={tab === key ? 'active' : ''}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="drawer-body">
          {tab === 'text' && (
            <div className="assistant-section">
              <textarea
                className="prompt-textarea"
                rows={4}
                value={idea}
                onChange={(e) => setIdea(e.target.value)}
                placeholder="输入简短想法，例如：雨夜东京便利店门口撑透明伞的黑猫，胶片摄影质感…"
              />
              <div className="two-col">
                <div>
                  <span className="sub-label">视觉风格</span>
                  <select className="select-input" value={style} onChange={(e) => setStyle(e.target.value)}>
                    {STYLES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                  </select>
                </div>
                <div>
                  <span className="sub-label">目标比例</span>
                  <select className="select-input" value={ratio} onChange={(e) => setRatio(e.target.value)}>
                    {RATIOS.map((r) => <option key={r} value={r}>{r === 'auto' ? '自动' : r}</option>)}
                  </select>
                </div>
              </div>
              <button
                type="button"
                className="btn-primary"
                disabled={loading}
                onClick={handleTextExpand}
              >
                {loading ? '正在扩写提示词…' : '生成高质量提示词'}
              </button>
            </div>
          )}

          {tab === 'image' && (
            <div className="assistant-section">
              <div className="seg-control">
                <button
                  type="button"
                  className={sourceType === 'upload' ? 'active' : ''}
                  onClick={() => setSourceType('upload')}
                >
                  已上传参考图 ({props.uploads.length})
                </button>
                <button
                  type="button"
                  className={sourceType === 'result' ? 'active' : ''}
                  onClick={() => setSourceType('result')}
                >
                  历史生成图 ({resultOptions.length})
                </button>
              </div>

              {sourceType === 'upload' ? (
                props.uploads.length === 0 ? (
                  <p className="muted-sm">暂无参考图，请先在左侧面板上传或粘贴图片。</p>
                ) : (
                  <div className="picker-strip">
                    {props.uploads.map((u) => (
                      <button
                        key={u.id}
                        type="button"
                        className={`picker-thumb ${uploadId === u.id ? 'selected' : ''}`}
                        onClick={() => setUploadId(u.id)}
                      >
                        <img src={withTokenQuery(u.imageUrl)} alt={u.originalName} crossOrigin="anonymous" />
                      </button>
                    ))}
                  </div>
                )
              ) : displayedResultOptions.length === 0 ? (
                <p className="muted-sm">暂无历史生成图片。</p>
              ) : (
                <div className="picker-strip">
                  {displayedResultOptions.map((r) => (
                    <button
                      key={r.key}
                      type="button"
                      className={`picker-thumb ${resultKey === r.key ? 'selected' : ''}`}
                      onClick={() => setResultKey(r.key)}
                      title={r.label}
                    >
                      <img src={withTokenQuery(r.url)} alt={r.label} crossOrigin="anonymous" />
                    </button>
                  ))}
                </div>
              )}

              <input
                type="text"
                className="text-input"
                value={focus}
                onChange={(e) => setFocus(e.target.value)}
                placeholder="可选：侧重还原某方面，例如「着重描写光影和镜头材质」"
              />
              <button
                type="button"
                className="btn-primary"
                disabled={loading}
                onClick={handleImageReverse}
              >
                {loading ? '正在分析图片…' : '反推生图提示词'}
              </button>
            </div>
          )}

          {tab === 'inspiration' && (
            <div className="assistant-section">
              <div className="three-col">
                <div>
                  <span className="sub-label">题材</span>
                  <select className="select-input" value={category} onChange={(e) => setCategory(e.target.value)}>
                    {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div>
                  <span className="sub-label">氛围</span>
                  <select className="select-input" value={mood} onChange={(e) => setMood(e.target.value)}>
                    {MOODS.map((m) => <option key={m} value={m}>{m}</option>)}
                  </select>
                </div>
                <div>
                  <span className="sub-label">风格</span>
                  <select className="select-input" value={inspStyle} onChange={(e) => setInspStyle(e.target.value)}>
                    {INSP_STYLES.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
              </div>
              <input
                type="text"
                className="text-input"
                value={seed}
                onChange={(e) => setSeed(e.target.value)}
                placeholder="可选关键词种子，如「玻璃温室」「复古机械表」"
              />
              <button
                type="button"
                className="btn-primary"
                disabled={loading}
                onClick={handleInspiration}
              >
                {loading ? '生成创意中…' : '抽取 4 个视觉灵感'}
              </button>

              {ideas.length > 0 && (
                <div className="idea-grid">
                  {ideas.map((item) => (
                    <div key={item.id} className="idea-card">
                      <div className="field-head">
                        <strong>{item.title}</strong>
                        <span className="chip chip-muted">{item.recommendedRatio}</span>
                      </div>
                      <p className="muted-sm">{item.summary}</p>
                      <div className="idea-footer">
                        <div className="tag-row">
                          {item.tags.map((t) => <span key={t} className="chip chip-muted">{t}</span>)}
                        </div>
                        <button
                          type="button"
                          className="btn-secondary btn-xs"
                          disabled={loading}
                          onClick={() => handleExpandIdea(item)}
                        >
                          展开为提示词
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'sessions' && (
            <div className="assistant-section">
              <div className="two-col">
                <div>
                  <span className="sub-label">多轮精修会话</span>
                  <div className="history-list">
                    {sessions.length === 0 && <p className="muted-sm">暂无会话</p>}
                    {sessions.map((s) => (
                      <div key={s.id} className={`history-row ${activeSession?.id === s.id ? 'active' : ''}`}>
                        <button
                          type="button"
                          className="history-select"
                          onClick={() => openSession(s)}
                        >
                          <strong>{s.title}</strong>
                          <span className="muted-sm">{s.versions.length} 个版本 · {s.model}</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-xs danger-text"
                          onClick={async () => {
                            try {
                              await api.deletePromptSession(s.id)
                              if (activeSession?.id === s.id) setActiveSession(null)
                              void refreshLists()
                            } catch (err) {
                              props.onToast(err instanceof Error ? err.message : String(err), true)
                            }
                          }}
                        >
                          删
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
                <div>
                  <span className="sub-label">快捷历史记录</span>
                  <div className="history-list">
                    {history.length === 0 && <p className="muted-sm">暂无历史</p>}
                    {history.map((h) => (
                      <div key={h.id} className="history-row">
                        <button
                          type="button"
                          className="history-select"
                          onClick={() => {
                            props.onApplyPrompt(h.outputPrompt)
                          }}
                        >
                          <strong>{h.inputText.slice(0, 32)}</strong>
                          <span className="muted-sm">{h.outputPrompt.slice(0, 64)}…</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-xs danger-text"
                          onClick={async () => {
                            try {
                              await api.deletePromptHistory(h.id)
                              void refreshLists()
                            } catch (err) {
                              props.onToast(err instanceof Error ? err.message : String(err), true)
                            }
                          }}
                        >
                          删
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeSession && activeVersion && (
            <div className="refine-box">
              <div className="field-head">
                <div className="version-pills">
                  {activeSession.versions.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      className={`pill ${activeVersion.id === v.id ? 'active' : ''}`}
                      onClick={() => setActiveVersionId(v.id)}
                      title={v.note}
                    >
                      {v.label}
                    </button>
                  ))}
                  <span className="muted-sm">{activeVersion.note}</span>
                </div>
                <div className="inline-row">
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    onClick={async () => {
                      try {
                        await copyTextSafe(activeVersion.prompt)
                        props.onToast('已复制当前版本提示词')
                      } catch (err) {
                        props.onToast(err instanceof Error ? err.message : String(err), true)
                      }
                    }}
                  >
                    复制
                  </button>
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    onClick={() => {
                      const recRatio = typeof activeSession.meta?.ratio === 'string' ? activeSession.meta.ratio : undefined
                      props.onApplyPrompt(activeVersion.prompt, recRatio)
                      props.onClose()
                    }}
                  >
                    应用到生图框
                  </button>
                </div>
              </div>

              <div className="prompt-result-preview">{activeVersion.prompt}</div>

              <div className="quick-refine-row">
                {QUICK_REFINES.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className="pill"
                    disabled={loading}
                    onClick={() => handleRefine(tag)}
                  >
                    + {tag}
                  </button>
                ))}
              </div>

              <div className="inline-row">
                <input
                  type="text"
                  className="text-input"
                  value={refineText}
                  onChange={(e) => setRefineText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !loading && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      void handleRefine()
                    }
                  }}
                  placeholder="继续对话精修，例如：把人物换成侧脸、背景加一点飘雪…"
                />
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={loading || !refineText.trim()}
                  onClick={() => handleRefine()}
                >
                  {loading ? '精修中…' : '继续修改'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
