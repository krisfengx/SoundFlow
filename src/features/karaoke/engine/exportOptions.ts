// 工作台的纯函数：字段映射、导出命名、设置项归一化与旧数据分类。
// 步骤组件与单元测试共用这里，保证界面显示值和提交给 worker 的值一致；不触碰 DOM / Vue / Tauri。

export type ExportEncoder = 'cpu' | 'auto' | 'nvenc' | 'qsv' | 'amf' | 'videotoolbox'
export type ExportCodec = 'h264' | 'hevc'
/** native = 本地 C++ Skia 侧车（CPU Raster，支持中文 codepoint）；ass = libass。 */
export type ExportBackend = 'gpu' | 'cpu' | 'ass' | 'native'
export type ExportWorkers = number | 'auto'

export interface ExportRange {
  /** 起始毫秒，与 subtitle_export_v2 / resolve_export_range 保持一致 */
  startMs: number
  /** 结束毫秒 */
  endMs: number
}

export interface ExportPanelOptions {
  lrcText?: string
  enhancedLrc?: string
  lyricsJson?: string
  background?: string
  template?: string
  outDir?: string
  encoder?: unknown
  codec?: unknown
  crf?: unknown
  preset?: unknown
  fps?: unknown
  workers?: unknown
  backend?: unknown
  range?: ExportRange | null
  keepIntermediates?: boolean
}

export const EXPORT_ENCODERS: readonly ExportEncoder[] = ['cpu', 'auto', 'nvenc', 'qsv', 'amf', 'videotoolbox']
export const EXPORT_CODECS: readonly ExportCodec[] = ['h264', 'hevc']
export const EXPORT_BACKENDS: readonly ExportBackend[] = ['gpu', 'cpu', 'ass', 'native']
export const EXPORT_FPS: readonly number[] = [30, 60, 120]
export const EXPORT_PRESETS: readonly string[] = [
  'ultrafast', 'superfast', 'veryfast', 'faster', 'fast',
  'medium', 'slow', 'slower', 'veryslow',
]

const DEFAULT_CRF = 18
const DEFAULT_FPS = 60
const DEFAULT_PRESET = 'medium'

