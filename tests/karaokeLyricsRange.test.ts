import assert from 'node:assert/strict'
import test from 'node:test'
import { filterLyricsRange, LYRICS_RANGE_OPTIONS } from '../src/features/karaoke/engine/lyricsRange.ts'

const lines = Array.from({ length: 30 }, (_, index) => ({ index, text: `第${index + 1}行` }))

test('歌词显示范围：全部保留、当前行附近与仅当前行', () => {
  assert.equal(filterLyricsRange(lines, 15, 'all').length, 30)
  assert.deepEqual(filterLyricsRange(lines, 15, 'near3').map(line => line.index), [12, 13, 14, 15, 16, 17, 18])
  assert.deepEqual(filterLyricsRange(lines, 15, 'near8').map(line => line.index),
    Array.from({ length: 17 }, (_, i) => 7 + i))
  assert.deepEqual(filterLyricsRange(lines, 15, 'current').map(line => line.index), [15])
})

test('边界行不会越界，下拉选项齐全', () => {
  assert.deepEqual(filterLyricsRange(lines, 1, 'near3').map(line => line.index), [0, 1, 2, 3, 4])
  assert.deepEqual(LYRICS_RANGE_OPTIONS.map(option => option.value), ['all', 'near3', 'near8', 'current'])
})
