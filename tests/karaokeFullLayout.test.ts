import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const source = readFileSync(
  new URL('../src/views/KaraokeStudioView.vue', import.meta.url),
  'utf8',
)

test('工作台视图有单一根容器并铺满内容区', () => {
  assert.match(source, /<div class="karaoke-view-root">/)
  assert.match(source, /\.karaoke-view-root \{[\s\S]*?height: 100%/)
  assert.match(source, /\.karaoke-view-root \{[\s\S]*?display: flex/)
  assert.match(source, /\.karaoke-view-root \{[\s\S]*?flex-direction: column/)
  // 弹窗与 toast 必须收进根容器，否则路由 Transition 会退回多根节点白屏。
  assert.ok(source.indexOf('<KaraokeToasts />') < source.indexOf('</div>\n</template>'))
})
