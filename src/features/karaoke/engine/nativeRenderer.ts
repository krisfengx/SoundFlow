// 原生 Skia 侧车后端的前端调用封装。
//
// 能力边界：侧车是 CPU Raster（skia_use_vulkan=false / skia_use_metal=false），
// 不是 Vulkan/Metal 真 GPU。这里提供的是「原生 Skia CPU 光栅化」第三后端选项，
// 与 gpuRenderer.ts 的「WebView 内建 Skia + GPU 加速 OffscreenCanvas」并列；
// 二者都区别于 render.ts 的 Canvas 2D 纯软件回退。
//
// 模块顶层不访问 DOM / Tauri；测试通过 deps 注入 startTask，纯函数可直接 import。

import type { KaraokeEvent, KaraokeTask } from '../api.ts'
import { startKaraokeTask } from '../api.ts'
import type { KStyle, KTrack } from './types.ts'

export const NATIVE_ACTION = 'skia_render_frames'
export const NATIVE_BACKEND = 'skia-native' as const
export const NATIVE_MARKER = '__SOUNDFLOW_SKIA_NATIVE__'

export type NativeBackend = typeof NATIVE_BACKEND

export interface NativeBackendInfo {
  available: boolean
  backend: NativeBackend
  reason: string
  /** 侧车当前只暴露 CPU Raster，不会伪装成硬件加速。 */
  api: 'raster'
  hardware: false
}

export interface NativeRenderPayload {
  track: KTrack
  style: KStyle
  times: number[]
  width: number
  height: number
  fontPath?: string
  fontBase64?: string
  outDir: string
  taskId?: string
}

export interface NativeRenderProgress {
  stage: 'render'
  percent: number
  message: string
  frame?: number
  frames?: number
}

export interface NativeFrameResult {
  backend: NativeBackend
  width: number
  height: number
  path?: string
  blob?: Blob
  dataUrl?: string
}

export interface NativeRenderResult {
  frames: NativeFrameResult[]
  backend: NativeBackend
  width: number
  height: number
}

export interface NativeRendererDeps {
  startTask?: typeof startKaraokeTask
  /** 返回 true/false 表示本地能力标记；undefined 表示未设置，需要走 worker 探测。 */
  marker?: () => boolean | undefined
}

type AnyRecord = Record<string, any>

function numeric(value: unknown, fallback: number): number {
  const result = Number(value)
  return Number.isFinite(result) ? result : fallback
}

function payloadMessage(event: KaraokeEvent): string {
  return String(event.payload?.message ?? event.payload?.error ?? '')
}

function defaultMarker(): boolean | undefined {
  const value = (globalThis as AnyRecord)[NATIVE_MARKER]
  return typeof value === 'boolean' ? value : undefined
}

/** 渲染阶段 0..100；非法输入返回 0。 */
export function mapNativeProgress(done: number, total: number): number {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)))
}

/** 入参规范化：与 worker action 的 payload 契约一一对应。 */
export function normalizeNativePayload(payload: NativeRenderPayload): Required<Pick<NativeRenderPayload, 'track' | 'style' | 'times' | 'width' | 'height' | 'outDir'>> & Pick<NativeRenderPayload, 'fontPath' | 'fontBase64' | 'taskId'> {
  if (!payload || typeof payload !== 'object') throw new Error('原生 Skia 渲染失败：payload 无效')
  const times = Array.isArray(payload.times) ? payload.times.map(value => Math.floor(numeric(value, NaN))) : []
  if (times.length === 0 || times.some(value => !Number.isFinite(value))) {
    throw new Error('原生 Skia 渲染失败：times 必须是非空的有效时间戳数组')
  }
  const width = Math.floor(numeric(payload.width, 0))
  const height = Math.floor(numeric(payload.height, 0))
  if (width < 1 || height < 1) throw new Error('原生 Skia 渲染失败：宽高必须为正整数')
  if (!payload.track || !payload.style) throw new Error('原生 Skia 渲染失败：缺少 track 或 style')
  if (typeof payload.outDir !== 'string' || !payload.outDir) {
    throw new Error('原生 Skia 渲染失败：缺少项目内 outDir')
  }
  if (!payload.fontPath && !payload.fontBase64) {
    throw new Error('原生 Skia 渲染失败：需要 fontPath 或 fontBase64（侧车只支持单字体快照）')
  }
  return {
    track: payload.track,
    style: payload.style,
    times,
    width,
    height,
    outDir: payload.outDir,
    fontPath: payload.fontPath,
    fontBase64: payload.fontBase64,
    taskId: payload.taskId,
  }
}

/** base64 PNG → data URL；worker 可选返回 base64Frames 供前端生成 Blob/dataUrl。 */
export function base64ToDataUrl(encoded: unknown): string | undefined {
  if (typeof encoded !== 'string' || !encoded) return undefined
  return `data:image/png;base64,${encoded}`
}

