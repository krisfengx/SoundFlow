import assert from 'node:assert/strict'
import test from 'node:test'
import { nextPunchedStart, wipeGradient, wipeRatio } from '../src/features/karaoke/engine/lyricsWipe.ts'
import type { KChar } from '../src/features/karaoke/engine/types.ts'

const chars = (starts: number[]): KChar[] => starts.map(start => ({ char: '字', start, end: start + 200 }))

test('未打轴字不参与 wipe，已打轴字按时间线性推进', () => {
  assert.equal(wipeRatio(0, 1000, 500), 0)
  assert.equal(wipeRatio(1000, 2000, 900), 0)
  assert.equal(wipeRatio(1000, 2000, 1500), 0.5)
  assert.equal(wipeRatio(1000, 2000, 2000), 1)
  assert.equal(wipeRatio(1000, 2000, 3000), 1)
})

test('下一字起点决定 wipe 终点，没下一字回落到行尾', () => {
  assert.equal(nextPunchedStart(chars([1000, 0, 1600, 0]), 0, 3000), 1600)
  assert.equal(nextPunchedStart(chars([1000, 0]), 0, 2400), 2400)
})

test('渐变从行底色切到演唱者色', () => {
  assert.equal(wipeGradient('#ff6b81', '#9b9ba5', 0), '#9b9ba5')
  assert.equal(wipeGradient('#ff6b81', '#9b9ba5', 1), '#ff6b81')
  assert.match(wipeGradient('#ff6b81', '#9b9ba5', 0.25), /#ff6b81 0 25\.0%, #9b9ba5 25\.0% 100%/)
})
