import assert from 'node:assert/strict'
import test from 'node:test'
import { fromTtml } from '../src/features/karaoke/engine/timingExport.ts'

test('TTML 导入保留行级与字级时间', () => {
  const track = fromTtml(`<tt xmlns="http://www.w3.org/ns/ttml"><body><div>
    <p begin="00:00:01.000" end="00:00:04.000">
      <span begin="1.0s" end="2.0s">你</span><span begin="2.0s" end="3.0s">好</span>
    </p>
    <p begin="5000ms" end="8000ms">世界</p>
  </div></body></tt>`)
  assert.equal(track.lines.length, 2)
  assert.equal(track.lines[0].chars.map(char => char.char).join(''), '你好')
  assert.equal(track.lines[0].chars[0].start, 1000)
  assert.equal(track.lines[0].chars[1].start, 2000)
  assert.equal(track.lines[1].start, 5000)
  assert.equal(track.lines[1].chars.map(char => char.char).join(''), '世界')
})