function lower(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/** 兼容旧界面的 nvidia/libx264/h264_nvenc 等写法；无法识别时回退 CPU 软编。 */
export function normalizeEncoder(value: unknown): ExportEncoder {
  const key = lower(value)
  if (key === 'auto' || key === 'automatic') return 'auto'
  if (key === 'nvenc' || key === 'nvidia' || key.includes('nvenc')) return 'nvenc'
  if (key === 'qsv' || key.includes('qsv')) return 'qsv'
  if (key === 'amf' || key.includes('amf')) return 'amf'
  if (key === 'videotoolbox' || key.includes('videotoolbox')) return 'videotoolbox'
  return 'cpu'
}

export function normalizeCodec(value: unknown): ExportCodec {
  const key = lower(value)
  if (key === 'hevc' || key === 'h265' || key === 'x265' || key.includes('265')) return 'hevc'
  return 'h264'
}

export function normalizeBackend(value: unknown): ExportBackend {
  const key = lower(value)
  if (key === 'cpu' || key === 'ass' || key === 'native') return key
  // 自动模式由界面先做后端探测，探测结果传进来；纯函数侧无法感知硬件，统一按 GPU 处理。
  return 'gpu'
}

export function normalizePreset(value: unknown): string {
  const key = lower(value)
  return EXPORT_PRESETS.includes(key) ? key : DEFAULT_PRESET
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function normalizeFps(value: unknown): number {
  const parsed = finiteNumber(value)
  return parsed !== null && EXPORT_FPS.includes(parsed) ? parsed : DEFAULT_FPS
}

export function normalizeWorkers(value: unknown): ExportWorkers {
  if (lower(value) === 'auto') return 'auto'
  const parsed = finiteNumber(value)
  return parsed === null ? 'auto' : clampInt(parsed, 1, 64)
}

export function normalizeCrf(value: unknown): number {
  const parsed = finiteNumber(value)
  return parsed === null ? DEFAULT_CRF : clampInt(parsed, 0, 51)
}

export function normalizeRange(value: ExportPanelOptions['range']): ExportRange | null {
  if (!value) return null
  const start = finiteNumber(value.startMs)
  const end = finiteNumber(value.endMs)
  if (start === null || end === null || end <= start) return null
  return { startMs: Math.max(0, Math.round(start)), endMs: Math.max(0, Math.round(end)) }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 把面板选项映射成 subtitle_export_v2 的 payload；可选字段只有在有效时才写入。 */
export function buildExportPayload(options: ExportPanelOptions): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    lrcText: text(options.lrcText),
    background: text(options.background),
    template: text(options.template),
    outDir: text(options.outDir),
    encoder: normalizeEncoder(options.encoder),
    codec: normalizeCodec(options.codec),
    crf: normalizeCrf(options.crf),
    preset: normalizePreset(options.preset),
    fps: normalizeFps(options.fps),
    workers: normalizeWorkers(options.workers),
    backend: normalizeBackend(options.backend),
    keepIntermediates: options.keepIntermediates === true,
  }
  if (text(options.enhancedLrc)) payload.enhancedLrc = text(options.enhancedLrc)
  if (text(options.lyricsJson)) payload.lyricsJson = text(options.lyricsJson)
  const range = normalizeRange(options.range)
  if (range) payload.range = range
  return payload
}

/** 把秒数格式化成中文 ETA；无效值显示“计算中…”。 */
export function formatEta(seconds: unknown): string {
  const parsed = finiteNumber(seconds)
  if (parsed === null || parsed < 0) return '计算中…'
  const total = Math.round(parsed)
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  if (minutes < 60) return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`
  const hours = Math.floor(minutes / 60)
  const left = minutes % 60
  return left ? `${hours} 小时 ${left} 分` : `${hours} 小时`
}

/* -------------------------------------------------------------------------- */
/* 对齐导出命名模板                                                            */
/* -------------------------------------------------------------------------- */

export const DEFAULT_ALIGNED_NAME_TEMPLATE = '{video_name}_aligned'

function fileStem(value: string): string {
  const base = value.split(/[\\/]/).pop() || ''
  return base.replace(/\.[^.]+$/, '')
}

function sanitizeFileNameBase(value: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .slice(0, 120)
  return cleaned || 'aligned'
}

function withAlignedExtension(value: string, extension: string): string {
  const suffix = `.${extension.replace(/^\./, '')}`
  return value.toLowerCase().endsWith(suffix) ? value : `${value}${suffix}`
}

function dedupeFileName(name: string, usedNames: Iterable<string>): string {
  const used = new Set(Array.from(usedNames, item => String(item).trim().toLowerCase()).filter(Boolean))
  if (!used.has(name.toLowerCase())) return name
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''
  let sequence = 2
  while (used.has(`${stem}_${sequence}${extension}`.toLowerCase())) sequence += 1
  return `${stem}_${sequence}${extension}`
}

/**
 * 渲染对齐导出文件名。支持 {video_name} / {audio_name}，清理非法字符并给重名追加 _2、_3…
 * 传入 usedNames 后可在导出前避开同目录已有文件；worker 仍应做最终落盘防重名。
 * extension：对齐字幕视频用 mp4，对齐原唱音源导出 WAV。
 */
export function buildAlignedName(
  videoName: string,
  audioName: string,
  template: string,
  usedNames: Iterable<string> = [],
  extension: string = 'mp4',
): string {
  const video = fileStem(videoName) || 'video'
  const audio = fileStem(audioName) || 'audio'
  const raw = typeof template === 'string' && template.trim() ? template.trim() : DEFAULT_ALIGNED_NAME_TEMPLATE
  const rendered = raw
    .replace(/\{video_name\}/g, video)
    .replace(/\{audio_name\}/g, audio)
  return dedupeFileName(withAlignedExtension(sanitizeFileNameBase(rendered), extension), usedNames)
}

/* -------------------------------------------------------------------------- */
/* 设置入口：代理四档 / 本地存储 / 更新源排序 / 旧 SUG 数据分类                */
/* -------------------------------------------------------------------------- */

/** auto 为 UI 扩展档；后端当前只认 system/none/custom，见 toBackendProxyMode。 */
export type KaraokeProxyMode = 'system' | 'auto' | 'custom' | 'none'
export const KARAOKE_PROXY_MODES: readonly KaraokeProxyMode[] = ['system', 'auto', 'custom', 'none']

export function normalizeKaraokeProxyMode(value: unknown): KaraokeProxyMode {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return KARAOKE_PROXY_MODES.find(item => item === mode) || 'system'
}

/**
 * 把界面四档映射到后端现有三档。auto 暂时退回 system（等待后台实现自动探测后
 * 再改为探测结果），因此不会破坏 SettingsView 的 ProxyMode 联合类型。
 */
export function toBackendProxyMode(mode: KaraokeProxyMode): 'system' | 'none' | 'custom' {
  const normalized = normalizeKaraokeProxyMode(mode)
  if (normalized === 'none' || normalized === 'custom') return normalized
  return 'system'
}

export const KARAOKE_GLOBAL_SETTINGS_KEY = 'karaoke.globalSettings'
export const KARAOKE_FFMPEG_DIR_KEY = 'soundflow:karaoke:ffmpegDir'
export const KARAOKE_NAME_TEMPLATE_KEY = 'soundflow:karaoke:nameTemplate'

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

export interface KaraokeLocalSettings {
  autoUpdate?: boolean
  checkInterval?: string
  checkIntervalHours?: number
  proxyMode?: KaraokeProxyMode
  proxyUrl?: string
  proxyBypass?: string
  updateSources?: string[]
  ffmpegDir?: string
  nameTemplate?: string
  legacySugDir?: string
}

export function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function readKaraokeLocalSettings(storage: StorageLike | null = browserStorage()): KaraokeLocalSettings {
  if (!storage) return {}
  try {
    const parsed = JSON.parse(storage.getItem(KARAOKE_GLOBAL_SETTINGS_KEY) || '{}')
    return parsed && typeof parsed === 'object' ? parsed as KaraokeLocalSettings : {}
  } catch {
    return {}
  }
}

export function writeKaraokeLocalSettings(
  patch: KaraokeLocalSettings,
  storage: StorageLike | null = browserStorage(),
): KaraokeLocalSettings {
  const next = { ...readKaraokeLocalSettings(storage), ...patch }
  try {
    storage?.setItem(KARAOKE_GLOBAL_SETTINGS_KEY, JSON.stringify(next))
  } catch { /* 浏览器隐私模式或配额不足时保留内存值 */ }
  return next
}

export function readStoredString(key: string, storage: StorageLike | null = browserStorage()): string {
  try {
    return String(storage?.getItem(key) || '')
  } catch {
    return ''
  }
}

export function writeStoredString(key: string, value: string, storage: StorageLike | null = browserStorage()): void {
  try {
    if (!storage) return
    if (value.trim()) storage.setItem(key, value)
    else storage.removeItem?.(key)
  } catch { /* 同上，写失败不影响本次编辑 */ }
}

export function normalizeCheckIntervalHours(value: unknown): number {
  const legacy: Record<string, number> = { hours6: 6, daily: 24, weekly: 168, never: 0 }
  if (typeof value === 'string' && legacy[value] !== undefined) return legacy[value]
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return 24
  return Math.min(8760, Math.round(parsed))
}

export const UPDATE_SOURCE_KEYS = ['github', 'ghproxy-1', 'ghproxy-2', 'ghproxy-3', 'modelscope'] as const

export function normalizeUpdateSourceOrder(value: unknown): string[] {
  const incoming = Array.isArray(value) ? value.map(item => String(item).trim().toLowerCase()) : []
  const picked = incoming.filter(item => (UPDATE_SOURCE_KEYS as readonly string[]).includes(item))
  const unique = [...new Set(picked)]
  return [...unique, ...UPDATE_SOURCE_KEYS.filter(item => !unique.includes(item))]
}

export interface LegacySugFileEntry {
  name: string
  path?: string
}

export interface LegacySugScan {
  singerPresets: string[]
  pronunciationDictionaries: string[]
  otherFiles: string[]
  total: number
}

export const LEGACY_SUG_DESTINATION = 'data/settings/karaoke/legacy-sug/'

const LEGACY_SUG_TEXT_EXT = /\.(json|txt|csv|yaml|yml|toml|ini|sug)$/i
const SINGER_PATTERN = /(singer|preset|voice|歌手|声库|预设)/i
const PRONUNCIATION_PATTERN = /(pron|dict|reading|读音|词典|拼音|发音)/i

/** 只统计旧 SUG 常见的 JSON/文本配置，避免把音频/图片算进导入数量。 */
export function classifyLegacySugFiles(files: Iterable<string | LegacySugFileEntry>): LegacySugScan {
  const result: LegacySugScan = { singerPresets: [], pronunciationDictionaries: [], otherFiles: [], total: 0 }
  const seen = new Set<string>()
  for (const file of files) {
    const entry = typeof file === 'string' ? { name: file } : file
    const name = String(entry?.name || '').trim()
    const key = String(entry?.path || name).toLowerCase()
    if (!name || !LEGACY_SUG_TEXT_EXT.test(name) || seen.has(key)) continue
    seen.add(key)
    if (SINGER_PATTERN.test(name)) result.singerPresets.push(name)
    else if (PRONUNCIATION_PATTERN.test(name)) result.pronunciationDictionaries.push(name)
    else result.otherFiles.push(name)
  }
  result.total = result.singerPresets.length + result.pronunciationDictionaries.length + result.otherFiles.length
  return result
}
