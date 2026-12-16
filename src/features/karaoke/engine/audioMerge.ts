// 音频拼接/去静音/交叉淡化的纯函数内核。
// 这里只生成 ffmpeg 参数与计划，不执行进程；worker 侧用 python/karaoke_formats.py
// 的等价命令构造真正执行。所有函数都不修改入参。

export interface AudioSegment {
  /** 段标识，仅用于 UI 与计划展示 */
  id: string
  /** 本地音频文件路径 */
  path: string
  /** 段内裁剪起点（秒），可选 */
  startSec?: number
  /** 段内裁剪终点（秒），可选 */
  endSec?: number
  /** 该段与前一段之间的交叉淡化时长（毫秒），未设置时用全局值 */
  crossfadeMs?: number
  /** 整段淡入（毫秒） */
  fadeInMs?: number
  /** 整段淡出（毫秒） */
  fadeOutMs?: number
  /** 增益，单位 dB */
  gainDb?: number
}

export type TempoMode = 'rubberband' | 'asetrate' | 'atempo'

export interface AudioMergeOptions {
  /** 静音判定阈值（dBFS），默认 -45 */
  thresholdDb?: number
  /** 短于该时长（毫秒）的静音不处理，默认 300 */
  minSilenceMs?: number
  /** 静音边界保留的余量（毫秒），默认 60 */
  padMs?: number
  /** 是否启用去静音，默认 true */
  removeSilence?: boolean
  /** 全局交叉淡化时长（毫秒），默认 0 */
  crossfadeMs?: number
  /** 采样率，默认 48000 */
  sampleRate?: number
  /** 声道数，默认 2（stereo） */
  channels?: number
  /** 变速倍率；1 表示原速 */
  rate?: number
  /** 变速方案；rubberband 需 ffmpeg 带 librubberband 滤镜 */
  tempoMode?: TempoMode
  /** 是否做响度归一化 */
  normalize?: boolean
  /** 由外部静音检测结果传入的估计去除时长（毫秒） */
  silenceRemovedMs?: number
  /** 段时长未知时的默认估计值（毫秒） */
  defaultSegmentMs?: number
  /** 输出容器格式 */
  outputFormat?: 'wav' | 'flac' | 'mp3' | 'm4a'
}

export interface SilenceRange {
  startMs: number
  endMs: number
}

export interface AudioMergePlan {
  /** 完整 ffmpeg 命令参数（首项为 ffmpeg 可执行文件） */
  args: string[]
  /** -filter_complex 的字符串 */
  filterComplex: string
  /** 每段的输入滤镜链，便于 UI 预览 */
  segmentFilters: string[]
  /** 相邻段合并方式 */
  steps: string[]
  /** 逐段交叉淡化时长（毫秒），长度 = 段数 - 1 */
  crossfadesMs: number[]
  /** 预计输出时长（毫秒） */
  estimatedDurationMs: number
}

export const DEFAULT_THRESHOLD_DB = -45
export const DEFAULT_MIN_SILENCE_MS = 300
export const DEFAULT_PAD_MS = 60
export const DEFAULT_CROSSFADE_MS = 0
export const DEFAULT_SAMPLE_RATE = 48000
export const DEFAULT_CHANNELS = 2
export const DEFAULT_SEGMENT_MS = 30000

/** UI 提示：明确说明各变速方案的依赖与音高语义。 */
export const TEMPO_HINTS: readonly string[] = [
  'rubberband：变速不变调，需 ffmpeg 编译时启用 librubberband 滤镜；不可用时应回退 atempo 或 asetrate。',
  'atempo：保持音高，稳定可用，但单次仅支持 0.5～2.0 倍；超范围会串联多个 atempo。',
  'asetrate+aresample：会同时改变音高（变调），适合降调/升调需求，不属于严格意义的变速不变调。',
]

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), high)
}

