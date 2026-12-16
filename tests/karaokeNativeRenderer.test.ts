import assert from 'node:assert/strict'
import test from 'node:test'

import type { KaraokeEvent } from '../src/features/karaoke/api.ts'
import {
  base64ToBlob,
  base64ToDataUrl,
  detectNativeRenderer,
  mapNativeProgress,
  NATIVE_ACTION,
  normalizeNativePayload,
  renderWithNativeRenderer,
} from '../src/features/karaoke/engine/nativeRenderer.ts'
import type { NativeRenderPayload } from '../src/features/karaoke/engine/nativeRenderer.ts'
import { DEFAULT_ROLES, DEFAULT_STYLE, type KTrack } from '../src/features/karaoke/engine/types.ts'

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function makeTrack(): KTrack {
  return {
    id: 'track',
    name: '测试',
    roles: DEFAULT_ROLES.map(role => ({ ...role })),
    lines: [{
      id: 'l1', page: 1, row: 0, start: 0, end: 2000,
      chars: [{ char: 'A', start: 0, end: 2000, role: 'T1' }],
    }],
  }
}

function makePayload(overrides: Partial<NativeRenderPayload> = {}): NativeRenderPayload {
  return {
    track: makeTrack(),
    style: { ...DEFAULT_STYLE },
    times: [0, 1000],
    width: 320,
    height: 180,
    fontPath: 'C:/fonts/NotoMono-Regular.ttf',
    outDir: 'data/temp/karaoke_frames/task',
    taskId: 'task-1',
    ...overrides,
  }
}

interface FakeTaskState {
  action: string
  payload: Record<string, unknown>
  events: KaraokeEvent[]
  calls: string[]
}

function fakeStart(events: KaraokeEvent[], state: FakeTaskState) {
  return async (action: string, payload: Record<string, unknown>, handler: (event: KaraokeEvent) => void) => {
    state.action = action
    state.payload = payload
    for (const event of events) handler(event)
    return { taskId: 'fake-task', stop: () => state.calls.push('stop') }
  }
}

function newState(events: KaraokeEvent[] = []): FakeTaskState {
  return { action: '', payload: {}, events, calls: [] }
}

test('本地标记可直接决定探测结果，不启动 worker 任务', async () => {
  const state = newState()
  const enabled = await detectNativeRenderer({ marker: () => true, startTask: fakeStart([], state) as any })
  assert.equal(enabled.available, true)
  assert.equal(enabled.backend, 'skia-native')
  assert.equal(enabled.api, 'raster')
  assert.equal(enabled.hardware, false)
  const disabled = await detectNativeRenderer({ marker: () => false, startTask: fakeStart([], state) as any })
  assert.equal(disabled.available, false)
  assert.equal(state.action, '', '有本地标记时不应调用 worker')
})

test('worker probe 成功时确认后端为 CPU Raster', async () => {
  const state = newState([{ type: 'task_done', payload: { backend: 'skia-native', available: true } }])
  const info = await detectNativeRenderer({ marker: () => undefined, startTask: fakeStart(state.events, state) as any })
  assert.equal(info.available, true)
  assert.match(info.reason, /CPU Raster/)
  assert.equal(state.action, NATIVE_ACTION)
  assert.equal(state.payload.probe, true)
  assert.deepEqual(state.calls, ['stop'])
})

test('worker 探测报错时返回不可用及可读原因', async () => {
  const state = newState([{ type: 'error', payload: { error: '侧车未构建' } }])
  const info = await detectNativeRenderer({ marker: () => undefined, startTask: fakeStart(state.events, state) as any })
  assert.equal(info.available, false)
  assert.match(info.reason, /侧车未构建/)
  assert.equal(info.backend, 'skia-native')
})

test('进度映射与 payload 校验为纯函数', () => {
  assert.equal(mapNativeProgress(1, 4), 25)
  assert.equal(mapNativeProgress(9, 4), 100)
  assert.equal(mapNativeProgress(NaN, 4), 0)
  assert.equal(mapNativeProgress(1, 0), 0)
  assert.throws(() => normalizeNativePayload(makePayload({ times: [] })), /times/)
  assert.throws(() => normalizeNativePayload(makePayload({ width: 0 })), /宽高/)
  assert.throws(() => normalizeNativePayload(makePayload({ fontPath: undefined, fontBase64: undefined })), /fontPath/)
  const normalized = normalizeNativePayload(makePayload())
  assert.deepEqual(normalized.times, [0, 1000])
})

test('渲染逐帧进度并对齐 gpuRenderer 的 Blob/dataUrl 输出形态', async () => {
  const events: KaraokeEvent[] = [
    { type: 'task_progress', payload: { frame: 1, frames: 2, message: '渲染中' } },
    { type: 'task_progress', payload: { frame: 2, frames: 2, message: '即将完成' } },
    {
      type: 'task_done',
      payload: {
        backend: 'skia-native',
        frames: ['data/temp/frame_000000.png', { path: 'data/temp/frame_000001.png', base64: PNG_BASE64 }],
        base64Frames: [PNG_BASE64],
      },
    },
  ]
  const state = newState(events)
  const progress: number[] = []
  const result = await renderWithNativeRenderer(makePayload(), value => progress.push(value.percent), {
    startTask: fakeStart(events, state) as any,
  })
  assert.equal(state.action, NATIVE_ACTION)
  assert.equal(state.payload.width, 320)
  assert.deepEqual(progress, [0, 50, 100, 100])
  assert.equal(result.backend, 'skia-native')
  assert.equal(result.frames.length, 2)
  assert.equal(result.frames[0].path, 'data/temp/frame_000000.png')
  assert.equal(result.frames[0].dataUrl, base64ToDataUrl(PNG_BASE64))
  assert.ok(result.frames[0].blob)
  assert.equal(result.frames[1].blob?.type, 'image/png')
  assert.deepEqual(state.calls, ['stop'])
})

test('worker 错误事件转为中文可展示错误', async () => {
  const events: KaraokeEvent[] = [{ type: 'error', payload: { error: 'configure requires font_path' } }]
  const state = newState(events)
  await assert.rejects(
    renderWithNativeRenderer(makePayload(), () => undefined, { startTask: fakeStart(events, state) as any }),
    /原生 Skia 渲染失败：configure requires font_path/,
  )
  assert.deepEqual(state.calls, ['stop'])
})

test('帧数不一致时不静默返回', async () => {
  const events: KaraokeEvent[] = [{ type: 'task_done', payload: { backend: 'skia-native', frames: ['only-one.png'] } }]
  const state = newState(events)
  await assert.rejects(
    renderWithNativeRenderer(makePayload(), () => undefined, { startTask: fakeStart(events, state) as any }),
    /帧数不一致：期望 2 帧，实际 1 帧/,
  )
})

test('非法 base64 不生成 Blob', () => {
  assert.equal(base64ToBlob('not-base64!!'), undefined)
  assert.equal(base64ToDataUrl(''), undefined)
})
