// AI 辅助打轴：调 karaoke worker 的 timing_ai action（后端复用 worker_lyrics 的
// asr / import / edit_apply 与 Qwen / TIFA / MMS / whisperx 对齐链路）。
// 这里只做 payload 构造、进度转发和结果映射；不依赖 Vue/Tauri（便于独立测试）。
import type { KChar, KLine, KTrack } from './types.ts'
import { makeEmptyTrack, normalizeTrack, parseLrc } from './timing.ts'

/** 与歌词模块模型仓库的「歌词对齐」分类一一对应。 */
export type AiModel = 'qwen' | 'qwen-ultra' | 'qwen-ultra-head' | 'mms' | 'tifa' | 'paraformer' | 'whisper'

export interface AiTimingOptions {
  audio: string
  text: string
  model: AiModel
  /** 歌词模块使用的模型根目录；不传则后端用默认路径。 */
  modelDir?: string
  language?: string
  onProgress?: (percent: number, message: string) => void
}

/** 名称与歌词模块「歌词对齐」模型仓库一致，避免两处显示不同。 */
export const AI_MODEL_OPTIONS: Array<{ value: AiModel; id: string; label: string }> = [
  { value: 'qwen-ultra-head', id: 'qwen3-fa-ultra-head', label: 'Qwen3-ForcedAligner-Ultra + Local Head, FIXED' },
  { value: 'qwen-ultra', id: 'qwen3-fa-ultra', label: 'Qwen3-ForcedAligner-Ultra, FIXED' },
  { value: 'qwen', id: 'qwen3-fa', label: 'Qwen3-ForcedAligner 原版, FIXED' },
  { value: 'mms', id: 'mms-fa', label: 'Meta MMS-FA-300M-1130' },
  { value: 'tifa', id: 'tifa-aligner', label: 'TIFA' },
  { value: 'paraformer', id: 'paraformer-zh', label: 'Paraformer-ZH' },
]

export const AI_TIMING_ACTION = 'timing_ai'

/** AI 打轴对话框选出的对齐策略；模型直接复用歌词模块模型仓库的对齐引擎。 */
export interface AiAlignChoice {
  /** 歌词模块「歌词对齐」分类里的模型（与模型仓库显示名一致） */
  alignModel: AiModel
  /** 自动 / CPU / CUDA / MPS */
  device: 'auto' | 'cpu' | 'cuda' | 'mps'
  /** 整曲 / 按歌词行分窗 */
  alignRange: 'full' | 'perLine'
  /** 未下载时建议的下载源（与歌词模块模型管理一致） */
  mirror: '' | 'modelscope' | 'hf' | 'hf-mirror' | 'github'
}

/** 对话框选择 → worker 的 model 字段（同一个歌词引擎，直接透传）。 */
export function modelForChoice(choice: AiAlignChoice): AiModel {
  return choice.alignModel
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toInt(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? Math.round(num) : fallback
}

function pickRecord(source: Record<string, unknown>, keys: string[]): Record<string, unknown> | null {
  for (const key of keys) {
    if (isRecord(source[key])) return source[key] as Record<string, unknown>
  }
  return null
}

function pickValue(source: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null) return source[key]
  }
  return undefined
}

