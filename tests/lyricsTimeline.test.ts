import assert from 'node:assert/strict'
import test, { describe, it } from 'node:test'
import {
  MAX_PX_PER_SEC,
  MIN_LINE_MS,
  MIN_PX_PER_SEC,
  activeLineId,
  clampLine,
  moveLine,
  pxToSeconds,
  resizeLine,
  secondsToPx,
  snapMs,
  timelineWidthSeconds,
  zoomAround,
} from '../src/utils/lyricsTimeline.ts'

describe('snapMs', () => {
  it('rounds to the 10 ms grid and normalises negative zero', () => {
    assert.equal(snapMs(0), 0)
    assert.equal(snapMs(4), 0)
    assert.equal(snapMs(-4), 0)
    assert.equal(snapMs(5), 10)
    assert.equal(snapMs(14), 10)
    assert.equal(snapMs(16), 20)
    assert.equal(snapMs(-7), -10)
    assert.equal(snapMs(-5), 0)
    assert.equal(Object.is(snapMs(-5), -0), false)
  })

  it('supports a custom step and ignores bad input', () => {
    assert.equal(snapMs(24, 50), 0)
    assert.equal(snapMs(26, 50), 50)
    assert.equal(snapMs(-1, 0), -1)
    assert.equal(snapMs(Number.NaN), 0)
    assert.equal(snapMs(Number.POSITIVE_INFINITY), 0)
  })
})

describe('clampLine', () => {
  const durationMs = 5000

  it('pulls negative starts to zero and keeps the end', () => {
    assert.deepEqual(clampLine({ start: -50, end: 300 }, { durationMs }), { start: 0, end: 300 })
    assert.deepEqual(clampLine({ start: -100, end: -50 }, { durationMs }), { start: 0, end: 100 })
  })

  it('truncates an end past the audio', () => {
    assert.deepEqual(clampLine({ start: 4900, end: 6000 }, { durationMs }), { start: 4900, end: 5000 })
    assert.deepEqual(clampLine({ start: 6000, end: 7000 }, { durationMs }), { start: 4900, end: 5000 })
  })

  it('grows a too-short span to the minimum', () => {
    assert.deepEqual(clampLine({ start: 1000, end: 1050 }, { durationMs }), { start: 1000, end: 1100 })
    assert.equal(clampLine({ start: 1000, end: 1000 }, { durationMs }).end - 1000, MIN_LINE_MS)
  })

  it('handles audio shorter than one line', () => {
    assert.deepEqual(clampLine({ start: 0, end: 50 }, { durationMs: 50 }), { start: 0, end: 50 })
  })
})

describe('moveLine', () => {
  const durationMs = 5000

  it('slides without changing the duration', () => {
    assert.deepEqual(moveLine({ start: 1000, end: 2000 }, 350, durationMs), { start: 1350, end: 2350 })
    assert.deepEqual(moveLine({ start: 1000, end: 2000 }, -350, durationMs), { start: 650, end: 1650 })
  })

  it('stops at both ends', () => {
    assert.deepEqual(moveLine({ start: 1000, end: 2000 }, -5000, durationMs), { start: 0, end: 1000 })
    assert.deepEqual(moveLine({ start: 1000, end: 2000 }, 5000, durationMs), { start: 4000, end: 5000 })
  })

  it('snaps the delta to 10 ms', () => {
    assert.deepEqual(moveLine({ start: 1000, end: 2000 }, 13, durationMs), { start: 1010, end: 2010 })
  })
})

describe('resizeLine', () => {
  const durationMs = 5000

  it('keeps the end when the start is dragged past it', () => {
    assert.deepEqual(resizeLine({ start: 1000, end: 2000 }, 'start', 1950, durationMs), { start: 1900, end: 2000 })
    assert.deepEqual(resizeLine({ start: 1000, end: 2000 }, 'start', -50, durationMs), { start: 0, end: 2000 })
  })

  it('keeps the start when the end is dragged past it', () => {
    assert.deepEqual(resizeLine({ start: 1000, end: 2000 }, 'end', 950, durationMs), { start: 1000, end: 1100 })
    assert.deepEqual(resizeLine({ start: 1000, end: 2000 }, 'end', 9000, durationMs), { start: 1000, end: 5000 })
  })

  it('never leaves the audio and snaps the new edge', () => {
    assert.equal(resizeLine({ start: 1000, end: 2000 }, 'end', 1205, durationMs).end, 1210)
    assert.equal(resizeLine({ start: 0, end: 500 }, 'start', -200, durationMs).start, 0)
    assert.equal(resizeLine({ start: 4900, end: 5000 }, 'end', 8000, durationMs).end, 5000)
  })
})

describe('zoomAround', () => {
  it('keeps the time under the anchor fixed', () => {
    const before = { pxPerSec: 10, scrollLeft: 0, anchor: 100 }
    const after = zoomAround(before.pxPerSec, 20, before.anchor, before.scrollLeft)
    const timeBefore = (before.scrollLeft + before.anchor) / before.pxPerSec
    const timeAfter = (after.scrollLeft + before.anchor) / after.pxPerSec
    assert.equal(after.pxPerSec, 20)
    assert.equal(after.scrollLeft, 100)
    assert.ok(Math.abs(timeBefore - timeAfter) < 1e-9)
  })

  it('accounts for an already scrolled container', () => {
    const after = zoomAround(20, 40, 50, 500)
    assert.equal(after.pxPerSec, 40)
    assert.equal(after.scrollLeft, 1050)
    const before = (500 + 50) / 20
    const now = (after.scrollLeft + 50) / after.pxPerSec
    assert.ok(Math.abs(before - now) < 1e-9)
  })

  it('clamps the zoom range and never scrolls left of zero', () => {
    assert.equal(zoomAround(20, 10000, 10, 0).pxPerSec, MAX_PX_PER_SEC)
    assert.equal(zoomAround(20, 1, 10, 0).pxPerSec, MIN_PX_PER_SEC)
    assert.equal(zoomAround(20, 6, 100, 0).scrollLeft, 0)
  })
})

describe('time and pixel conversions', () => {
  it('round-trips seconds and pixels', () => {
    assert.equal(secondsToPx(10, 12), 120)
    assert.equal(pxToSeconds(120, 12), 10)
    assert.equal(timelineWidthSeconds(60, 10), 600)
  })

  it('degrades safely on a zero zoom or negative duration', () => {
    assert.equal(secondsToPx(10, 0), 0)
    assert.equal(pxToSeconds(10, 0), 0)
    assert.equal(timelineWidthSeconds(-10, 10), 0)
    assert.equal(timelineWidthSeconds(10, -10), 0)
  })
})

describe('activeLineId', () => {
  const lines = [
    { id: 'a', start: 0, end: 1000 },
    { id: 'b', start: 1000, end: 2000 },
  ]

  it('uses start <= t < end boundaries', () => {
    assert.equal(activeLineId(lines, -1), '')
    assert.equal(activeLineId(lines, 0), 'a')
    assert.equal(activeLineId(lines, 999), 'a')
    assert.equal(activeLineId(lines, 1000), 'b')
    assert.equal(activeLineId(lines, 1999), 'b')
    assert.equal(activeLineId(lines, 2000), '')
    assert.equal(activeLineId(lines, 5000), '')
  })

  it('returns an empty id for an empty list', () => {
    assert.equal(activeLineId([], 100), '')
  })
})
