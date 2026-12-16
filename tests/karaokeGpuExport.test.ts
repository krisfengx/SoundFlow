import assert from 'node:assert/strict'
import test from 'node:test'

import type { KaraokeEvent } from '../src/features/karaoke/api.ts'
import {
  blobToBase64,
  chunk,
  exportWithGpu,
  frameDirName,
  frameFileName,
  mapEncodeProgress,
  mapRenderProgress,
  safeTaskId,
  type GpuExportProgress,
} from '../src/features/karaoke/engine/gpuExport.ts'
import type { GpuRenderResult } from '../src/features/karaoke/engine/gpuRenderer.ts'
import { DEFAULT_STYLE, DEFAULT_ROLES, type KTrack } from '../src/features/karaoke/engine/types.ts'

function fakeBlob(bytes: number[]): Blob {
  const buffer = Uint8Array.from(bytes).buffer
  return { arrayBuffer: async () => buffer } as unknown as Blob
}

function makeTrack(): KTrack {
  return {
    id: 'track',
    name: '测试',
    roles: DEFAULT_ROLES.map(role => ({ ...role })),
    lines: [{
      id: 'l1', page: 1, row: 0, start: 0, end: 3000,
      chars: [{ char: '你', start: 0, end: 3000, role: 'T1' }],
    }],
  }
}

function makeOptions(count: number, overrides: Record<string, unknown> = {}) {
  return {
    track: makeTrack(),
    style: { ...DEFAULT_STYLE },
    background: { type: 'none' as const, value: '' },
    times: Array.from({ length: count }, (_, i) => i * 100),
    width: 640,
    height: 360,
    fps: 30,
    taskId: 'task/1',
    outDir: '/tmp/out',
    encoder: 'nvenc',
    codec: 'h264',
    crf: 18,
    preset: 'medium',
    ...overrides,
  }
}

function fakeRender(count: number) {
  return async (): Promise<{ frames: GpuRenderResult[]; backend: 'gpu' }> => ({
    frames: Array.from({ length: count }, (_, i): GpuRenderResult => ({
      blob: fakeBlob([i & 0xff]), backend: 'gpu', width: 640, height: 360,
    })),
    backend: 'gpu',
  })
}

test('safeTaskId 只保留安全字符并提供回退值', () => {
  assert.equal(safeTaskId('task/1 测试?'), 'task_1____')
  assert.equal(safeTaskId('run_2026.12-01'), 'run_2026.12-01')
  assert.equal(safeTaskId('..'), 'task')
  assert.equal(safeTaskId(''), 'task')
  assert.equal(safeTaskId(undefined), 'task')
  assert.equal(safeTaskId('a'.repeat(100)).length, 96)
  assert.equal(frameDirName('task/1'), 'karaoke_frames/task_1')
})

test('frameFileName 按 6 位补零', () => {
  assert.equal(frameFileName(0), 'frame_000000.png')
  assert.equal(frameFileName(7), 'frame_000007.png')
  assert.equal(frameFileName(123456), 'frame_123456.png')
  assert.equal(frameFileName(-1), 'frame_000000.png')
})

test('chunk 按批大小切分且拒绝无效批次', () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
  assert.deepEqual(chunk([1, 2, 3], 16), [[1, 2, 3]])
  assert.deepEqual(chunk([], 2), [])
  assert.deepEqual(chunk([1, 2], 0), [])
  assert.deepEqual(chunk([1, 2], -3), [])
})

test('blobToBase64 通过 fake Blob 输出纯 base64', async () => {
  assert.equal(await blobToBase64(fakeBlob([0, 255, 1])), 'AP8B')
  assert.equal(await blobToBase64(fakeBlob([])), '')
  await assert.rejects(() => blobToBase64({} as Blob), /arrayBuffer/)
})

test('进度映射把渲染压到 0..60，编码压缩到 60..100', () => {
  assert.equal(mapRenderProgress(0, 10), 0)
  assert.equal(mapRenderProgress(5, 10), 30)
  assert.equal(mapRenderProgress(10, 10), 60)
  assert.equal(mapRenderProgress(3, 0), 0)
  assert.equal(mapEncodeProgress(0), 60)
  assert.equal(mapEncodeProgress(50), 80)
  assert.equal(mapEncodeProgress(100), 100)
  assert.equal(mapEncodeProgress(150), 100)
  assert.ok(Number.isFinite(mapEncodeProgress(NaN)))
})

