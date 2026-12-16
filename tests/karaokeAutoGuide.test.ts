import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyGuideCandidates, DEFAULT_GUIDE_PARAMS, guideTimes, preflightCandidate, scanGuideCandidates,
} from '../src/features/karaoke/engine/autoGuide.ts'
import { cloneTrack, parseLrc } from '../src/features/karaoke/engine/timing.ts'

function makeTrack() {
  const track = parseLrc([
    '[00:01.00]一二',
    '[00:10.00]三四',
  ].join('\n'))
  track.lines[0].chars[0].needsGuide = true
  track.lines[0].chars[0].end = 1000
  track.lines[0].chars[1].sentenceEnd = true
  // LRC 解析会把行尾延到下一行起点，这里按打轴后的真实边界缩短。
  track.lines[0].chars[1].start = 2000
  track.lines[0].chars[1].end = 2000
  track.lines[0].end = 2000
  return cloneTrack(track)
}

test('扫描演唱入口、句尾间隔与待补导唱', () => {
  const candidates = scanGuideCandidates(makeTrack(), 3000)
  assert.equal(candidates.length, 2)
  assert.equal(candidates[0].key, '0:0')
  assert.equal(candidates[0].forcedByTodo, true)
  assert.equal(candidates[1].key, '1:0')
  assert.equal(candidates[1].leftMs, 2001)
})

test('导唱时刻独立取整并支持反向/节拍', () => {
  assert.deepEqual(guideTimes(2000, 2, 500, false, null).timesMs, [1000, 1500])
  assert.deepEqual(guideTimes(2000, 2, 500, true, null).timesMs, [1500, 1000])
  assert.equal(guideTimes(2000, 2, 500, true, null).endTs, 500)
  assert.deepEqual(guideTimes(2000, 2, 0, false, 120).timesMs, [1000, 1500])
})

test('预检填满空隙与非法参数', () => {
  const candidate = scanGuideCandidates(makeTrack(), 3000)[0]
  const fill = preflightCandidate({ ...candidate, leftMs: candidate.targetMs }, { ...DEFAULT_GUIDE_PARAMS, fillGap: true })
  assert.equal(fill.executable, false)
  assert.equal(fill.reason, 'invalid_gap')
  assert.equal(preflightCandidate(candidate, { ...DEFAULT_GUIDE_PARAMS, symbol: '' }).reason, 'empty_symbol')
  assert.equal(preflightCandidate(candidate, { ...DEFAULT_GUIDE_PARAMS, bpm: 0 }).reason, 'invalid_bpm')
})

test('批量插入导唱、替换已有导唱并清除待补标记', () => {
  const track = makeTrack()
  const candidate = scanGuideCandidates(track, 3000)[0]
  const result = applyGuideCandidates(track, [{
    candidate,
    params: { ...DEFAULT_GUIDE_PARAMS, count: 2, durationMs: 250 },
  }])
  assert.equal(result.inserted, 1)
  assert.equal(result.insertedChars, 2)
  assert.equal(result.clearedTodos, 1)
  const chars = result.track.lines[0].chars
  assert.equal(chars.map(char => char.char).join(''), '●●一二')
  assert.equal(chars[0].start, 500)
  assert.equal(chars[1].start, 750)
  assert.equal(chars[2].needsGuide, undefined)
})
