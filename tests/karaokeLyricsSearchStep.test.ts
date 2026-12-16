import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { restoreIntroLines } from '../src/features/karaoke/engine/lyricsSearch.ts'

const componentPath = fileURLToPath(
  new URL('../src/features/karaoke/steps/LyricsSearchStep.vue', import.meta.url),
)
const source = readFileSync(componentPath, 'utf8')
const studioPath = fileURLToPath(
  new URL('../src/views/KaraokeStudioView.vue', import.meta.url),
)
const studioSource = readFileSync(studioPath, 'utf8')

test('歌词检索页实现滚动增量加载与去重追加', () => {
  assert.match(source, /const hasMore = ref\(false\)/)
  assert.match(source, /async function loadMore\(\)/)
  assert.match(source, /function onResultsScroll\(event: Event\)/)
  assert.match(source, /@scroll="onResultsScroll"/)
  assert.match(source, /const pendingResults = ref<SearchResult\[\]>\(\[\]\)/)
  assert.match(source, /function appendPending\(\): void/)
  assert.match(source, /providerPages: nextProviderPages\.value/)
  assert.match(source, /const fresh = chunk\.filter\(\(row\) => !seen\.has\(rowKey\(row\)\)\)/)
  assert.match(source, /v-else-if="hasMore"/)
})

test('逐字视图识别真实增强 LRC 标签', () => {
  // 只有行级歌词时按单字/整词切分预览，判断依据就是内联 <mm:ss.xx> 标签。
  assert.match(source, /<\\d\{1,3\}:\\d\{2\}\\\.\\d\{2\}>/)
  // 逐字能力由后端给的行级字段声明，前端不再嗅探来源 marker。
  assert.match(source, /row\.wordLevel/)
  assert.match(source, /selected\.value\?\.wordLevel/)
})

test('介绍行过滤只在后端做，前端不重复实现', () => {
  // 清洗链（先剥时间戳再判介绍行）归 python/lyrics/lyrics_alignment.py，
  // 前端再写一套规则会与后端不一致并误伤歌词正文。
  assert.doesNotMatch(source, /stripIntro/)
  assert.doesNotMatch(source, /tool:utaten-ruby/)
  // 「省略歌曲介绍」只负责把介绍行补回当前轨道，不再整段替换成原始文本。
  assert.doesNotMatch(source, /!omitIntro\.value && rawLyricsText\.value/)
  assert.match(source, /withOptionalIntro\(activeTrackText\.value, viewMode\.value === 'original', lrcMode\.value === 'word'\)/)
  assert.match(source, /withOptionalIntro\(\s*pickImportText/)
  assert.match(source, /restoreIntroLines\(rawLyricsText\.value/)
  // 含介绍的字级轨由后端算好，介绍行同样带 <mm:ss.xx> 时间戳。
  assert.match(source, /rawVerbatimLyrics\.value = String\(ev\.payload\?\.rawVerbatimLyrics/)
  assert.match(source, /wordTrack && rawVerbatimLyrics\.value/)
})

test('取消省略歌曲介绍只补介绍行，逐字轨保持按字 LRC', () => {
  const raw = [
    '[00:00.00] 晴天 - 周杰伦 ( Jay Chou )',
    '[00:04.25] 词：周杰伦',
    '[00:29.26] 故事的小黄花',
  ].join('\n')
  const cleaned = '[00:29.26] 故事的小黄花'
  const verbatim = '[00:29.26]<00:29.26>故 <00:29.52>事 <00:29.78>的 小黄花'
  assert.equal(
    restoreIntroLines(raw, cleaned, verbatim),
    [
      '[00:00.00] 晴天 - 周杰伦 ( Jay Chou )',
      '[00:04.25] 词：周杰伦',
      verbatim,
    ].join('\n'),
  )
})

test('加载更多结果只用搜索框提示和列表底部文案', () => {
  assert.doesNotMatch(source, /<KaraokeTaskBar/)
  assert.match(source, /已加载 \{\{ results\.length \}\} 条结果，正在加载更多/)
  assert.match(source, /class="k-hint load-more__loading">加载中\.\.\./)
  assert.match(source, /search-hint__flash/)
  assert.match(source, /flashMessage\(String\(error\)\)/)
})

test('打轴已有数据时给出三种处理方式', () => {
  assert.match(source, /timingHasExistingProject\(karaokeStore\.track\)/)
  assert.match(source, /importConflictOpen\.value = true/)
  assert.match(source, /TimingImportConflictDialog/)
  assert.match(source, /handleImportChoice\(choice: TimingImportChoice\)/)
  assert.match(source, /choice === 'save'/)
  assert.match(source, /choice === 'overwrite'|choice === 'cancel'/)
  assert.match(source, /karaokeStore\.handoff\('track', null\)/)
})

test('歌词检索页跨步骤保留内容，其余步骤不缓存', () => {
  assert.match(source, /defineOptions\(\{ name: 'LyricsSearchStep' \}\)/)
  assert.match(source, /onActivated\(\(\) => \{ void registerLyricsDrop\(\) \}\)/)
  assert.match(source, /onDeactivated\(\(\) => \{/)
  assert.match(studioSource, /<KeepAlive include="LyricsSearchStep">/)
  assert.match(studioSource, /<\/KeepAlive>/)
})

test('补介绍行不会重复已有内容，也找不到正文时原样返回', () => {
  const raw = '[00:00.00] 晴天 - 周杰伦\n[00:29.26] 故事的小黄花'
  const cleaned = '[00:29.26] 故事的小黄花'
  // 当前轨道本身已经带介绍行。
  assert.equal(restoreIntroLines(raw, cleaned, raw), raw)
  // 正文完全对不上时宁可不补，避免误把介绍插进错误位置。
  const orphanRaw = '[00:00.00] 晴天 - 周杰伦\n[00:04.25] 词：周杰伦'
  assert.equal(restoreIntroLines(orphanRaw, cleaned, '[01:02.00] 全新正文'), '[01:02.00] 全新正文')
  // 没有原文可补时保持当前轨道。
  assert.equal(restoreIntroLines('', cleaned, '[01:02.00] 全新正文'), '[01:02.00] 全新正文')
})
