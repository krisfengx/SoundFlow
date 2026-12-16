// 波形对齐视图的纯计算：像素/时间换算、标尺步长、模式相关可用项与导出时长。
//
// 语义与参考软件（Lin-K Lyrics 的 alignment/waveform_view.py）一致：
// 偏移量始终表示「被移动的那条轨道自身的位移」——
// 对齐字幕视频时移动红色视频轨，对齐原唱音源时移动蓝色音源轨；
// 切换目标轨道会把偏移归零，因为两条轨道的基准点不同。

export type AlignTarget = 'subtitle' | 'vocals'
export type AlignTrack = 'video' | 'audio'
export type AlignHeadMode = 'crop' | 'black' | 'white' | 'freeze'
export type AlignTailMode = 'none' | 'audio-end'
export type AlignExportKind = 'video' | 'wav'

/** 左侧轨道名标签列宽度（参考软件固定 190px，这里取更紧凑的 150px）。 */
export const ALIGN_LABEL_WIDTH = 150
/** 右侧预留，避免波形贴到卡片边缘。 */
export const ALIGN_RIGHT_RESERVED = 10
/** 顶部标尺高度。 */
export const ALIGN_RULER_HEIGHT = 24
/** 首次生成波形时的可视时长（参考软件固定展示 15 秒）。 */
export const ALIGN_FIT_SECONDS = 15
export const ALIGN_MIN_PPS = 0.5
export const ALIGN_MAX_PPS = 1200
/** 参考软件 WAVEFORM_PEAKS_PER_SECOND=80：12.5ms 一个峰值，放大后仍是细线而不是色块。 */
export const ALIGN_PEAKS_PER_SECOND = 80
/** 后端能接受的最大峰值数（约 25 分钟 × 80/秒）。 */
export const ALIGN_MAX_PEAKS = 120000
/**
 * 按素材时长换算波形峰值数：必须按「每秒 80 点」请求，
 * 否则固定 4000 点摊到 4 分钟的歌曲上只有 16.8 点/秒，
 * 放大后每个峰值横跨 7~8px，画出来就是一格格色块（参考软件是细密竖线）。
 */
export function waveformResolution(durationMs: number): number {
  const seconds = Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 1000 : 15
  return Math.max(4000, Math.min(ALIGN_MAX_PEAKS, Math.ceil(seconds * ALIGN_PEAKS_PER_SECOND)))
}
/** 标尺候选步长；取第一个满足最小标签间距的值。 */
export const ALIGN_RULER_STEPS: readonly number[] = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

/** 绘图区（标尺与波形共用的横向区间）宽度。 */
export function plotWidth(totalWidth: number, labelWidth: number = ALIGN_LABEL_WIDTH): number {
  return Math.max(1, totalWidth - labelWidth - ALIGN_RIGHT_RESERVED)
}

/** 铺满可视宽度的像素/秒；默认展示 15 秒，与参考软件一致。 */
export function fitPixelsPerSecond(width: number, seconds: number = ALIGN_FIT_SECONDS): number {
  const plot = plotWidth(width)
  return clamp(plot / Math.max(0.001, seconds), ALIGN_MIN_PPS, ALIGN_MAX_PPS)
}

export function visibleSeconds(plot: number, pps: number): number {
  return Math.max(0.001, plot / Math.max(ALIGN_MIN_PPS, pps))
}

export function timeToX(seconds: number, plotLeft: number, viewStart: number, pps: number): number {
  return plotLeft + (seconds - viewStart) * pps
}

export function xToTime(x: number, plotLeft: number, viewStart: number, pps: number): number {
  return viewStart + (x - plotLeft) / Math.max(ALIGN_MIN_PPS, pps)
}

/** 标尺步长：保证相邻标签至少 minSpacing 像素。 */
export function rulerStepSeconds(pps: number, minSpacing = 72): number {
  const safePps = Math.max(ALIGN_MIN_PPS, pps)
  let step = ALIGN_RULER_STEPS[0]
  for (const candidate of ALIGN_RULER_STEPS) {
    step = candidate
    if (candidate * safePps >= minSpacing) return candidate
  }
  return step
}

/** 当前视图内的标尺刻度（秒）。 */
export function rulerTicks(viewStart: number, visible: number, step: number): number[] {
  const safeStep = Math.max(0.01, step)
  const ticks: number[] = []
  const first = Math.floor(viewStart / safeStep) * safeStep
  const last = viewStart + visible
  for (let tick = first; tick <= last + safeStep * 0.001; tick += safeStep) {
    if (tick >= 0) ticks.push(Math.round(tick * 1000) / 1000)
  }
  return ticks
}

