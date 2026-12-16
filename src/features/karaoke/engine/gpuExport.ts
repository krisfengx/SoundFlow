// 字幕导出的 GPU 路径：WebViews 内逐帧离屏渲染 → base64 PNG 批量落盘 → worker 硬编合成。
// 纯工具函数保持无副作用，默认依赖按需动态加载，便于 Node 单测注入 fake 而不触碰 Tauri。

import type { KaraokeEvent, KaraokeTask } from '../api.ts'
import { startKaraokeTask } from '../api.ts'
import { detectRenderBackend, renderFrameRange } from './gpuRenderer.ts'
import type { GpuRenderResult } from './gpuRenderer.ts'
import type { KBackground, KStyle, KTrack } from './types.ts'

export const GPU_FRAME_BATCH_SIZE = 16
export const RENDER_PERCENT_LIMIT = 60

export interface GpuExportProgress {
  stage: 'render' | 'save' | 'encode' | 'cleanup' | 'error'
  percent: number
  message: string
  frame?: number
  frames?: number
  fps?: number
  etaSeconds?: number | null
  chunk?: number
  chunks?: number
}

export interface GpuExportDone {
  path: string
  encoder: string
  codec: string
  backend: 'gpu'
  frames: number
  fps: number
  [key: string]: unknown
}

export interface GpuExportDeps {
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>
  startTask?: typeof startKaraokeTask
  render?: typeof renderFrameRange
  detectBackend?: typeof detectRenderBackend
}

export interface GpuExportOptions {
  track: KTrack
  style: KStyle
  background: KBackground
  times: number[]
  width: number
  height: number
  fps: number
  /** 落盘目录使用的任务标识，前端生成；worker 的 taskId 由 api.ts 另行生成。 */
  taskId: string
  outDir: string
  /** 输出文件名（含 .mp4）；留空由 worker 用默认名 */
  fileName?: string
  encoder: string
  codec: string
  crf: number
  preset: string
  audioPath?: string
  keepFrames?: boolean
  signal?: AbortSignal
  onTask?: (task: KaraokeTask) => void
  deps?: GpuExportDeps
}

/** 只保留安全字符，避免目录名注入或跨平台非法字符；与后端目录规则保持一致。 */
export function safeTaskId(taskId: unknown): string {
  const cleaned = String(taskId ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 96)
  return !cleaned || cleaned === '.' || cleaned === '..' ? 'task' : cleaned
}

/** 固定 6 位编号，和后端 frame_%06d.png 的读取规则一致。 */
export function frameFileName(index: number): string {
  const n = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0
  return `frame_${String(n).padStart(6, '0')}.png`
}

/** 返回相对帧目录；后端以 temp_dir 为根解析成绝对路径。 */
export function frameDirName(taskId: unknown): string {
  return `karaoke_frames/${safeTaskId(taskId)}`
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const list = Array.isArray(items) ? items : []
  const batch = Number.isFinite(size) ? Math.floor(size) : 0
  if (batch <= 0 || list.length === 0) return []
  const result: T[][] = []
  for (let i = 0; i < list.length; i += batch) result.push(list.slice(i, i + batch) as T[])
  return result
}

