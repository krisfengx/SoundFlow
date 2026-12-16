import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const source = readFileSync(
  new URL('../src/features/karaoke/components/TimingWaveSettings.vue', import.meta.url),
  'utf8',
)

test('波形高级设置的标签是可点击按钮', () => {
  assert.match(source, /<button\s+v-for="tab in tabs"/)
  assert.match(source, /@click="activeTab = tab\.key"/)
  assert.match(source, /\{ key: 'common', label: '公共设置' \}/)
  assert.match(source, /\{ key: 'grid', label: '网格与节拍' \}/)
  assert.match(source, /\{ key: 'tags', label: '时间标签' \}/)
  assert.match(source, /\{ key: 'spectrum', label: '声谱参数' \}/)
})

test('时间标签页提供拖拽/字符/注音开关', () => {
  assert.match(source, /props\.settings\.tagEdit/)
  assert.match(source, /props\.settings\.tagChar/)
  assert.match(source, /props\.settings\.tagRuby/)
})