/** 交给 worker 的 payload；audio/input、text/lyricsText 双写兼容两种后端字段命名。 */
export function buildAiTimingPayload(options: AiTimingOptions): Record<string, unknown> {
  const model = options.model
  // 引擎名与歌词模块一致，直接透传；后端 _AI_ENGINES 已支持全部条目。
  const engine = model
  const modelSize = model === 'whisper' ? 'small' : model === 'qwen' ? 'qwen3-asr' : null
  const text = String(options.text ?? '')
  return {
    action: AI_TIMING_ACTION,
    audio: String(options.audio ?? ''),
    input: String(options.audio ?? ''),
    text,
    lyricsText: text,
    lyricsFormat: /\[\d{1,3}:\d{1,2}/.test(text) ? 'lrc' : 'text',
    model,
    engine,
    modelSize,
    modelDir: options.modelDir || null,
    language: options.language ?? null,
    source: 'karaoke',
  }
}

function normalizeRole(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const raw = String(value)
  return /^v\d+$/i.test(raw) ? `T${raw.slice(1).toUpperCase()}` : raw.toUpperCase()
}

function mapChar(raw: Record<string, unknown>, fallbackIndex: number): KChar {
  const start = Math.max(0, toInt(raw.start))
  const end = Math.max(start + 1, toInt(raw.end, start + 100))
  const char: KChar = {
    char: String(pickValue(raw, ['char', 'text', 'word']) ?? `字${fallbackIndex + 1}`),
    start,
    end,
  }
  const ruby = pickValue(raw, ['ruby', 'pronunciation'])
  if (ruby !== undefined) char.ruby = String(ruby)
  const role = normalizeRole(pickValue(raw, ['role', 'agent', 'speaker']))
  if (role) char.role = role
  if (raw.pause) char.pause = true
  const guide = pickValue(raw, ['guide'])
  if (guide !== undefined) char.guide = String(guide)
  return char
}

/** 后端只给行文本时，按字数在行区间内均摊。 */
function spreadText(text: string, start: number, end: number): KChar[] {
  const units = Array.from(text).filter(ch => !/\s/u.test(ch))
  const count = Math.max(units.length, 1)
  const step = Math.max(end - start, count) / count
  return units.map((ch, index) => ({
    char: ch,
    start: start + Math.round(index * step),
    end: Math.max(start + Math.round(index * step) + 1, start + Math.round((index + 1) * step)),
  }))
}

/** lines[] 中某一行 → KLine。words[] 是字级对齐结果，缺失时均摊。 */
function mapLine(raw: unknown, index: number): KLine | null {
  if (!isRecord(raw)) return null
  const words = Array.isArray(raw.words) ? raw.words.filter(isRecord) : []
  const text = String(pickValue(raw, ['text', 'content']) ?? words.map(word => word.char ?? word.text ?? '').join(''))
  const firstStart = words.length ? toInt(words[0].start) : 0
  const lastEnd = words.length ? toInt(words[words.length - 1].end, firstStart + 100) : firstStart + 1000
  const start = Math.max(0, toInt(pickValue(raw, ['start', 'startMs']), firstStart))
  const end = Math.max(start + 1, toInt(pickValue(raw, ['end', 'endMs']), lastEnd))
  const chars = words.length ? words.map(mapChar) : spreadText(text, start, end)
  const line: KLine = {
    id: String(pickValue(raw, ['id', 'lineId']) ?? `L${index + 1}`),
    chars,
    start,
    end,
    page: Math.max(1, toInt(pickValue(raw, ['page']), 1)),
    row: raw.is_background ? 1 : Math.max(0, toInt(pickValue(raw, ['row']), 0)),
  }
  const translation = pickValue(raw, ['translation', 'translate'])
  if (translation !== undefined) line.translation = String(translation)
  const effect = pickValue(raw, ['effect'])
  if (effect !== undefined) line.effect = String(effect)
  const role = normalizeRole(pickValue(raw, ['agent', 'speaker', 'role']))
  if (role) for (const char of chars) if (!char.role) char.role = role
  return line
}

/** 把扁平 words[] 按 >650ms 的间隙切成行（Qwen/Whisper 无行结构时的兜底）。 */
function mapFlatWords(words: Array<Record<string, unknown>>, info: { name?: string; language?: string }): KTrack {
  const rows: Array<Record<string, unknown>> = []
  let current: Record<string, unknown>[] = []
  for (const word of words) {
    if (current.length && toInt(word.start) - toInt(current[current.length - 1].end) > 650) {
      rows.push({
        id: `L${rows.length + 1}`,
        start: toInt(current[0].start),
        end: toInt(current[current.length - 1].end),
        words: current,
      })
      current = []
    }
    current.push(word)
  }
  if (current.length) {
    rows.push({
      id: `L${rows.length + 1}`,
      start: toInt(current[0].start),
      end: toInt(current[current.length - 1].end),
      words: current,
    })
  }
  return {
    ...makeEmptyTrack(info.name ?? 'AI 打轴'),
    ...(info.language ? { language: info.language } : {}),
    lines: rows.map(mapLine).filter((line): line is KLine => line !== null),
  }
}

/**
 * 把 timing_ai 的 task_done payload 转成 KTrack。
 * 优先用 lines[]（含 words[]）；后端只回 LRC 文本时回退 parseLrc。
 */
export function parseAiTimingResult(
  payload: unknown,
  info: { name?: string; language?: string } = {},
): KTrack {
  if (typeof payload === 'string') return parseLrc(payload)
  const root = isRecord(payload) ? payload : {}
  const container = pickRecord(root, ['data', 'result', 'lyrics']) ?? root
  const rawLines = pickValue(container, ['lines', 'rows'])
  const name = info.name ?? String(pickValue(container, ['name', 'title']) ?? 'AI 打轴')

  if (Array.isArray(rawLines) && rawLines.length) {
    if (rawLines.every(line => typeof line === 'string')) return parseLrc(rawLines.join('\n'))
    const lines = rawLines.map(mapLine).filter((line): line is KLine => line !== null)
    if (lines.length) {
      const language = info.language || (String(pickValue(container, ['language']) ?? '') || undefined)
      return normalizeTrack({
        ...makeEmptyTrack(name),
        ...(language ? { language } : {}),
        lines,
      })
    }
  }

  const flatWords = pickValue(container, ['words'])
  if (Array.isArray(flatWords) && flatWords.length && flatWords.every(isRecord)) {
    return mapFlatWords(flatWords as Array<Record<string, unknown>>, info)
  }

  const lrcText = pickValue(root, ['lrc', 'lrcText', 'lyricsText', 'text', 'content', 'lyrics'])
  if (typeof lrcText === 'string' && /\d{1,3}:\d{1,2}/.test(lrcText)) {
    const track = parseLrc(lrcText)
    track.name = name
    if (info.language) track.language = info.language
    return track
  }
  return { ...makeEmptyTrack(name), ...(info.language ? { language: info.language } : {}) }
}

/** 启动 AI 打轴任务；task_progress 转发进度，error 事件 reject。 */
export async function runAiTiming(options: AiTimingOptions): Promise<KTrack> {
  const { startKaraokeTask } = await import('@/features/karaoke/api')
  let handle: { stop: () => void } | null = null
  let settled = false
  const result = new Promise<KTrack>((resolve, reject) => {
    const payload = buildAiTimingPayload(options)
    void startKaraokeTask(AI_TIMING_ACTION, payload, (event) => {
      const data = event.payload ?? {}
      if (event.type === 'task_progress') {
        const percent = toInt(data.percent ?? data.progress)
        const message = String(data.message ?? data.stage ?? 'AI 对齐中')
        options.onProgress?.(Math.max(0, Math.min(100, percent)), message)
        return
      }
      if (event.type === 'task_done') {
        settled = true
        handle?.stop()
        try {
          resolve(parseAiTimingResult(data, { name: options.text.slice(0, 24) || 'AI 打轴', language: options.language }))
        } catch (error) {
          reject(error)
        }
        return
      }
      if (event.type === 'error' || event.type === 'task_error') {
        settled = true
        handle?.stop()
        reject(new Error(String(data.message ?? data.error ?? data.code ?? 'AI 打轴失败')))
      }
    }).then((task) => {
      handle = task
      if (settled) task.stop()
    }).catch((error: unknown) => {
      settled = true
      reject(error instanceof Error ? error : new Error(String(error)))
    })
  })
  return result
}
