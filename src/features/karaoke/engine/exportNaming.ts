// 导出命名与画面尺寸：纯函数，供字幕页导出面板与单测共用。

export const DEFAULT_OUTPUT_NAME_TEMPLATE = '{source_name}_yurika出力'

export interface NameContext {
  /** 素材名（视频优先，其次音频） */
  sourceName?: string
  videoName?: string
  audioName?: string
  /** 工程/歌词名 */
  trackName?: string
}

function stem(value: string | undefined): string {
  const base = String(value || '').split(/[\\/]/).pop() || ''
  return base.replace(/\.[^.]+$/, '')
}

function sanitize(value: string): string {
  return value
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .slice(0, 120)
}

/** 渲染输出文件名；空模板回落到默认模板，缺少占位值回落到「未命名」。 */
export function buildOutputFileName(template: string, context: NameContext): string {
  const raw = String(template || '').trim() || DEFAULT_OUTPUT_NAME_TEMPLATE
  const source = stem(context.sourceName) || stem(context.videoName) || stem(context.audioName) || '未命名'
  const rendered = raw
    .replace(/\{source_name\}/g, source)
    .replace(/\{video_name\}/g, stem(context.videoName) || source)
    .replace(/\{audio_name\}/g, stem(context.audioName) || source)
    .replace(/\{track_name\}/g, stem(context.trackName) || source)
  const cleaned = sanitize(rendered) || '未命名'
  return cleaned.toLowerCase().endsWith('.mp4') ? cleaned : `${cleaned}.mp4`
}

export type ResolutionPreset = 'source' | 'source2x' | '8k' | '4k' | '2k' | '1080p' | '720p' | '360p' | 'custom'

export const RESOLUTION_OPTIONS: Array<{ value: ResolutionPreset; label: string }> = [
  { value: 'source', label: '跟随原视频' },
  { value: 'source2x', label: '原视频 2×' },
  { value: '8k', label: '8K' },
  { value: '4k', label: '4K' },
  { value: '2k', label: '2K' },
  { value: '1080p', label: '1080p' },
  { value: '720p', label: '720p' },
  { value: '360p', label: '360p' },
  { value: 'custom', label: '自定义' },
]

const FIXED: Record<Exclude<ResolutionPreset, 'source' | 'source2x' | 'custom'>, [number, number]> = {
  '8k': [7680, 4320],
  '4k': [3840, 2160],
  '2k': [2560, 1440],
  '1080p': [1920, 1080],
  '720p': [1280, 720],
  '360p': [640, 360],
}

/** 偶数化，避免 H.264 因奇数宽高失败。 */
function even(value: number): number {
  const rounded = Math.max(2, Math.round(value))
  return rounded % 2 === 0 ? rounded : rounded - 1
}

/**
 * 档位 → 实际宽高。source/source2x 依赖原视频尺寸；未知时回落到 1920×1080。
 * 返回的 `exact` 表示是否严格按档位（自定义与跟随原视频需要界面回填输入框）。
 */
export function resolutionFor(
  preset: ResolutionPreset,
  baseWidth = 1920,
  baseHeight = 1080,
): { width: number; height: number; exact: boolean } {
  const baseW = baseWidth > 0 ? baseWidth : 1920
  const baseH = baseHeight > 0 ? baseHeight : 1080
  if (preset === 'source') return { width: even(baseW), height: even(baseH), exact: true }
  if (preset === 'source2x') return { width: even(baseW * 2), height: even(baseH * 2), exact: true }
  if (preset === 'custom') return { width: even(baseW), height: even(baseH), exact: false }
  const [width, height] = FIXED[preset]
  return { width, height, exact: true }
}

/** 由宽高反推最接近的档位，用于把外部尺寸同步回下拉框。 */
export function presetForSize(width: number, height: number): ResolutionPreset {
  const match = (Object.keys(FIXED) as Array<keyof typeof FIXED>)
    .find(key => FIXED[key][0] === width && FIXED[key][1] === height)
  return match ?? 'custom'
}