export function base64ToBlob(encoded: unknown): Blob | undefined {
  if (typeof encoded !== 'string' || !encoded || typeof Blob === 'undefined' || typeof atob === 'undefined') {
    return undefined
  }
  try {
    const binary = atob(encoded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return new Blob([bytes], { type: 'image/png' })
  } catch {
    return undefined
  }
}

/** worker 的帧条目既可为路径字符串，也可为 { path, base64 }。 */
export function nativeFrame(
  item: unknown,
  index: number,
  width: number,
  height: number,
  base64Frames: readonly unknown[] = [],
): NativeFrameResult {
  const record: AnyRecord = item && typeof item === 'object' ? item as AnyRecord : { path: item }
  const encoded = record.base64 ?? base64Frames[index]
  return {
    backend: NATIVE_BACKEND,
    width,
    height,
    path: typeof record.path === 'string' ? record.path : undefined,
    dataUrl: base64ToDataUrl(encoded),
    blob: base64ToBlob(encoded),
  }
}

/** 本地标记优先；未设置时向 worker 发 probe:true 的 skia_render_frames 任务。 */
export async function detectNativeRenderer(deps: NativeRendererDeps = {}): Promise<NativeBackendInfo> {
  const marker = deps.marker ?? defaultMarker
  const marked = marker()
  if (marked !== undefined) {
    return marked
      ? { available: true, backend: NATIVE_BACKEND, reason: '已检测到原生 Skia 侧车（CPU Raster）', api: 'raster', hardware: false }
      : { available: false, backend: NATIVE_BACKEND, reason: '本地标记显示原生 Skia 侧车不可用', api: 'raster', hardware: false }
  }

  const startTask = deps.startTask ?? startKaraokeTask
  const taskRef: { current: KaraokeTask | null } = { current: null }
  let settled = false
  try {
    const probe = await new Promise<boolean>((resolve, reject) => {
      const handleEvent = (event: KaraokeEvent): void => {
        if (settled) return
        if (event.type === 'task_done') {
          settled = true
          const data: AnyRecord = event.payload ?? {}
          resolve(data.available !== false && String(data.backend ?? NATIVE_BACKEND) === NATIVE_BACKEND)
        } else if (event.type === 'error') {
          settled = true
          reject(new Error(payloadMessage(event) || '原生 Skia 探测失败'))
        }
      }
      void (async () => {
        try {
          taskRef.current = await startTask(NATIVE_ACTION, { probe: true }, handleEvent)
        } catch (error) {
          settled = true
          reject(error)
        }
      })()
    })
    return probe
      ? { available: true, backend: NATIVE_BACKEND, reason: 'worker 确认原生 Skia 侧车可用（CPU Raster，非 Vulkan/Metal）', api: 'raster', hardware: false }
      : { available: false, backend: NATIVE_BACKEND, reason: 'worker 未找到可用的原生 Skia 侧车', api: 'raster', hardware: false }
  } catch (error) {
    return {
      available: false,
      backend: NATIVE_BACKEND,
      reason: `原生 Skia 探测失败：${String(error)}`,
      api: 'raster',
      hardware: false,
    }
  } finally {
    taskRef.current?.stop()
  }
}

/** 调用 worker action 批量渲染并落盘，输出形态与 gpuRenderer.ts 的帧结果一致。 */
export async function renderWithNativeRenderer(
  payload: NativeRenderPayload,
  onProgress: (progress: NativeRenderProgress) => void,
  deps: NativeRendererDeps = {},
): Promise<NativeRenderResult> {
  const input = normalizeNativePayload(payload)
  const startTask = deps.startTask ?? startKaraokeTask
  const total = input.times.length
  const width = input.width
  const height = input.height
  const taskRef: { current: KaraokeTask | null } = { current: null }
  let settled = false

  onProgress({ stage: 'render', percent: 0, message: `开始原生 Skia 渲染（CPU Raster，${total} 帧）`, frame: 0, frames: total })

  try {
    const result = await new Promise<NativeRenderResult>((resolve, reject) => {
      const handleEvent = (event: KaraokeEvent): void => {
        if (settled) return
        const data: AnyRecord = event.payload ?? {}
        if (event.type === 'task_progress') {
          const done = numeric(data.frame, 0)
          const frames = numeric(data.frames, total)
          const percent = done > 0 ? mapNativeProgress(done, frames) : Math.max(0, Math.min(100, numeric(data.percent, 0)))
          const message = payloadMessage(event) || `原生 Skia 渲染 ${done}/${frames} 帧`
          onProgress({ stage: 'render', percent, message, frame: done, frames })
          return
        }
        if (event.type === 'task_done') {
          settled = true
          if (String(data.backend ?? NATIVE_BACKEND) !== NATIVE_BACKEND) {
            reject(new Error(`原生 Skia 渲染后端不一致：${String(data.backend)}`))
            return
          }
          const paths = Array.isArray(data.frames) ? data.frames : []
          if (paths.length !== total) {
            reject(new Error(`原生 Skia 渲染帧数不一致：期望 ${total} 帧，实际 ${paths.length} 帧`))
            return
          }
          const base64Frames = Array.isArray(data.base64Frames) ? data.base64Frames as unknown[] : []
          const frames = paths.map((item: unknown, index: number) => nativeFrame(item, index, width, height, base64Frames))
          onProgress({ stage: 'render', percent: 100, message: `原生 Skia 渲染完成（${total} 帧）`, frame: total, frames: total })
          resolve({ frames, backend: NATIVE_BACKEND, width, height })
          return
        }
        if (event.type === 'error') {
          settled = true
          reject(new Error(`原生 Skia 渲染失败：${payloadMessage(event) || 'worker 未给出错误详情'}`))
        }
      }
      void (async () => {
        try {
          taskRef.current = await startTask(NATIVE_ACTION, {
            track: input.track,
            style: input.style,
            times: input.times,
            width: input.width,
            height: input.height,
            fontPath: input.fontPath,
            fontBase64: input.fontBase64,
            outDir: input.outDir,
            taskId: input.taskId ?? `skia_${Date.now()}`,
          }, handleEvent)
        } catch (error) {
          settled = true
          reject(new Error(`原生 Skia 渲染失败：${String(error)}`))
        }
      })()
    })
    return result
  } finally {
    taskRef.current?.stop()
  }
}
