import assert from 'node:assert/strict'
import test from 'node:test'
import { insertBlankLine, insertSpace, mergeLineUp, parseLrc } from '../src/features/karaoke/engine/timing.ts'

const track = () => parseLrc([
  '[00:01.00]一二',
  '[00:03.00]三四',
].join('\n'))

test('在当前字前/后插入空格并插值时间', () => {
  const before = insertSpace(track(), 'L1', 1, true)
  assert.equal(before.lines[0].chars.map(c => c.char).join(''), '一 二')
  assert.equal(before.lines[0].chars[1].start > 1000, true)
  assert.equal(before.lines[0].chars[1].end > before.lines[0].chars[1].start, true)
  const after = insertSpace(track(), 'L1', 0, false)
  assert.equal(after.lines[0].chars.map(c => c.char).join(''), '一 二')
})

test('插入空行位置正确且不共享行 id', () => {
  const before = insertBlankLine(track(), 1, true)
  assert.equal(before.lines.length, 3)
  assert.equal(before.lines[1].chars.length, 0)
  assert.equal(before.lines[0].id, 'L1')
  assert.equal(before.lines[2].id, 'L2')
  const after = insertBlankLine(track(), 0, false)
  assert.equal(after.lines[1].chars.length, 0)
})

test('与上一行合并后保留两行字符', () => {
  const merged = mergeLineUp(track(), 'L2')
  assert.equal(merged.lines.length, 1)
  assert.equal(merged.lines[0].chars.map(c => c.char).join(''), '一二三四')
})
