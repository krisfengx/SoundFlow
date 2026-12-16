import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'

import {
  detectRenderBackend,
  disposeRenderBackend,
  renderFrameRange,
  renderFrameWithBackend,
} from '../src/features/karaoke/engine/gpuRenderer.ts'
import {
  DEFAULT_ROLES,
  DEFAULT_STYLE,
  type KFrame,
  type KTrack,
} from '../src/features/karaoke/engine/types.ts'

const previousOffscreen = (globalThis as any).OffscreenCanvas

function clearOffscreen(): void {
  delete (globalThis as any).OffscreenCanvas
}

function restoreOffscreen(): void {
  if (previousOffscreen === undefined) clearOffscreen()
  else (globalThis as any).OffscreenCanvas = previousOffscreen
}

afterEach(() => {
  disposeRenderBackend()
  restoreOffscreen()
})

function fakeCtx() {
  const calls: string[] = []
  const target: any = { globalAlpha: 1, calls }
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'calls') return calls
      if (prop in obj) return obj[prop]
      return (...args: unknown[]) => {
        calls.push(String(prop))
        if (prop === 'createLinearGradient') {
          return { addColorStop: () => { calls.push('addColorStop') } }
        }
        return undefined
      }
    },
    set(obj, prop, value) {
      obj[prop] = value
      return true
    },
  })
}

function fakeCanvas(context: any = fakeCtx()) {
  const canvas: any = {
    width: 0,
    height: 0,
    calls: [] as string[],
    context,
    getContext(kind: string) {
      canvas.calls.push(`getContext:${kind}`)
      return kind === '2d' ? context : null
    },
    toDataURL(type = 'image/png') {
      canvas.calls.push(`toDataURL:${type}`)
      return 'data:image/png;base64,AAAA'
    },
  }
  return canvas
}

function makeTrack(): KTrack {
  return {
    id: 'track-1',
    name: '测试轨道',
    roles: DEFAULT_ROLES.map(role => ({ ...role })),
    lines: [
      {
        id: 'l1',
        page: 1,
        row: 0,
        start: 1000,
        end: 3000,
        chars: [
          { char: '你', start: 1000, end: 1500, role: 'T1' },
          { char: '好', start: 1500, end: 2000, role: 'T1' },
        ],
      },
    ],
  }
}

function makeFrame(overrides: Partial<KFrame> = {}): KFrame {
  return {
    timeMs: 1250,
    track: makeTrack(),
    style: { ...DEFAULT_STYLE },
    background: { type: 'color', value: '#101014' },
    width: 640,
    height: 360,
    ...overrides,
  }
}

interface MockState {
  instances: any[]
  convertCalls: any[]
  contextFactory: () => any
}

function installOffscreen(contextFactory: () => any = fakeCtx): MockState {
  const state: MockState = { instances: [], convertCalls: [], contextFactory }
  class MockOffscreenCanvas {
    width: number
    height: number
    ctx: any
    blob: any
    constructor(width: number, height: number) {
      this.width = width
      this.height = height
      this.ctx = contextFactory()
      this.blob = { type: 'image/png', size: 16 } as Blob
      state.instances.push(this)
    }
    getContext(kind: string) {
      return kind === '2d' ? this.ctx : null
    }
    async convertToBlob(options: any) {
      state.convertCalls.push(options)
      return this.blob
    }
  }
  ;(globalThis as any).OffscreenCanvas = MockOffscreenCanvas
  return state
}

test('无 DOM 时探测回退 CPU 且原因可读', () => {
  clearOffscreen()
  disposeRenderBackend()
  const info = detectRenderBackend()
  assert.equal(info.backend, 'cpu')
  assert.equal(info.offscreen, false)
  assert.match(info.reason, /OffscreenCanvas/)
  assert.match(info.reason, /回/)
})

test('显式 CPU 强制走 drawFrame + toDataURL 路径', async () => {
  clearOffscreen()
  disposeRenderBackend()
  const ctx = fakeCtx()
  const canvas = fakeCanvas(ctx)
  const result = await renderFrameWithBackend(canvas, makeFrame(), 'cpu')
  assert.equal(result.backend, 'cpu')
  assert.equal(result.width, 640)
  assert.equal(result.height, 360)
  assert.equal(result.dataUrl, 'data:image/png;base64,AAAA')
  assert.equal(result.blob, undefined)
  assert.ok(canvas.calls.includes('toDataURL:image/png'))
  assert.ok(ctx.calls.includes('fillText'), '应调用现有 drawFrame 绘制文字')
})

test('OffscreenCanvas mock 时探测为 GPU', () => {
  installOffscreen()
  disposeRenderBackend()
  const info = detectRenderBackend()
  assert.equal(info.backend, 'gpu')
  assert.equal(info.offscreen, true)
  assert.match(info.reason, /Skia/)
})

test('convertToBlob 路径返回 PNG Blob', async () => {
  const state = installOffscreen()
  disposeRenderBackend()
  const canvas = fakeCanvas()
  const result = await renderFrameWithBackend(canvas, makeFrame(), 'gpu')
  assert.equal(result.backend, 'gpu')
  assert.equal(result.width, 640)
  assert.equal(result.height, 360)
  assert.equal(result.dataUrl, undefined)
  assert.equal(result.blob, state.instances[0].blob)
  assert.deepEqual(state.convertCalls, [{ type: 'image/png' }])
  assert.ok(state.instances[0].ctx.calls.includes('fillText'))
})

test('GPU 上下文为 null 时抛出可展示错误', async () => {
  installOffscreen(() => null)
  disposeRenderBackend()
  await assert.rejects(
    renderFrameWithBackend(fakeCanvas(), makeFrame(), 'gpu'),
    /GPU 渲染失败：OffscreenCanvas 2D 上下文为空/,
  )
})

test('CPU 上下文为 null 时不静默返回空', async () => {
  clearOffscreen()
  disposeRenderBackend()
  const canvas = fakeCanvas(null)
  await assert.rejects(
    renderFrameWithBackend(canvas, makeFrame(), 'cpu'),
    /导出为空/,
  )
})

test('renderFrameRange 帧数与输入时间数一致', async () => {
  const state = installOffscreen()
  disposeRenderBackend()
  const times = [1000, 1100, 1200, 1300]
  const result = await renderFrameRange(makeTrack(), { ...DEFAULT_STYLE }, { type: 'color', value: '#000000' }, times, 320, 180, 'gpu')
  assert.equal(result.backend, 'gpu')
  assert.equal(result.frames.length, times.length)
  assert.ok(result.frames.every(frame => frame.width === 320 && frame.height === 180 && frame.blob))
  assert.equal(state.convertCalls.length, times.length)
})

test('探测结果被缓存且 dispose 后可重置', () => {
  installOffscreen()
  disposeRenderBackend()
  const first = detectRenderBackend()
  assert.strictEqual(detectRenderBackend(), first)
  disposeRenderBackend()
  assert.notStrictEqual(detectRenderBackend(), first)
})
