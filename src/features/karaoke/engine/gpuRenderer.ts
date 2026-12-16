// B 档 GPU 渲染后端：在 Chromium / Tauri WebView 内建 Skia 之上使用 GPU 加速的
// OffscreenCanvas 2D 上下文逐帧渲染，并通过 convertToBlob() 输出 PNG Blob；
// 环境不支持时回退到 render.ts 的 Canvas 2D（drawFrame + toDataURL）软件路径。
//
// 与参考项目 Skia C++ 侧车的差异：本模块不加载 Qt6 / 独立 Skia C++ 动态库，也不下载
// 数百 MB 原生依赖；像素管线复用 WebView 自带 Skia 的 GPU 后端，绘制逻辑继续复用
// render.ts 的纯布局与 Canvas 2D 指令，因此是功能等价实现而非二进制等价实现。
// 模块顶层不访问 DOM；所有 OffscreenCanvas / Blob / document 判断均在函数内部用
// typeof 守卫，保证 Node 单测可以直接 import。

import { drawFrame, renderFrameToDataUrl } from './render.ts'
import type { KBackground, KFrame, KStyle, KTrack } from './types.ts'

export type RenderBackend = 'gpu' | 'cpu'

export interface BackendInfo {
  backend: RenderBackend
  reason: string
  offscreen: boolean
}

export interface GpuRenderResult {
  blob?: Blob
  dataUrl?: string
  backend: RenderBackend
  width: number
  height: number
}

export interface FrameRangeResult {
  frames: GpuRenderResult[]
  backend: RenderBackend
}

type AnyCtx = Record<string, any>

const CPU_NO_OFFSCREEN = '当前环境不支持 OffscreenCanvas 2D 离屏渲染，已回退到 Canvas 2D 软件渲染'
const GPU_OK = '已检测到 OffscreenCanvas 2D 上下文与 convertToBlob，使用 Chromium 内建 Skia 的 GPU 加速离屏渲染'

let cachedBackend: BackendInfo | null = null

function hasOffscreenCtor(): boolean {
  return typeof OffscreenCanvas !== 'undefined' && typeof OffscreenCanvas === 'function'
}

function isOffscreenCanvas(value: unknown): value is OffscreenCanvas {
  if (!hasOffscreenCtor() || !value) return false
  try {
    return value instanceof OffscreenCanvas
  } catch {
    return false
  }
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function normalizeSize(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : fallback
}

function probeBackend(): BackendInfo {
  if (!hasOffscreenCtor()) {
    return { backend: 'cpu', reason: CPU_NO_OFFSCREEN, offscreen: false }
  }
  try {
    const probe = new OffscreenCanvas(1, 1)
    const ctx = probe.getContext('2d')
    if (!ctx) {
      return {
        backend: 'cpu',
        reason: 'OffscreenCanvas 2D 上下文创建失败，已回退到 Canvas 2D 软件渲染',
        offscreen: false,
      }
    }
    if (typeof (probe as AnyCtx).convertToBlob !== 'function' || typeof Blob === 'undefined') {
      return {
        backend: 'cpu',
        reason: 'OffscreenCanvas 缺少 convertToBlob 或 Blob 支持，已回退到 Canvas 2D 软件渲染',
        offscreen: false,
      }
    }
    return { backend: 'gpu', reason: GPU_OK, offscreen: true }
  } catch (error) {
    return {
      backend: 'cpu',
      reason: `OffscreenCanvas 探测异常（${formatError(error)}），已回退到 Canvas 2D 软件渲染`,
      offscreen: false,
    }
  }
}

/** 探测并缓存渲染后端；环境可用性变化后会重新探测，可用 disposeRenderBackend 手动清空缓存。 */
export function detectRenderBackend(): BackendInfo {
  const nowAvailable = hasOffscreenCtor()
  if (cachedBackend && cachedBackend.offscreen === nowAvailable) return cachedBackend
  cachedBackend = probeBackend()
  return cachedBackend
}

/** 清空后端探测缓存，供能力变化或测试使用。 */
export function disposeRenderBackend(): void {
  cachedBackend = null
}

function invoke(ctx: AnyCtx, name: string, ...args: unknown[]): unknown {
  const fn = ctx?.[name]
  return typeof fn === 'function' ? fn.apply(ctx, args) : undefined
}

/** GPU 路径的底板绘制，语义与 render.ts 中 paintBackground 保持一致。 */
function paintGpuBackground(ctx: AnyCtx, frame: KFrame, width: number, height: number): void {
  const background: KBackground | undefined = frame.background
  invoke(ctx, 'save')
  invoke(ctx, 'clearRect', 0, 0, width, height)
  if (background?.type === 'color') {
    ctx.fillStyle = background.value
    invoke(ctx, 'fillRect', 0, 0, width, height)
  } else if (background?.type === 'image' || background?.type === 'sequence') {
    ctx.fillStyle = '#101014'
    invoke(ctx, 'fillRect', 0, 0, width, height)
  } else if (background?.type === 'video') {
    ctx.fillStyle = '#0b0b12'
    invoke(ctx, 'fillRect', 0, 0, width, height)
    ctx.font = `500 ${Math.max(16, height * 0.04).toFixed(2)}px sans-serif`
    ctx.fillStyle = '#6b6b78'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    invoke(ctx, 'fillText', 'VIDEO', width / 2, height / 2)
  }
  invoke(ctx, 'restore')
}

function renderCpu(canvas: HTMLCanvasElement | OffscreenCanvas, frame: KFrame, width: number, height: number): GpuRenderResult {
  let target = canvas as HTMLCanvasElement | null
  if (!target || typeof target.toDataURL !== 'function') {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      target = document.createElement('canvas')
    } else {
      throw new Error('CPU 渲染失败：当前环境没有可用的 Canvas 2D 画布（缺少 toDataURL），无法导出该帧')
    }
  }
  let dataUrl = ''
  try {
    dataUrl = renderFrameToDataUrl(target, frame)
  } catch (error) {
    throw new Error(`CPU 渲染失败：${formatError(error)}`)
  }
  if (typeof dataUrl !== 'string' || dataUrl.length === 0) {
    throw new Error('CPU 渲染失败：Canvas 2D 导出为空，请检查画布上下文是否可用')
  }
  return { dataUrl, backend: 'cpu', width, height }
}

