import assert from 'node:assert/strict'
import test from 'node:test'

import {
  gradientStops,
  hexToRgba,
  mixColor,
  roleColors,
} from '../src/features/karaoke/engine/palette.ts'
import {
  collectFrameTimes,
  computeCharProgress,
  drawFrame,
  layoutFrame,
  projectStyleFromRole,
  renderFrameToDataUrl,
} from '../src/features/karaoke/engine/render.ts'
import {
  DEFAULT_ROLES,
  DEFAULT_STYLE,
  type KChar,
  type KFrame,
  type KTrack,
} from '../src/features/karaoke/engine/types.ts'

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
          { char: '你', start: 1000, end: 1500, role: 'T1', ruby: 'nǐ' },
          { char: '好', start: 1500, end: 2000, role: 'T1' },
          { char: '!', start: 2000, end: 3000, role: 'T2', guide: 'note' },
        ],
      },
      {
        id: 'l2',
        page: 1,
        row: 1,
        start: 3100,
        end: 4500,
        chars: [
          { char: '世', start: 3100, end: 3800, role: 'T2' },
          { char: '界', start: 3800, end: 4500, role: 'T2' },
        ],
      },
      {
        id: 'l3',
        page: 2,
        row: 0,
        start: 4600,
        end: 6000,
        chars: [{ char: '页', start: 4600, end: 6000, role: 'T1' }],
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
    width: 1280,
    height: 720,
    ...overrides,
  }
}

function fakeCtx() {
  const calls: string[] = []
  const arcs: number[][] = []
  const ctx: any = {
    globalAlpha: 1,
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    lineJoin: 'miter',
    miterLimit: 10,
    shadowColor: '',
    shadowBlur: 0,
    textAlign: 'start',
    textBaseline: 'alphabetic',
    save() { calls.push('save') },
    restore() { calls.push('restore') },
    beginPath() { calls.push('beginPath') },
    rect() { calls.push('rect') },
    arc(x: number, y: number, r: number) { calls.push('arc'); arcs.push([x, y, r]) },
    clip() { calls.push('clip') },
    fill() { calls.push('fill') },
    fillRect() { calls.push('fillRect') },
    clearRect() { calls.push('clearRect') },
    strokeText() { calls.push('strokeText') },
    fillText() { calls.push('fillText') },
    createLinearGradient() { return { addColorStop() {} } },
    createPattern() { return null },
  }
  return { ctx, calls, arcs }
}

test('computeCharProgress handles sweep, instant, none and boundary times', () => {
  const char: KChar = { char: 'a', start: 100, end: 300 }
  assert.equal(computeCharProgress(char, 50, 'sweep'), 0)
  assert.equal(computeCharProgress(char, 100, 'sweep'), 0)
  assert.equal(computeCharProgress(char, 200, 'sweep'), 0.5)
  assert.equal(computeCharProgress(char, 300, 'sweep'), 1)
  assert.equal(computeCharProgress(char, 9999, 'sweep'), 1)
  assert.equal(computeCharProgress(char, 99, 'instant'), 0)
  assert.equal(computeCharProgress(char, 100, 'instant'), 1)
  assert.equal(computeCharProgress(char, 299, 'none'), 0)
  assert.equal(computeCharProgress(char, 300, 'none'), 1)
  assert.equal(computeCharProgress({ ...char, end: 100 }, 100, 'sweep'), 1)
  assert.equal(computeCharProgress({ ...char, start: NaN, end: 300 }, 200, 'sweep'), 0)
})

test('layoutFrame keeps active page, marks next line preview and positions ruby', () => {
  const items = layoutFrame(makeFrame())
  const active = items.filter(item => item.lineId === 'l1')
  const preview = items.filter(item => item.lineId === 'l2')

  assert.equal(active.length, 3)
  assert.equal(active[0].progress, 0.5)
  assert.equal(active[0].isPreview, false)
  assert.equal(active[0].ruby, 'nǐ')
  assert.ok(active[0].rubyY < active[0].y)
  assert.equal(active[2].role?.id, 'T2')
  assert.ok(active[0].x < active[1].x)

  assert.equal(preview.length, 2)
  assert.ok(preview.every(item => item.isPreview && item.progress === 0))
  assert.ok(items.every(item => item.page === 1))
  assert.ok(!items.some(item => item.lineId === 'l3'))
})

test('layoutFrame supports RTL, vertical rows and empty/out-of-range tracks', () => {
  const rtlFrame = makeFrame({ style: { ...DEFAULT_STYLE, rtl: true } })
  const rtlItems = layoutFrame(rtlFrame).filter(item => item.lineId === 'l1')
  assert.ok(rtlItems[0].x > rtlItems[1].x)

  const verticalFrame = makeFrame({ style: { ...DEFAULT_STYLE, vertical: true } })
  const verticalItems = layoutFrame(verticalFrame)
  const row0 = verticalItems.filter(item => item.lineId === 'l1')
  const row1 = verticalItems.filter(item => item.lineId === 'l2')
  assert.ok(row0[0].y < row0[1].y)
  assert.ok(row0[0].x > row1[0].x)

  const emptyTrack = makeTrack()
  emptyTrack.lines = []
  assert.deepEqual(layoutFrame(makeFrame({ track: emptyTrack })), [])
  assert.ok(layoutFrame(makeFrame({ timeMs: 999999 })).every(item => item.progress === 1))
})

