export type GenerationMode = 'text-to-image' | 'image-to-image'

export interface ImageModelItem {
  id: string
  displayName: string
  ownedBy: string
  supportsEdit: boolean
  pickedOnly: boolean
  via: string
}

export interface ChatModelItem {
  id: string
  displayName: string
  ownedBy: string
  supportsVision: boolean
  isGroup: boolean
}

export interface RouteGroupItem {
  id: string
  displayName: string
  ownedBy: string
}

export interface ModelsResponse {
  ok: boolean
  gatewayUrl: string
  fetchedAt: string
  imageModels: ImageModelItem[]
  chatModels: ChatModelItem[]
  groups: RouteGroupItem[]
}

export interface Preferences {
  imageModel: string
  promptModel: string
  visionModel: string
  ratio: string
  resolution: string
  customSize: string
  quality: string
  background: string
  outputFormat: string
  count: number
  concurrency: number
  extraJson: string
}

export interface PresetConfig {
  model?: string
  ratio?: string
  resolution?: string
  customSize?: string
  quality?: string
  background?: string
  outputFormat?: string
  count?: number
  concurrency?: number
  extraJson?: string
}

export interface Preset {
  id: string
  name: string
  config: PresetConfig
  createdAt: string
  updatedAt: string
}

export interface ReferenceUpload {
  id: string
  originalName: string
  fileName: string
  mime: string
  size: number
  imageUrl: string
  createdAt: string
}

export interface TaskReference {
  index: number
  uploadId: string
  originalName: string
  relPath: string
  mime: string
  size: number
}

export interface TaskResult {
  taskId: string
  index: number
  ok: boolean
  status: string
  relPath: string
  fileName: string
  mime: string
  bytes: number
  imageUrl: string
  revisedPrompt: string
  actualSize: string
  actualQuality: string
  outputFormat: string
  error: string
  elapsedMs: number
  createdAt: string
}

export interface Task {
  id: string
  mode: GenerationMode
  model: string
  prompt: string
  params: {
    ratio?: string
    resolution?: string
    customSize?: string
    quality?: string
    background?: string
    outputFormat?: string
    extra?: Record<string, unknown>
  }
  references: TaskReference[]
  count: number
  concurrency: number
  status: 'queued' | 'running' | 'succeeded' | 'partial_failed' | 'failed' | 'cancelled' | 'interrupted'
  stage: string
  progress: number
  favorite: boolean
  error: string
  createdAt: string
  updatedAt: string
  startedAt: string
  finishedAt: string
  results: TaskResult[]
}

export interface Stats {
  totalTasks: number
  runningTasks: number
  succeededTasks: number
  failedTasks: number
  totalImages: number
  models?: string[]
}

export interface StorageUsage {
  totalBytes: number
  outputsBytes: number
  uploadsBytes: number
  refsBytes: number
  exportsBytes: number
  dbBytes: number
}

export interface PromptVersion {
  id: string
  label: string
  prompt: string
  note: string
  createdAt: string
}

export interface PromptMessage {
  role: 'user' | 'assistant'
  content: string
  versionId?: string
  createdAt: string
}

export interface PromptSession {
  id: string
  kind: 'text' | 'image' | 'inspiration'
  title: string
  model: string
  meta: Record<string, unknown>
  versions: PromptVersion[]
  messages: PromptMessage[]
  createdAt: string
  updatedAt: string
}

export interface PromptHistoryItem {
  id: string
  kind: string
  inputText: string
  outputPrompt: string
  model: string
  meta: Record<string, unknown>
  createdAt: string
}

export interface InspirationIdea {
  id: string
  title: string
  summary: string
  tags: string[]
  recommendedRatio: string
}