test('exportWithGpu 分批落盘、监听编码进度并在完成后清理临时帧', async () => {
  const invokeCalls: Array<{ command: string; args?: Record<string, unknown> }> = []
  const progress: GpuExportProgress[] = []
  let workerPayload: Record<string, unknown> | null = null
  let stopped = 0

  const result = await exportWithGpu(
    makeOptions(33, {
      deps: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          invokeCalls.push({ command, args })
          if (command === 'save_karaoke_frames') return (args?.frames as string[]).length
          return 1
        },
        render: fakeRender(33),
        detectBackend: () => ({ backend: 'gpu', reason: 'fake', offscreen: true }),
        startTask: async (action: string, payload: Record<string, unknown>, onEvent: (e: KaraokeEvent) => void) => {
          workerPayload = { action, ...payload }
          onEvent({ type: 'task_stage', payload: { message: '开始编码' } })
          onEvent({
            type: 'task_progress',
            payload: { percent: 50, message: '编码中', frame: 10, frames: 33, fps: 30, etaSeconds: 4, chunk: 1, chunks: 2 },
          })
          onEvent({
            type: 'task_done',
            payload: { path: '/tmp/out/a.mp4', encoder: 'nvenc', codec: 'h264', backend: 'gpu', frames: 33, fps: 30 },
          })
          return { taskId: 'worker-1', stop: () => { stopped += 1 } }
        },
      },
    }),
    p => progress.push(p),
  )

  const saves = invokeCalls.filter(call => call.command === 'save_karaoke_frames')
  assert.deepEqual(saves.map(call => call.args?.startIndex), [0, 16, 32])
  assert.deepEqual(saves.map(call => (call.args?.frames as string[]).length), [16, 16, 1])
  assert.ok(saves.every(call => (call.args?.frames as string[]).every(frame => !frame.startsWith('data:'))))
  assert.deepEqual((saves[0].args?.frames as string[])[0], 'AA==')

  assert.equal(workerPayload?.action, 'subtitle_export_gpu')
  assert.equal(workerPayload?.framesDir, 'karaoke_frames/task_1')
  assert.equal(workerPayload?.framesTaskId, 'task_1')
  assert.equal(workerPayload?.fps, 30)
  assert.equal(workerPayload?.encoder, 'nvenc')
  assert.equal(workerPayload?.keepFrames, false)

  const renderPercents = progress.filter(p => p.stage === 'render').map(p => p.percent)
  assert.equal(Math.max(...renderPercents), 60)
  assert.ok(progress.some(p => p.stage === 'encode' && p.percent === 80))
  assert.equal(progress.at(-1)?.percent, 100)
  assert.equal(result.path, '/tmp/out/a.mp4')
  assert.equal(result.backend, 'gpu')
  assert.equal(stopped, 1)
  assert.deepEqual(invokeCalls.at(-1)?.command, 'delete_karaoke_frames')
})

test('exportWithGpu 落盘失败时清理帧目录且不会启动 worker', async () => {
  const cleanupCalls: string[] = []
  const progress: GpuExportProgress[] = []
  let started = false

  await assert.rejects(
    () => exportWithGpu(
      makeOptions(2, {
        deps: {
          invoke: async (command: string, args?: Record<string, unknown>) => {
            if (command === 'save_karaoke_frames') throw new Error('落盘失败')
            if (command === 'delete_karaoke_frames') cleanupCalls.push(String(args?.taskId))
            return 0
          },
          render: fakeRender(2),
          detectBackend: () => ({ backend: 'gpu', reason: 'fake', offscreen: true }),
          startTask: async () => {
            started = true
            return { taskId: 'worker', stop: () => {} }
          },
        },
      }),
      p => progress.push(p),
    ),
    /落盘失败/,
  )

  assert.equal(started, false)
  assert.deepEqual(cleanupCalls, ['task_1'])
  assert.ok(progress.some(p => p.stage === 'error' && p.message.includes('落盘失败')))
})

test('keepFrames=true 时跳过临时帧清理', async () => {
  const cleanupCalls: string[] = []
  await exportWithGpu(
    makeOptions(1, {
      keepFrames: true,
      deps: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          if (command === 'delete_karaoke_frames') cleanupCalls.push(String(args?.taskId))
          return 1
        },
        render: fakeRender(1),
        detectBackend: () => ({ backend: 'gpu', reason: 'fake', offscreen: true }),
        startTask: async (_action: string, _payload: Record<string, unknown>, onEvent: (e: KaraokeEvent) => void) => {
          onEvent({
            type: 'task_done',
            payload: { path: '/tmp/out/keep.mp4', frames: 1, fps: 30 },
          })
          return { taskId: 'worker', stop: () => {} }
        },
      },
    }),
    () => {},
  )
  assert.deepEqual(cleanupCalls, [])
})
