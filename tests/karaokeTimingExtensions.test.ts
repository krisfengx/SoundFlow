import assert from 'node:assert/strict'
import test from 'node:test'
import { cloneTrack, makeEmptyTrack } from '../src/features/karaoke/engine/timing.ts'
import { toTtml } from '../src/features/karaoke/engine/timingExport.ts'

test('克隆保留检查点/句尾/连词/待补导唱，并排序去重检查点', () => {
  const track = makeEmptyTrack('t')
  track.lines.push({
    id: 'L1',
    start: 1000,
    end: 3000,
    page: 1,
    row: 0,
    chars: [{
      char: '字',
      start: 1000,
      end: 3000,
      checkpoints: [2400, 1600, 1600],
      sentenceEnd: true,
      wordJoin: true,
      needsGuide: true,
    }],
  })
  const copy = cloneTrack(track)
  const char = copy.lines[0].chars[0]
  assert.deepEqual(char.checkpoints, [1600, 2400])
  assert.equal(char.sentenceEnd, true)
  assert.equal(char.wordJoin, true)
  assert.equal(char.needsGuide, true)
})

test('普通字符不会凭空长出扩展字段', () => {
  const track = makeEmptyTrack('t')
  track.lines.push({
    id: 'L1', start: 0, end: 1000, page: 1, row: 0,
    chars: [{ char: 'a', start: 0, end: 1000 }],
  })
  const char = cloneTrack(track).lines[0].chars[0]
  assert.equal(char.checkpoints, undefined)
  assert.equal(char.sentenceEnd, undefined)
  assert.equal(char.wordJoin, undefined)
  assert.equal(char.needsGuide, undefined)
})