/** 标尺标签：小于 10 秒步长保留一位小数。 */
export function rulerLabel(seconds: number, step: number): string {
  return step < 10 ? `${seconds.toFixed(1)}s` : `${seconds.toFixed(0)}s`
}

/** +0.000s / -4.893s，与参考软件 format_offset 一致。 */
export function formatOffset(offsetMs: number): string {
  const ms = Number.isFinite(offsetMs) ? offsetMs : 0
  const sign = ms >= 0 ? '+' : '-'
  return `${sign}${(Math.abs(ms) / 1000).toFixed(3)}s`
}

/** 目标轨道决定哪条波形跟着偏移移动。 */
export function offsetTrack(target: AlignTarget): AlignTrack {
  return target === 'vocals' ? 'audio' : 'video'
}

/** 视频轨位移（毫秒）：只有对齐字幕视频时才移动视频。 */
export function videoShiftMs(offsetMs: number, target: AlignTarget): number {
  return offsetTrack(target) === 'video' ? offsetMs : 0
}

/** 音源轨位移（毫秒）：只有对齐原唱音源时才移动音源。 */
export function audioShiftMs(offsetMs: number, target: AlignTarget): number {
  return offsetTrack(target) === 'audio' ? offsetMs : 0
}

/**
 * 片头处理的可选项由偏移符号决定：
 * 视频提前（负偏移）只能裁掉多余片头；视频延后（正偏移）只能补画面。
 * 参考软件在同一处禁用另外三档。
 */
export function headModeEnabled(mode: AlignHeadMode, offsetMs: number): boolean {
  return offsetMs < 0 ? mode === 'crop' : mode !== 'crop'
}

/** 偏移符号变化后把当前选择落到仍可用的档位。 */
export function resolveHeadMode(
  mode: AlignHeadMode,
  offsetMs: number,
  fallbackFill: AlignHeadMode = 'black',
): AlignHeadMode {
  if (headModeEnabled(mode, offsetMs)) return mode
  return offsetMs < 0 ? 'crop' : (fallbackFill === 'crop' ? 'black' : fallbackFill)
}

/** 对齐原唱音源导出 WAV，对齐字幕视频导出 MP4。 */
export function alignExportKind(target: AlignTarget): AlignExportKind {
  return target === 'vocals' ? 'wav' : 'video'
}

export function alignExportLabel(target: AlignTarget): string {
  return alignExportKind(target) === 'wav' ? '导出对齐 WAV  Ctrl+S' : '导出对齐视频  Ctrl+S'
}

export interface AlignDurationInput {
  target: AlignTarget
  videoMs: number
  audioMs: number
  offsetMs: number
  trimEndMs?: number | null
  tailMode?: AlignTailMode
}

/**
 * 预计导出时长：
 * - 视频：视频时长 + 视频位移，设置尾裁点时取更短的一段；
 * - WAV：音源时长 + 音源位移。
 * 时长未知（<=0）返回 null，界面显示「——:——」。
 */
export function alignExportDurationMs(input: AlignDurationInput): number | null {
  const offset = Number.isFinite(input.offsetMs) ? input.offsetMs : 0
  if (alignExportKind(input.target) === 'wav') {
    const duration = (input.audioMs || 0) + offset
    return duration > 0 ? duration : null
  }
  let duration = (input.videoMs || 0) + offset
  if (typeof input.trimEndMs === 'number' && Number.isFinite(input.trimEndMs)) {
    duration = Math.min(duration, input.trimEndMs)
  }
  if (input.tailMode === 'audio-end' && input.audioMs > 0) {
    duration = Math.min(duration, input.audioMs + offset)
  }
  return duration > 0 ? duration : null
}

/** 视图左边界夹取：不允许越过 0，也不允许滚过素材末尾。 */
export function clampViewStart(viewStart: number, totalSeconds: number, visible: number): number {
  const limit = Math.max(0, totalSeconds - visible)
  return clamp(viewStart, 0, limit)
}

/* -------------------------------------------------------------------------- */
/* 工具栏缩放滑杆                                                              */
/* -------------------------------------------------------------------------- */

/** 缩放滑杆行程，与参考软件 page.py 的 _ZOOM_SLIDER_MIN/MAX 一致。 */
export const ALIGN_ZOOM_SLIDER_MIN = 1
export const ALIGN_ZOOM_SLIDER_MAX = 800

/**
 * 滑杆值 → 像素/秒。参考软件用对数映射，保证每一格滑杆带来相同的比例变化，
 * 从整首歌的概览一路推到逐帧微调都不会「前松后紧」。
 */