function numberOr(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? num : fallback
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function seconds(value: number): string {
  return `${Math.max(0, value).toFixed(6)}`
}

/** dBFS → 线性振幅，用于静音检测。 */
export function dbToLinear(db: number): number {
  return Math.pow(10, clamp(numberOr(db, DEFAULT_THRESHOLD_DB), -120, 0) / 20)
}

/** 规整段列表；过滤无路径的段，不修改原对象。 */
export function normalizeSegments(raw: unknown): AudioSegment[] {
  if (!Array.isArray(raw)) return []
  const out: AudioSegment[] = []
  raw.forEach((item, index) => {
    if (!isRecord(item)) return
    const path = String(item.path ?? '').trim()
    if (!path) return
    const startSec = Math.max(0, numberOr(item.startSec, 0))
    const rawEnd = item.endSec === undefined || item.endSec === null || item.endSec === ''
      ? undefined
      : Math.max(startSec, numberOr(item.endSec, startSec))
    const segment: AudioSegment = {
      id: String(item.id ?? `S${index + 1}`),
      path,
      startSec,
      ...(rawEnd !== undefined ? { endSec: rawEnd } : {}),
      ...(item.crossfadeMs !== undefined ? { crossfadeMs: Math.max(0, numberOr(item.crossfadeMs, 0)) } : {}),
      ...(item.fadeInMs !== undefined ? { fadeInMs: Math.max(0, numberOr(item.fadeInMs, 0)) } : {}),
      ...(item.fadeOutMs !== undefined ? { fadeOutMs: Math.max(0, numberOr(item.fadeOutMs, 0)) } : {}),
      ...(item.gainDb !== undefined ? { gainDb: clamp(numberOr(item.gainDb, 0), -60, 30) } : {}),
    }
    out.push(segment)
  })
  return out
}

/**
 * 由线性振幅采样序列检测静音区间。levels 为 0~1 的幅度（不是 dB），
 * sampleIntervalMs 是每个采样的时间跨度。返回值为毫秒区间。
 */
export function detectSilenceRanges(
  levels: readonly number[],
  options: AudioMergeOptions = {},
  sampleIntervalMs = 100,
): SilenceRange[] {
  const threshold = dbToLinear(options.thresholdDb ?? DEFAULT_THRESHOLD_DB)
  const minimum = Math.max(1, numberOr(options.minSilenceMs, DEFAULT_MIN_SILENCE_MS))
  const step = Math.max(1, numberOr(sampleIntervalMs, 100))
  const ranges: SilenceRange[] = []
  let start = -1
  for (let index = 0; index <= levels.length; index += 1) {
    const quiet = index < levels.length && numberOr(levels[index], 1) <= threshold
    if (quiet && start < 0) start = index
    if (!quiet && start >= 0) {
      const startMs = start * step
      const endMs = index * step
      if (endMs - startMs >= minimum) ranges.push({ startMs, endMs })
      start = -1
    }
  }
  return ranges
}

/** 把静音区间扩边、合并，再取补集得到需要保留的区间。 */
export function buildKeepRanges(
  silence: readonly SilenceRange[],
  totalMs: number,
  options: AudioMergeOptions = {},
): SilenceRange[] {
  const total = Math.max(0, numberOr(totalMs, 0))
  if (total <= 0) return []
  const pad = Math.max(0, numberOr(options.padMs, DEFAULT_PAD_MS))
  const merged: SilenceRange[] = []
  for (const range of [...silence]
    .map(item => ({ startMs: clamp(numberOr(item.startMs, 0), 0, total), endMs: clamp(numberOr(item.endMs, 0), 0, total) }))
    .map(item => ({ startMs: Math.max(0, item.startMs - pad), endMs: Math.min(total, item.endMs + pad) }))
    .sort((left, right) => left.startMs - right.startMs)) {
    const last = merged[merged.length - 1]
    if (last && range.startMs <= last.endMs) last.endMs = Math.max(last.endMs, range.endMs)
    else merged.push({ ...range })
  }
  if (!merged.length) return [{ startMs: 0, endMs: total }]
  const keep: SilenceRange[] = []
  let cursor = 0
  for (const range of merged) {
    if (range.startMs > cursor) keep.push({ startMs: cursor, endMs: range.startMs })
    cursor = Math.max(cursor, range.endMs)
  }
  if (cursor < total) keep.push({ startMs: cursor, endMs: total })
  return keep.filter(range => range.endMs - range.startMs >= 1)
}

/** 每段时长（毫秒）；未知时回退到 defaultSegmentMs。 */
export function segmentDurationMs(segment: AudioSegment, options: AudioMergeOptions = {}): number {
  const start = Math.max(0, numberOr(segment.startSec, 0))
  if (segment.endSec !== undefined && segment.endSec > start) {
    return (segment.endSec - start) * 1000
  }
  return Math.max(1, numberOr(options.defaultSegmentMs, DEFAULT_SEGMENT_MS))
}

/** 逐段计算与前一段之间的交叉淡化时长，最大不超过两段较短者的一半。 */
export function crossfadeDurationFor(
  segments: readonly AudioSegment[],
  options: AudioMergeOptions = {},
): number[] {
  const fallback = Math.max(0, numberOr(options.crossfadeMs, DEFAULT_CROSSFADE_MS))
  const out: number[] = []
  for (let index = 1; index < segments.length; index += 1) {
    const previous = segments[index - 1]
    const current = segments[index]
    const requested = current.crossfadeMs !== undefined
      ? Math.max(0, numberOr(current.crossfadeMs, fallback))
      : fallback
    const shorter = Math.min(segmentDurationMs(previous, options), segmentDurationMs(current, options))
    out.push(Math.round(Math.min(requested, shorter / 2)))
  }
  return out
}

/** ffmpeg silenceremove 滤镜；阈值用 dB 表示，边界保留 padMs 余量。 */
export function buildSilenceRemoveFilter(options: AudioMergeOptions = {}): string {
  const threshold = numberOr(options.thresholdDb, DEFAULT_THRESHOLD_DB)
  const pad = seconds(numberOr(options.padMs, DEFAULT_PAD_MS) / 1000)
  return [
    'silenceremove=start_periods=1',
    `start_duration=${pad}`,
    `start_threshold=${threshold}dB`,
    'stop_periods=-1',
    `stop_duration=${pad}`,
    `stop_threshold=${threshold}dB`,
  ].join(':')
}

/** atempo 单次只接受 0.5～2.0，超出范围时拆成多段串联。 */
export function atempoChain(rate: number): string {
  let remaining = Math.max(0.01, numberOr(rate, 1))
  const factors: number[] = []
  while (remaining > 2 + 1e-9) {
    factors.push(2)
    remaining /= 2
  }
  while (remaining < 0.5 - 1e-9) {
    factors.push(0.5)
    remaining /= 0.5
  }
  factors.push(remaining)
  return factors.map(value => `atempo=${value.toFixed(4)}`).join(',')
}

/**
 * 变速滤镜。atempo 实际是「变速不变调」（文档里的“变调”说法以此处为准）；
 * asetrate+aresample 会变调；rubberband 不变调但依赖编译选项。
 */
export function buildTempoFilter(options: AudioMergeOptions = {}): string {
  const rate = numberOr(options.rate, 1)
  if (Math.abs(rate - 1) < 1e-6) return ''
  const mode: TempoMode = options.tempoMode ?? 'rubberband'
  const sampleRate = Math.max(1, Math.round(numberOr(options.sampleRate, DEFAULT_SAMPLE_RATE)))
  if (mode === 'asetrate') return `asetrate=${sampleRate}*${rate.toFixed(4)},aresample=${sampleRate}`
  if (mode === 'atempo') return atempoChain(rate)
  return `rubberband=tempo=${rate.toFixed(4)}`
}

function outputCodecOptions(format: AudioMergeOptions['outputFormat']): string[] {
  switch (format) {
    case 'flac': return ['-c:a', 'flac', '-sample_fmt', 's16']
    case 'mp3': return ['-c:a', 'libmp3lame', '-q:a', '2']
    case 'm4a': return ['-c:a', 'aac', '-b:a', '192k']
    default: return ['-c:a', 'pcm_s16le']
  }
}

/**
 * 生成完整拼接计划与 ffmpeg 参数（不执行）。
 * 每段先独立归一化格式，再用 acrossfade（>0）或 concat（=0）两两合并。
 */
export function buildMergePlan(
  segmentsInput: readonly AudioSegment[] | unknown,
  options: AudioMergeOptions = {},
  outputPath = 'merged.wav',
  ffmpeg = 'ffmpeg',
): AudioMergePlan {
  const segments = normalizeSegments(segmentsInput)
  if (!segments.length) throw new Error('至少需要一段有效音频')
  const crossfadesMs = crossfadeDurationFor(segments, options)
  const sampleRate = Math.max(1, Math.round(numberOr(options.sampleRate, DEFAULT_SAMPLE_RATE)))
  const channels = clamp(Math.round(numberOr(options.channels, DEFAULT_CHANNELS)), 1, 8)
  const layout = channels === 1 ? 'mono' : channels === 2 ? 'stereo' : `${channels}c`
  const aformat = `aformat=sample_rates=${sampleRate}:channel_layouts=${layout}`
  const resample = `aresample=${sampleRate}:async=1:first_pts=0`
  const segmentFilters: string[] = []

  segments.forEach((segment, index) => {
    const chain: string[] = [resample]
    if (options.removeSilence !== false) chain.push(buildSilenceRemoveFilter(options))
    if (segment.gainDb !== undefined && Math.abs(segment.gainDb) > 1e-6) {
      chain.push(`volume=${(Math.pow(10, segment.gainDb / 20)).toFixed(6)}`)
    }
    const fadeIn = Math.max(0, numberOr(segment.fadeInMs, 0))
    const fadeOut = Math.max(0, numberOr(segment.fadeOutMs, 0))
    if (fadeIn > 0) chain.push(`afade=t=in:st=0:d=${seconds(fadeIn / 1000)}`)
    if (fadeOut > 0) {
      const durationS = segmentDurationMs(segment, options) / 1000
      chain.push(`afade=t=out:st=${seconds(Math.max(0, durationS - fadeOut / 1000))}:d=${seconds(fadeOut / 1000)}`)
    }
    chain.push(aformat)
    segmentFilters.push(`[${index}:a:0]${chain.join(',')}[s${index}]`)
  })

  const steps: string[] = []
  let current = '[s0]'
  for (let index = 1; index < segments.length; index += 1) {
    const next = `[s${index}]`
    const merged = `[m${index}]`
    const crossfadeS = crossfadesMs[index - 1] / 1000
    if (crossfadeS > 0) {
      steps.push(`${current}${next}acrossfade=d=${seconds(crossfadeS)}:c1=tri:c2=tri${merged}`)
    } else {
      steps.push(`${current}${next}concat=n=2:v=0:a=1${merged}`)
    }
    current = merged
  }

  const tail: string[] = []
  const tempo = buildTempoFilter(options)
  if (tempo) tail.push(tempo)
  if (options.normalize) tail.push('loudnorm=I=-16:TP=-1.5:LRA=11')
  if (tail.length) {
    steps.push(`${current}${tail.join(',')}[out]`)
    current = '[out]'
  }

  const args: string[] = [ffmpeg, '-y', '-hide_banner', '-loglevel', 'warning']
  segments.forEach((segment) => {
    const startSec = Math.max(0, numberOr(segment.startSec, 0))
    if (startSec > 0) args.push('-ss', seconds(startSec))
    if (segment.endSec !== undefined) {
      args.push('-t', seconds(segmentDurationMs(segment, options) / 1000))
    }
    args.push('-i', segment.path)
  })
  const filterComplex = [...segmentFilters, ...steps].join(';')
  args.push('-filter_complex', filterComplex, '-map', current)
  args.push(...outputCodecOptions(options.outputFormat))
  args.push(String(outputPath))

  const totalMs = segments.reduce((sum, segment) => sum + segmentDurationMs(segment, options), 0)
  const crossfadeSum = crossfadesMs.reduce((sum, value) => sum + value, 0)
  const removed = Math.max(0, numberOr(options.silenceRemovedMs, 0))
  const estimatedDurationMs = Math.max(0, Math.round((totalMs - crossfadeSum - removed) / Math.max(0.01, numberOr(options.rate, 1))))

  return { args, filterComplex, segmentFilters, steps, crossfadesMs, estimatedDurationMs }
}

/** 给 worker 的精简 payload；文件写入由 worker 负责。 */
export function toAudioMergePayload(
  segments: readonly AudioSegment[],
  options: AudioMergeOptions = {},
  outputPath = 'merged.wav',
): Record<string, unknown> {
  return {
    action: 'audio_merge',
    segments: normalizeSegments(segments),
    options: { ...options },
    output: outputPath,
  }
}
