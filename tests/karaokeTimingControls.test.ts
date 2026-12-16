import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const source = readFileSync(
  fileURLToPath(new URL('../src/features/karaoke/steps/TimingStep.vue', import.meta.url)),
  'utf8',
)

test('波形区齿轮打开设置，开关单独控制波形显示', () => {
  assert.match(source, /class="tm-amp__gear"[^>]*@click="waveSettingsOpen = true"/)
  assert.match(source, /function toggleWaveform\(\): void/)
  assert.match(source, /waveformVisible\.value = !waveformVisible\.value/)
  assert.match(source, /v-show="waveformVisible" class="tm-wave"/)
  assert.match(source, /class="tm-amp__toggle"[\s\S]*?@click="toggleWaveform"/)
  assert.match(source, /waveformVisible \? '隐藏波形' : '显示波形'/)
  assert.doesNotMatch(source, /class="tm-amp__toggle" @click="waveSettingsOpen = true"/)
  assert.doesNotMatch(source, /function toggleMetronome/)
})

test('歌词列表用原生滚动条，不再塞入下拉框', () => {
  assert.doesNotMatch(source, /lyricsRange|visibleLines|tm-lyrics__jump|tm-lyrics__tools/)
  assert.match(source, /v-for="\(line, index\) in lines"/)
  assert.match(source, /@click="currentLine = index; currentWord = 0"/)
  assert.match(source, /togglePoint\(index, ci\)/)
  assert.match(source, /::-webkit-scrollbar/)
  assert.match(source, /\.tm-lyrics \{ position: relative;/)
})
