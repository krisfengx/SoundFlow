import assert from 'node:assert/strict'
import test from 'node:test'
import { batchReplace } from '../src/features/karaoke/engine/timingTools.ts'
import { cloneTrack, parseLrc } from '../src/features/karaoke/engine/timing.ts'

function makeTrack() {
  return cloneTrack(parseLrc('[00:01.00]アイウ\n[00:05.00]アイ'))
}

test('等长批量替换保留时间戳并写入注音/节奏点', () => {
  const result = batchReplace(makeTrack(), 'アイ', 'あい', 'all', 0, [
    { ruby: 'a' },
    { ruby: 'i', checkpoints: [1200] },
  ])
  assert.equal(result.replaced, 2)
  const chars = result.track.lines[0].chars
  assert.equal(chars.map(char => char.char).join(''), 'あいウ')
  assert.equal(chars[0].ruby, 'a')
  assert.equal(chars[1].checkpoints?.[0], 1200)
  assert.ok(chars[0].start > 0)
})

test('不等长批量替换重排该词区间', () => {
  const result = batchReplace(makeTrack(), 'アイ', 'アイウエ', 'all', 0)
  assert.equal(result.replaced, 2)
  const chars = result.track.lines[0].chars
  assert.equal(chars.map(char => char.char).join(''), 'アイウエウ')
  assert.ok(chars[0].start < chars[1].start)
  assert.ok(chars[1].start < chars[2].start)
})