export function sliderToPps(slider: number): number {
  const span = ALIGN_ZOOM_SLIDER_MAX - ALIGN_ZOOM_SLIDER_MIN
  const t = (clamp(slider, ALIGN_ZOOM_SLIDER_MIN, ALIGN_ZOOM_SLIDER_MAX) - ALIGN_ZOOM_SLIDER_MIN) / span
  return ALIGN_MIN_PPS * ((ALIGN_MAX_PPS / ALIGN_MIN_PPS) ** t)
}

/** 像素/秒 → 滑杆值（sliderToPps 的逆运算，滚轮缩放后回写滑杆用）。 */
export function ppsToSlider(pps: number): number {
  const safe = clamp(pps, ALIGN_MIN_PPS, ALIGN_MAX_PPS)
  if (safe <= ALIGN_MIN_PPS) return ALIGN_ZOOM_SLIDER_MIN
  const t = Math.log(safe / ALIGN_MIN_PPS) / Math.log(ALIGN_MAX_PPS / ALIGN_MIN_PPS)
  return Math.round(ALIGN_ZOOM_SLIDER_MIN + t * (ALIGN_ZOOM_SLIDER_MAX - ALIGN_ZOOM_SLIDER_MIN))
}

/* -------------------------------------------------------------------------- */
/* 素材输入区                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 素材卡三态，对应参考软件 drop_card.py 的 set_display_mode：
 * - empty：未导入，大卡展示标题与格式说明；
 * - ready：只导入了一半，压缩成一行文件信息 + 「已就绪」徽章；
 * - chip：两样都齐了，收成单行 chip，只留文件名与时长。
 */
export type AlignCardMode = 'empty' | 'ready' | 'chip'
export type AlignMaterialTone = 'warn' | 'plain' | 'muted'

export interface AlignMaterialStatus {
  text: string
  tone: AlignMaterialTone
  /** 「清空」只在有素材时出现，与参考软件 setVisible(count >= 1) 一致。 */
  clearVisible: boolean
}

export function alignCardMode(hasVideo: boolean, hasAudio: boolean): AlignCardMode {
  if (hasVideo && hasAudio) return 'chip'
  return hasVideo || hasAudio ? 'ready' : 'empty'
}

/**
 * 单张卡的态：两样齐了都收成 chip；只导入一半时，有文件的那张是 ready、
 * 空着的那张仍是 empty（参考软件按各自 path 分别 set_display_mode）。
 */
export function alignZoneMode(hasSelf: boolean, hasBoth: boolean): AlignCardMode {
  if (hasBoth) return 'chip'
  return hasSelf ? 'ready' : 'empty'
}

/** 素材输入卡片右上角的状态文案。 */
export function alignMaterialStatus(hasVideo: boolean, hasAudio: boolean): AlignMaterialStatus {
  const count = Number(hasVideo) + Number(hasAudio)
  if (count === 0) return { text: '① 先导入素材', tone: 'warn', clearVisible: false }
  if (count === 1) {
    return {
      text: `● 已导入 1/2 · 还差${hasVideo ? '原唱音频' : '字幕视频'}`,
      tone: 'plain',
      clearVisible: true,
    }
  }
  return { text: '已导入 2/2', tone: 'muted', clearVisible: true }
}

/** chip 态只截文件名、时长整段保留：`爱在西元前.mp4 · 3:58.250`。 */
export function assetChipLabel(name: string, durationMs: number | undefined): string {
  const base = String(name || '').trim() || '未选择文件'
  return `${base} · ${formatClock(durationMs)}`
}

/** `3:58.250` / `0:04.000`；时长未知时给「时长未知」。 */
export function formatClock(durationMs: number | undefined): string {
  const ms = Number(durationMs)
  if (!Number.isFinite(ms) || ms <= 0) return '时长未知'
  const total = Math.round(ms)
  const minutes = Math.floor(total / 60000)
  const seconds = Math.floor((total % 60000) / 1000)
  const milli = total % 1000
  return `${minutes}:${String(seconds).padStart(2, '0')}.${String(milli).padStart(3, '0')}`
}

/** 自动对齐完成后的状态行，参考软件只报置信度百分比。 */
export function autoAlignStatusText(confidence: number): string {
  const raw = Number.isFinite(confidence) ? confidence : 0
  // worker 给的是 0~1 的相关系数；界面偶尔也会直接拿到百分数，两种都收。
  const percent = raw <= 1 ? raw * 100 : raw
  const value = Math.max(0, Math.min(100, Math.round(percent)))
  return `自动对齐完成，置信度 ${value}%`
}
