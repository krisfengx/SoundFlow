import assert from 'node:assert/strict'
import test from 'node:test'
import { autoRuby, parseBracketWordLrc } from '../src/features/karaoke/engine/timing.ts'
import { pinyinDictionary } from '../src/features/karaoke/engine/pinyinDictionary.ts'

test('解析搜索歌词导出的逐字方括号 LRC', () => {
  const track = parseBracketWordLrc([
    '[by:StrangeUtaGame]',
    '',
    '[00:31.520]古[00:31.730]巴[00:31.940]比[00:32.140]伦',
    '[00:33.190]汉[00:33.480]摩@mo',
  ].join('\n'))
  assert.equal(track.lines.length, 2)
  assert.equal(track.lines[0].chars.map(char => char.char).join(''), '古巴比伦')
  assert.deepEqual(track.lines[0].chars.map(char => char.start), [31520, 31730, 31940, 32140])
  assert.equal(track.lines[1].chars[1].ruby, 'mo')
  assert.ok(track.lines[0].end >= 32141)
})

test('参考项目拼音字典可给中文逐字注音并回报进度', () => {
  const track = parseBracketWordLrc('[00:31.520]古[00:31.730]巴[00:31.940]比')
  const progress: number[] = []
  const result = autoRuby(track, pinyinDictionary(), (done, total) => {
    progress.push(done)
    assert.equal(total, 3)
  })
  assert.deepEqual(result.lines[0].chars.map(char => char.ruby), ['gu', 'ba', 'bi'])
  assert.deepEqual(progress, [1, 2, 3])
})