/** Blob → 不含 data URL 前缀的 base64 PNG。 */
export async function blobToBase64(blob: Blob): Promise<string> {
  if (!blob || typeof (blob as Blob & { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer !== 'function') {
    throw new Error('帧数据缺少 arrayBuffer，无法转换为 base64')
  }
  const buffer = await blob.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  if (typeof btoa === 'function') return btoa(binary)
  throw new Error('当前环境缺少 base64 编码能力，无法保存 GPU 帧')
}

/** 渲染阶段 0..60。 */
export function mapRenderProgress(done: number, total: number): number {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return 0
  return Math.max(0, Math.min(RENDER_PERCENT_LIMIT, Math.round((done / total) * RENDER_PERCENT_LIMIT)))
}

/** worker 编码阶段 0..100 → 总体 60..100。 */
export function mapEncodeProgress(percent: number): number {
  const value = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0
  return RENDER_PERCENT_LIMIT + Math.round(value) * (100 - RENDER_PERCENT_LIMIT) / 100
}

function numberOr(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function payloadMessage(event: KaraokeEvent): string {
  return String(event.payload?.message ?? event.payload?.error ?? '')
}

function base64FromDataUrl(dataUrl: string): string {
  const match = /^data:[^,]*,base64,([\s\S]*)$/i.exec(dataUrl)
  if (!match) throw new Error('帧 data URL 不是 base64 格式，无法保存')
  return match[1]
}

async function frameToBase64(
  frame: GpuRenderResult,
  encodeBlob: (blob: Blob) => Promise<string>,
  index: number,
): Promise<string> {
  if (frame?.blob) {
    try {
      return await encodeBlob(frame.blob)
    } catch (error) {
      throw new Error(`第 ${index + 1} 帧转 base64 失败：${String(error)}`)
    }
  }
  if (typeof frame?.dataUrl === 'string' && frame.dataUrl) return base64FromDataUrl(frame.dataUrl)
  throw new Error(`第 ${index + 1} 帧既没有 Blob 也没有 data URL，无法保存`)
}

async function defaultInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return await invoke<T>(command, args)
}

function abortError(): Error {
  return new Error('GPU 导出已停止')
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

/**
 * 完整 GPU 导出：渲染 → 批量落盘 → worker 编码 → 清理临时帧。
 * 任何 deps 均可注入；默认实现才访问 Tauri / worker，测试不会真的调用原生层。
 */
export async function exportWithGpu(
  options: GpuExportOptions,
  onProgress: (progress: GpuExportProgress) => void,
): Promise<GpuExportDone> {
  const deps = options.deps ?? {}
  const invoke = deps.invoke ?? defaultInvoke
  const startTask = deps.startTask ?? startKaraokeTask
  const render = deps.render ?? renderFrameRange
  const detectBackend = deps.detectBackend ?? detectRenderBackend
  const frameTaskId = safeTaskId(options.taskId)
  const framesDir = frameDirName(frameTaskId)
  const total = Array.isArray(options.times) ? options.times.length : 0
  const times = Array.isArray(options.times) ? options.times : []
  let task: KaraokeTask | null = null
  let settled = false
  let resolveDone: ((value: GpuExportDone) => void) | null = null
  let rejectDone: ((error: unknown) => void) | null = null
  let onAbort: (() => void) | null = null

  const completion = new Promise<GpuExportDone>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  const emit = (progress: GpuExportProgress): void => onProgress(progress)

  throwIfAborted(options.signal)
  if (total === 0) throw new Error('没有可导出的帧，请检查歌词时间轴与导出范围')

  try {
    const backend = detectBackend().backend
    emit({ stage: 'render', percent: 0, message: `开始 GPU 渲染（${total} 帧）`, frames: total })
    const rendered = await render(
      options.track,
      options.style,
      options.background,
      times,
      options.width,
      options.height,
      backend,
    )
    throwIfAborted(options.signal)
    if (rendered.backend !== 'gpu') throw new Error('GPU 渲染不可用，已停止导出，请重试或改用 libass 渲染')
    if (!Array.isArray(rendered.frames) || rendered.frames.length !== total) {
      throw new Error(`GPU 渲染帧数不一致：期望 ${total} 帧，实际 ${rendered.frames?.length ?? 0} 帧`)
    }

    const base64Frames: string[] = []
    for (let i = 0; i < rendered.frames.length; i += 1) {
      throwIfAborted(options.signal)
      base64Frames.push(await frameToBase64(rendered.frames[i], blobToBase64, i))
      emit({
        stage: 'render',
        percent: mapRenderProgress(i + 1, total),
        message: `GPU 渲染 ${i + 1}/${total} 帧`,
        frame: i + 1,
        frames: total,
      })
    }

    const batches = chunk(base64Frames, GPU_FRAME_BATCH_SIZE)
    for (let i = 0; i < batches.length; i += 1) {
      throwIfAborted(options.signal)
      const startIndex = i * GPU_FRAME_BATCH_SIZE
      const saved = numberOr(await invoke('save_karaoke_frames', {
        taskId: frameTaskId,
        startIndex,
        frames: batches[i],
      }), batches[i].length)
      if (saved !== batches[i].length) {
        throw new Error(`帧落盘数量不一致：第 ${startIndex} 批期望 ${batches[i].length} 帧，实际 ${saved} 帧`)
      }
      emit({
        stage: 'save',
        percent: RENDER_PERCENT_LIMIT,
        message: `已保存帧 ${Math.min(startIndex + batches[i].length, total)}/${total}`,
        frame: Math.min(startIndex + batches[i].length, total),
        frames: total,
      })
    }

    throwIfAborted(options.signal)
    const payload: Record<string, unknown> = {
      taskId: frameTaskId,
      framesTaskId: frameTaskId,
      framesDir,
      frameDirName: framesDir,
      fps: options.fps,
      outDir: options.outDir,
      encoder: options.encoder,
      codec: options.codec,
      crf: options.crf,
      preset: options.preset,
      keepFrames: options.keepFrames === true,
    }
    if (options.audioPath) payload.audioPath = options.audioPath
    if (options.fileName) payload.fileName = options.fileName

    const handleEvent = (event: KaraokeEvent): void => {
      if (settled) return
      const text = payloadMessage(event)
      if (event.type === 'task_stage') {
        emit({ stage: 'encode', percent: RENDER_PERCENT_LIMIT, message: text || '正在编码…' })
      } else if (event.type === 'task_progress') {
        const data = event.payload ?? {}
        emit({
          stage: 'encode',
          percent: mapEncodeProgress(numberOr(data.percent)),
          message: text || '正在编码…',
          frame: numberOr(data.frame),
          frames: numberOr(data.frames),
          fps: numberOr(data.fps),
          etaSeconds: data.etaSeconds === null || data.etaSeconds === undefined
            ? null
            : numberOr(data.etaSeconds, NaN),
          chunk: numberOr(data.chunk),
          chunks: numberOr(data.chunks),
        })
      } else if (event.type === 'task_done') {
        const data = event.payload ?? {}
        const path = String(data.path ?? '')
        if (!path) {
          settled = true
          rejectDone?.(new Error('GPU 编码完成但未返回文件路径'))
          return
        }
        settled = true
        emit({ stage: 'encode', percent: 100, message: 'GPU 编码完成', frames: total })
        resolveDone?.({
          ...data,
          path,
          encoder: String(data.encoder ?? options.encoder),
          codec: String(data.codec ?? options.codec),
          backend: 'gpu',
          frames: numberOr(data.frames, total),
          fps: numberOr(data.fps, options.fps),
        })
      } else if (event.type === 'error') {
        settled = true
        rejectDone?.(new Error(text || 'GPU 编码失败'))
      }
    }

    onAbort = () => {
      if (settled) return
      settled = true
      if (task) {
        task.stop()
        void invoke('cancel_task', { taskId: task.taskId }).catch(() => { /* 忽略取消失败 */ })
      }
      emit({ stage: 'error', percent: RENDER_PERCENT_LIMIT, message: 'GPU 导出已停止' })
      rejectDone?.(abortError())
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted) {
      onAbort()
    }

    task = await startTask('subtitle_export_gpu', payload, handleEvent)
    options.onTask?.(task)
    return await completion
  } catch (error) {
    emit({
      stage: 'error',
      percent: RENDER_PERCENT_LIMIT,
      message: `GPU 导出失败：${String(error)}`,
    })
    throw error
  } finally {
    if (onAbort) options.signal?.removeEventListener('abort', onAbort)
    task?.stop()
    if (options.keepFrames !== true) {
      try {
        await invoke('delete_karaoke_frames', { taskId: frameTaskId })
      } catch (error) {
        emit({
          stage: 'cleanup',
          percent: RENDER_PERCENT_LIMIT,
          message: `临时帧清理失败：${String(error)}`,
        })
      }
    }
  }
}
