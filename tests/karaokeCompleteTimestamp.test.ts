import assert from 'node:assert/strict'
import test from 'node:test'
import {
  charTypeKeys, completeTimestamps, DEFAULT_COMPLETE_OPTIONS, separateSymbolTimestamps,
} from '../src/features/karaoke/engine/timingTools.ts'
import { cloneTrack, parseLrc } from '../src/features/karaoke/engine/timing.ts'

function makeTrack() {
  const track = cloneTrack(parseLrc('[00:01.00]一二三\n[00:04.00]四'))
  track.lines[0].chars[0].start = 1000
  track.lines[0].chars[1].start = 0
  track.lines[0].chars[2].start = 0
  return track
}

test('字符类型分类覆盖参考项目选项', () => {
  assert.ok(charTypeKeys('漢').includes('kanji'))
  assert.ok(charTypeKeys('あ').includes('hiragana'))
  assert.ok(charTypeKeys('ッ').includes('sokuon'))
  assert.ok(charTypeKeys('ん').includes('chon'))
  assert.ok(charTypeKeys('ㅎ').length === 0)
})

test('按字符类型插值补全未打轴的字', () => {
  const track = makeTrack()
  const result = completeTimestamps(track, { ...DEFAULT_COMPLETE_OPTIONS, scopeTypes: ['kanji'] })
  assert.equal(result.filled, 2)
  const starts = result.track.lines[0].chars.map(char => char.start)
  assert.equal(starts[0], 1000)
  assert.ok(starts[1] > starts[0])
  assert.ok(starts[2] > starts[1])
  assert.ok(starts[2] < 4000)
})

test('分离符号支持前补偿与强制复制', () => {
  const track = cloneTrack(parseLrc('[00:01.00]一，二'))
  const normal = separateSymbolTimestamps(track, { preCompMs: 100, postCompMs: 0, forceCopy: false })
  assert.equal(normal.track.lines[0].chars[1].pause, true)
  assert.equal(normal.track.lines[0].chars[1].start, track.lines[0].chars[0].end - 100)
  const force = separateSymbolTimestamps(track, { preCompMs: 100, postCompMs: 0, forceCopy: true, symbols: '，' })
  assert.equal(force.track.lines[0].chars[1].start, normal.track.lines[0].chars[1].start)
})

test('排除连词时不补被连词的字', () => {
  const track = makeTrack()
  track.lines[0].chars[1].wordJoin = true
  const result = completeTimestamps(track, {
    ...DEFAULT_COMPLETE_OPTIONS,
    scopeTypes: ['kanji'],
    excludeLinked: true,
  })
  assert.equal(result.filled, 0)
})
