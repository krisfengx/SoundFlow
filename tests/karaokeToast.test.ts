import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
const componentSource = read('../src/features/karaoke/components/KaraokeToasts.vue')
const studioSource = read('../src/views/KaraokeStudioView.vue')
const storeSource = read('../src/features/karaoke/store.ts')

test('顶部提示条组件可展示标题/明细并手动关闭', () => {
  assert.match(componentSource, /toast\.title/)
  assert.match(componentSource, /toast\.message/)
  assert.match(componentSource, /karaokeStore\.dismissToast\(toast\.id\)/)
  assert.match(componentSource, /<Teleport to="body">/)
  assert.match(componentSource, /background: #fff/)
  assert.match(componentSource, /border-left: 4px solid #22c55e/)
  assert.match(studioSource, /<KaraokeToasts \/>/)
  assert.match(storeSource, /dismissToast\(id\), 8000/)
})

test('提示条会自动消失，也可手动关闭', async () => {
  const timers: Array<() => void> = []
  ;(globalThis as unknown as { window: unknown }).window = {
    setTimeout: (fn: () => void) => { timers.push(fn); return timers.length },
  }
  const { karaokeStore } = await import('../src/features/karaoke/store.ts')
  karaokeStore.toasts = []
  karaokeStore.notify('歌词已加载', '已加载 58 行歌词')
  assert.equal(karaokeStore.toasts.length, 1)
  assert.equal(karaokeStore.toasts[0].title, '歌词已加载')
  assert.equal(karaokeStore.toasts[0].message, '已加载 58 行歌词')
  timers[0]()
  assert.equal(karaokeStore.toasts.length, 0)

  karaokeStore.notify('注音分析完成', '已重新分析注音')
  const id = karaokeStore.toasts[0].id
  karaokeStore.dismissToast(id)
  assert.equal(karaokeStore.toasts.length, 0)
})
