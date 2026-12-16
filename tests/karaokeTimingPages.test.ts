import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { normalizeTrack } from '../src/features/karaoke/engine/timing.ts'
import { serializeTiming } from '../src/features/karaoke/engine/timingExport.ts'

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
const stepSource = read('../src/features/karaoke/steps/TimingStep.vue')
const exportSource = read('../src/features/karaoke/components/TimingExportPanel.vue')
const singerSource = read('../src/features/karaoke/components/TimingSingersPanel.vue')
const karaokeCss = read('../src/features/karaoke/karaoke.css')

test('打轴页左侧竖栏切换打轴 / 导出 / 演唱者三个子页', () => {
  assert.match(stepSource, /v-if="timingView === 'timing'"/)
  assert.match(stepSource, /<TimingExportPanel/)
  assert.match(stepSource, /<TimingSingersPanel/)
  assert.match(stepSource, /逐字打点/)
  assert.match(stepSource, /当前时间 \{\{ formatDecimal\(currentMs\) \}\}s/)
  assert.match(stepSource, /karaokeStore\.notify\('歌词已加载'/)
  assert.match(stepSource, /karaokeStore\.notify\('注音分析完成'/)
  assert.match(stepSource, /const path = await pickMediaFile\(\)/)
  assert.match(stepSource, /与「音视频处理」的原唱音源一致/)
  assert.match(stepSource, /function syncPlaybackScroll\(\): void/)
  assert.match(stepSource, /syncPlaybackScroll\(\)/)
  assert.match(stepSource, /scrollToLine\(index, false\)/)
  assert.match(stepSource, /if \(autoScroll\.value && !playing\.value\) scrollToCurrentLine\(\)/)
  assert.match(stepSource, /function lineTextClass\(index: number\): string/)
  assert.match(stepSource, /function charWipeStyle\(lineIndex: number, charIndex: number\)/)
  assert.match(stepSource, /wipeGradient\(singerColorOf\(lineIndex, charIndex\), lineBaseColor\(lineIndex\), ratio\)/)
  assert.match(stepSource, /function tickPlaybackFrame\(\)/)
  assert.match(stepSource, /function onPlay\(\)/)
  assert.match(stepSource, /@play="onPlay" @pause="onPause"/)
  assert.match(stepSource, /\.tm-main \{ flex: 1; min-width: 0; min-height: 0;/)
  assert.match(stepSource, /\.tm-lyrics \{ position: relative; flex: 1 1 0; min-height: 120px; overflow-y: scroll;/)
  assert.match(stepSource, /::-webkit-scrollbar-thumb/)
  assert.match(stepSource, /var\(--k-lyric-current\)/)
  assert.match(stepSource, /var\(--k-lyric-past\)/)
  assert.match(stepSource, /var\(--k-lyric-future\)/)
  assert.doesNotMatch(stepSource, /tm-role--\$\{line\.role\}/)
  assert.match(stepSource, /\['#fff', '#ffffff', 'white'\]\.includes/)
  assert.match(stepSource, /function lineIndexAtTime\(timeMs: number\): number/)
  assert.match(stepSource, /const index = lineIndexAtTime\(currentMs\.value\)/)
  assert.match(stepSource, /start >= candidateStart/)
  assert.match(stepSource, /const playbackLineIndex = ref\(0\)/)
  assert.match(stepSource, /playing\.value \? playbackLineIndex\.value : currentLine\.value/)
  assert.match(stepSource, /if \(index >= 0\) playbackLineIndex\.value = index/)
  assert.match(stepSource, /const index = playbackLineIndex\.value/)
  assert.match(stepSource, /function undo\(\): void/)
  assert.match(stepSource, /function redo\(\): void/)
  assert.match(stepSource, /flush: 'sync'/)
  assert.match(stepSource, /function applyRangeLoop\(\): void/)
  assert.match(stepSource, /function onWavePointerDown\(event: PointerEvent\): void/)
  assert.match(stepSource, /function onWavePointerMove\(event: PointerEvent\): void/)
  assert.match(stepSource, /function onWavePointerUp\(event: PointerEvent\): void/)
  assert.match(stepSource, /tm-seek__mark--a/)
  assert.match(stepSource, /tm-seek__mark--b/)
  assert.match(stepSource, /type ScrollMode = 'auto' \| 'always' \| 'never'/)
  assert.match(stepSource, /function cycleScrollMode\(\): void/)
  assert.match(stepSource, /playing \? '打轴' : '编辑'/)
  assert.match(stepSource, /清除最近打开记录/)
  assert.match(stepSource, /function runInsertSpace\(before: boolean\): void/)
  assert.match(stepSource, /function runInsertBlankLine\(before: boolean\): void/)
  assert.match(stepSource, /function runMergeLineUp\(\): void/)
  assert.match(stepSource, /function runDeleteLine\(\): void/)
  assert.match(stepSource, /tm-char--sentence-end/)
  assert.match(stepSource, /tm-char--word-join/)
  assert.match(stepSource, /tm-char--needs-guide/)
  assert.match(stepSource, /dialog === 'complete'/)
  assert.match(stepSource, /function runCompleteTimestamps\(\): void/)
  assert.match(stepSource, /function toggleCompleteType\(key: string\): void/)
  assert.match(stepSource, /function addCheckpoint\(\): void/)
  assert.match(stepSource, /function toggleSentenceEnd\(\): void/)
  assert.match(stepSource, /function toggleWordJoin\(\): void/)
  assert.match(stepSource, /function toggleNeedsGuide\(\): void/)
  assert.match(stepSource, /function openFindDialog\(\): void/)
  assert.match(stepSource, /function replaceAll\(\): void/)
  assert.match(stepSource, /function detectBpm\(\): void/)
  assert.match(stepSource, /function playKeySound\(\): void/)
  assert.match(stepSource, /function openTimestampDialog\(scope: TrackScope\): void/)
  assert.match(stepSource, /const selectedChars = ref<Set<string>>\(new Set\(\)\)/)
  assert.match(stepSource, /function deleteSelectedTimestamps\(\): void/)
  assert.match(stepSource, /waveMarquee/)
  assert.match(stepSource, /删所选时间戳/)
  assert.match(stepSource, /scrollToLine\(index, false\)/)
  assert.match(karaokeCss, /\.k-step-host \{[\s\S]*?min-height: 0;/)
  assert.match(karaokeCss, /height: 100%;[\s\S]*?overflow: hidden;/)
})

test('歌词三档色随明暗主题切换，浅色当前行是黑色', () => {
  assert.match(karaokeCss, /--k-lyric-current: #fff;/)
  assert.match(karaokeCss, /\.light-theme \.karaoke-module \{[\s\S]*?--k-lyric-current: #000;/)
  assert.match(karaokeCss, /--k-lyric-past: #aaa;/)
  assert.match(karaokeCss, /--k-lyric-future: #666;/)
})

test('导出页含完整格式列表、路径浏览、文件名与进入下一步', () => {
  assert.match(exportSource, /TIMING_EXPORT_OPTIONS/)
  assert.match(exportSource, /browseDir/)
  assert.match(exportSource, /文件名（不含扩展名）/)
  assert.match(exportSource, /@click="emit\('next'\)"/)
  assert.match(exportSource, /serializeTiming\(props\.track, selected\.value\)/)
})

test('演唱者管理页含搜索、分组、颜色预览与全部操作按钮', () => {
  for (const label of ['搜索演唱者名称', '分组', '颜色预览', '添加', '编辑', '删除', '设置分组', '启用', '禁用', '置顶', '上移', '下移', '置底', '保存为软件预设', '从软件预设加载', '复制演唱者名称']) {
    assert.ok(singerSource.includes(label), label)
  }
  assert.match(singerSource, /localStorage\.setItem\(PRESET_KEY/)
  assert.match(singerSource, /localStorage\.getItem\(PRESET_KEY\)/)
  assert.match(singerSource, /event\.shiftKey/)
  assert.match(singerSource, /event\.ctrlKey \|\| event\.metaKey/)
  assert.match(singerSource, /draggable="true"/)
  assert.match(singerSource, /@drop\.prevent="dropOn\(role\.id\)"/)
})

test('角色分组与启用状态可随工程规整保留', () => {
  const track = normalizeTrack({
    id: 't', name: '歌', lines: [],
    roles: [{ id: 'T1', name: '甲', color: '#fff', group: '主唱', enabled: false }],
  })
  assert.deepEqual(track.roles[0], { id: 'T1', name: '甲', color: '#fff', group: '主唱', enabled: false })
})

test('TTML 导出含行级时间与字级 span', () => {
  const track = normalizeTrack({
    id: 't', name: '歌', lines: [{
      id: 'l1', start: 1000, end: 2500, row: 1, translation: '',
      chars: [
        { char: 'あ', start: 1000, end: 1400, ruby: 'ア' },
        { char: 'い', start: 1400, end: 2500, ruby: '' },
      ],
    }],
  })
  const text = serializeTiming(track, 'ttml')
  assert.match(text, /<p begin="1\.000s" end="2\.500s">/)
  assert.match(text, /<span begin="1\.000s" end="1\.400s">あ<\/span>/)
})