async function renderGpu(canvas: HTMLCanvasElement | OffscreenCanvas, frame: KFrame, width: number, height: number): Promise<GpuRenderResult> {
  if (!hasOffscreenCtor()) return renderCpu(canvas, frame, width, height)

  let offscreen: OffscreenCanvas
  try {
    offscreen = isOffscreenCanvas(canvas) ? canvas : new OffscreenCanvas(width, height)
    offscreen.width = width
    offscreen.height = height
  } catch (error) {
    throw new Error(`GPU 渲染失败：无法创建或设置 OffscreenCanvas（${formatError(error)}）`)
  }

  let ctx: OffscreenCanvasRenderingContext2D | null = null
  try {
    ctx = offscreen.getContext('2d') as OffscreenCanvasRenderingContext2D | null
  } catch (error) {
    throw new Error(`GPU 渲染失败：OffscreenCanvas 2D 上下文获取异常（${formatError(error)}）`)
  }
  if (!ctx) {
    throw new Error('GPU 渲染失败：OffscreenCanvas 2D 上下文为空，无法绘制该帧')
  }

  try {
    paintGpuBackground(ctx as unknown as AnyCtx, frame, width, height)
    drawFrame(ctx as unknown as CanvasRenderingContext2D, frame)
    const convert = (offscreen as AnyCtx).convertToBlob
    if (typeof convert !== 'function') {
      throw new Error('OffscreenCanvas 未提供 convertToBlob')
    }
    const blob = await convert.call(offscreen, { type: 'image/png' })
    if (!blob) throw new Error('convertToBlob 未返回 Blob')
    return { blob: blob as Blob, backend: 'gpu', width, height }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('GPU 渲染失败：')) throw error
    throw new Error(`GPU 渲染失败：${formatError(error)}`)
  }
}

/** 按指定后端渲染单帧；未指定后端时自动探测并回退。 */
export async function renderFrameWithBackend(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  frame: KFrame,
  backend?: RenderBackend,
): Promise<GpuRenderResult> {
  if (!frame) throw new Error('渲染失败：帧数据为空，无法渲染')
  const width = normalizeSize(frame.width, 1280)
  const height = normalizeSize(frame.height, 720)
  const chosen: RenderBackend = backend ?? detectRenderBackend().backend
  return chosen === 'cpu'
    ? renderCpu(canvas, frame, width, height)
    : renderGpu(canvas, frame, width, height)
}

/** 批量逐帧渲染：顺序生成、不并发持有全部画布，供导出面板按时间轴取帧。 */
export async function renderFrameRange(
  track: KTrack,
  style: KStyle,
  background: KBackground,
  times: number[],
  width: number,
  height: number,
  backend?: RenderBackend,
): Promise<FrameRangeResult> {
  let chosen: RenderBackend = backend ?? detectRenderBackend().backend
  if (chosen === 'gpu' && !hasOffscreenCtor()) chosen = 'cpu'
  const frames: GpuRenderResult[] = []
  for (const timeMs of times ?? []) {
    const frame: KFrame = { timeMs, track, style, background, width, height }
    const result = await renderFrameWithBackend(null as unknown as HTMLCanvasElement, frame, chosen)
    frames.push(result)
    if (result.backend !== chosen) chosen = result.backend
  }
  return { frames, backend: chosen }
}