test('collectFrameTimes walks from first start to last end at the requested fps', () => {
  const times = collectFrameTimes(makeTrack(), 10)
  assert.equal(times[0], 1000)
  assert.equal(times[1], 1100)
  assert.equal(times.at(-1), 6000)
  assert.deepEqual(collectFrameTimes({ ...makeTrack(), lines: [] }, 30), [])
  assert.deepEqual(collectFrameTimes(makeTrack(), 0), [])
})

test('palette utilities are pure and prefer role overrides', () => {
  assert.equal(hexToRgba('#fff', 0.5), 'rgba(255, 255, 255, 0.5)')
  assert.equal(hexToRgba('#11223380', 1), 'rgba(17, 34, 51, 0.502)')
  assert.equal(mixColor('#000000', '#ffffff', 0.5), 'rgba(128, 128, 128, 1)')
  assert.equal(mixColor('#000', '#fff', 2), 'rgba(255, 255, 255, 1)')

  const style = { ...DEFAULT_STYLE }
  const colors = roleColors(DEFAULT_ROLES[1], style)
  assert.deepEqual(colors, {
    sung: '#ff8fb1',
    unsung: '#9a6075',
    outline: '#000000',
    ruby: '#ffd966',
  })
  assert.deepEqual(roleColors(undefined, style), {
    sung: style.primary,
    unsung: style.secondary,
    outline: style.outline,
    ruby: style.rubyColor,
  })
  assert.equal(gradientStops(style), null)
  assert.deepEqual(gradientStops({ ...style, gradient: ['#aabbcc', '#ddeeff'] }), ['#aabbcc', '#ddeeff'])

  const projected = projectStyleFromRole(style, DEFAULT_ROLES[1])
  assert.equal(projected.primary, '#ff8fb1')
  assert.equal(projected.secondary, '#9a6075')
  assert.equal(style.primary, '#ffffff')
})

test('drawFrame and renderFrameToDataUrl tolerate a recording fake context', () => {
  const { ctx, calls } = fakeCtx()
  assert.doesNotThrow(() => drawFrame(ctx as unknown as CanvasRenderingContext2D, makeFrame()))
  assert.ok(calls.includes('fillText'))
  assert.ok(calls.includes('strokeText'))

  const emptyTrack = makeTrack()
  emptyTrack.lines = []
  const empty = fakeCtx().ctx
  assert.doesNotThrow(() => drawFrame(empty as unknown as CanvasRenderingContext2D, makeFrame({ track: emptyTrack })))

  const canvasCtx = fakeCtx().ctx
  const canvas = {
    width: 0,
    height: 0,
    getContext() { return canvasCtx },
    toDataURL(type: string) { return type === 'image/png' ? 'data:image/png;base64,AA==' : '' },
  }
  assert.equal(renderFrameToDataUrl(canvas as unknown as HTMLCanvasElement, makeFrame()), 'data:image/png;base64,AA==')
  assert.equal(canvas.width, 1280)
  assert.equal(canvas.height, 720)
  assert.ok(canvasCtx.clearRect !== undefined)
})

test('particle and title effects stay off by default without extra draw calls', () => {
  const track = makeTrack()
  track.lines[0].effect = 'title'
  const { particles: _particles, titleEffect: _titleEffect, ...plainStyle } = { ...DEFAULT_STYLE }
  const offStyle = { ...DEFAULT_STYLE, particles: false, titleEffect: 'none' as const }
  const plain = fakeCtx()
  const off = fakeCtx()

  drawFrame(plain.ctx as unknown as CanvasRenderingContext2D, makeFrame({ track, style: plainStyle }))
  drawFrame(off.ctx as unknown as CanvasRenderingContext2D, makeFrame({ track, style: offStyle }))

  assert.deepEqual(off.calls, plain.calls)
  assert.deepEqual(off.arcs, [])
  assert.deepEqual(plain.arcs, [])
  assert.ok(!('particles' in DEFAULT_STYLE))
  assert.ok(!('titleEffect' in DEFAULT_STYLE))
})

test('particles are deterministic per frame and shift with timeMs', () => {
  const style = { ...DEFAULT_STYLE, particles: true }
  const first = fakeCtx()
  const repeat = fakeCtx()
  const later = fakeCtx()

  drawFrame(first.ctx as unknown as CanvasRenderingContext2D, makeFrame({ timeMs: 1250, style }))
  drawFrame(repeat.ctx as unknown as CanvasRenderingContext2D, makeFrame({ timeMs: 1250, style }))
  drawFrame(later.ctx as unknown as CanvasRenderingContext2D, makeFrame({ timeMs: 1770, style }))

  assert.ok(first.arcs.length > 0)
  assert.deepEqual(repeat.arcs, first.arcs)
  assert.notDeepEqual(later.arcs, first.arcs)
  assert.ok(first.arcs.some((point, index) => point[0] !== later.arcs[index]?.[0]))
})
