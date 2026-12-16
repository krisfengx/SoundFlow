// 原生 Skia 侧车导出的纯逻辑与 payload 构造器。
// 侧车在本地 C++ 进程逐帧渲染 PNG（CPU Raster，支持中文 codepoint），worker 再用
// ffmpeg 合成视频；不经浏览器 OffscreenCanvas，也不经 libass。
//
// 模块顶层不访问 DOM / Tauri，便于 Node 单测直接 import。

import type { KStyle, KTrack } from './types.ts'

export const NATIVE_EXPORT_ACTION = 'subtitle_export_native'
export const NATIVE_EXPORT_BACKEND = 'native' as const

export interface NativeExportOptions {
  track: KTrack
  style: KStyle
  /** 毫秒时间戳数组（与 collectFrameTimes 同口径） */
  times: number[]
  width: number
  height: number
  fps: number
  outDir: string
  /** 输出文件名（含 .mp4）；留空由 worker 用默认名 */
  fileName?: string
  encoder: string
  codec: string
  crf: number
  preset: string
  audioPath?: string
  backgroundAudioPath?: string
  fontPath?: string
  fontBase64?: string
  keepFrames?: boolean
  framesTaskId?: string
}

function finiteInt(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.floor(n) : fallback
}

/**
 * 把面板选项映射成 subtitle_export_native payload。
 * times 必须是非空毫秒整数数组；宽高/fps 夹在 worker 接受的范围内。
 */
export function buildNativeExportPayload(options: NativeExportOptions): Record<string, unknown> {
  if (!options || typeof options !== 'object') throw new Error('原生 Skia 导出失败：选项无效')
  if (!options.track || !options.style) throw new Error('原生 Skia 导出失败：缺少 track 或 style')
  const times = Array.isArray(options.times) ? options.times.map(v => finiteInt(v, NaN)) : []
  if (!times.length || times.some(v => !Number.isFinite(v))) {
    throw new Error('原生 Skia 导出失败：times 必须是非空的有效毫秒时间戳数组')
  }
  const width = Math.max(16, Math.min(7680, finiteInt(options.width, 1920)))
  const height = Math.max(16, Math.min(4320, finiteInt(options.height, 1080)))
  const fps = Math.max(1, Math.min(120, finiteInt(options.fps, 30)))
  const payload: Record<string, unknown> = {
    track: options.track,
    style: options.style,
    times,
    width,
    height,
    fps,
    outDir: String(options.outDir || ''),
    encoder: String(options.encoder || 'auto'),
    codec: String(options.codec || 'h264'),
    crf: finiteInt(options.crf, 23),
    preset: String(options.preset || 'medium'),
    backend: NATIVE_EXPORT_BACKEND,
    keepFrames: options.keepFrames === true,
  }
  if (options.fileName) payload.fileName = options.fileName
  if (options.audioPath) payload.audioPath = options.audioPath
  if (options.backgroundAudioPath) payload.backgroundAudioPath = options.backgroundAudioPath
  if (options.fontPath) payload.fontPath = options.fontPath
  if (options.fontBase64) payload.fontBase64 = options.fontBase64
  if (options.framesTaskId) payload.framesTaskId = options.framesTaskId
  return payload
}

/** worker 回报的原生导出后端标识。 */
export function isNativeBackend(value: unknown): boolean {
  return String(value ?? '').toLowerCase() === 'skia-native'
}
