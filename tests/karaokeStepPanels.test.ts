import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const searchSource = readFileSync(
  new URL('../src/features/karaoke/steps/LyricsSearchStep.vue', import.meta.url),
  'utf8',
)
const processSource = readFileSync(
  new URL('../src/features/karaoke/steps/ProcessStep.vue', import.meta.url),
  'utf8',
)
const waveformSource = readFileSync(
  new URL('../src/features/karaoke/components/AlignWaveform.vue', import.meta.url),
  'utf8',
)
const downloadSource = readFileSync(
  new URL('../src/features/karaoke/steps/DownloadStep.vue', import.meta.url),
  'utf8',
)
const cardSource = readFileSync(
  new URL('../src/features/karaoke/components/KaraokeCard.vue', import.meta.url),
  'utf8',
)

test('匹配结果与歌词预览等高、底端对齐', () => {
  assert.match(searchSource, /\.result-grid \{[\s\S]*?align-items: stretch/)
  assert.match(searchSource, /\.result-grid > \.k-card \{[\s\S]*?display: flex/)
  assert.match(searchSource, /\.result-grid > \.k-card \{[\s\S]*?flex-direction: column/)
  assert.match(searchSource, /\.table-wrap \{[\s\S]*?flex: 1 1 auto/)
  assert.match(searchSource, /\.lyrics-area \{[\s\S]*?flex: 1 1 auto/)
})

test('对齐日志默认折叠，展开时页面变高而不是压缩波形区', () => {
  assert.match(processSource, /<KaraokeLog[\s\S]*?title="对齐日志"[\s\S]*?:defaultCollapsed="true"/)
  assert.match(processSource, /class="k-process__align-pane"/)
  assert.match(processSource, /\.k-process__align \{ flex: 1 1 auto; min-height: 0; overflow-y: auto; \}/)
  assert.match(processSource, /\.k-process__wave-grid \{[\s\S]*?flex: 0 0 auto; min-height: 440px; \}/)
  assert.match(processSource, /\.k-process__log \{ margin-top: 10px; flex: 0 0 auto; \}/)
  assert.match(processSource, /\.k-process__log :deep\(\.k-log\) \{ min-height: 120px; max-height: 180px; \}/)
})

test('任务进度条只在忙时显示，右栏宽度接近上游', () => {
  assert.match(processSource, /v-if="alignBusy" class="k-toolbar__progress"/)
  assert.match(processSource, /任务进度 \$\{Math\.round\(alignProgress \* 100\)\}%/)
  assert.match(processSource, /minmax\(320px, 380px\)/)
})

test('波形区与右侧控制列等高，导出卡吃掉剩余高度', () => {
  assert.match(processSource, /\.k-process__right > \.k-card:first-child \{ flex: 0 0 auto; \}/)
  assert.match(processSource, /\.k-process__right > \.k-card:last-child \{ flex: 1 1 auto; display: flex; flex-direction: column; \}/)
  assert.doesNotMatch(processSource, /\.k-process__right > \.k-card:last-child > \.k-row:last-child \{ margin-top: auto; \}/)
})

test('下载页按参考布局：左右等高、下载列表撑满、操作栏置底', () => {
  assert.match(downloadSource, /\.k-download__cols \{[\s\S]*?align-items: stretch;[\s\S]*?min-height: 0; height: 100%; \}/)
  assert.match(downloadSource, /\.k-download__main > \.k-card:last-child \{ flex: 1 1 auto; display: flex; flex-direction: column; min-height: 240px; \}/)
  assert.match(downloadSource, /\.k-download__main > \.k-card:last-child :deep\(\.k-card__body\) \{[\s\S]*?flex: 1 1 auto;/)
  assert.match(downloadSource, /\.k-download__foot \{ margin-top: auto; padding-top: 10px; justify-content: flex-start; \}/)
  assert.match(downloadSource, /<KaraokeCard title="下载列表" collapsible hide-caret>/)
  assert.match(cardSource, /hideCaret\?: boolean/)
  assert.match(cardSource, /v-if="collapsible && !hideCaret"/)
})

test('对齐导出进度条空闲时隐藏', () => {
  assert.match(processSource, /<KaraokeTaskBar\s+v-if="exporting \|\| exportPercent > 0 \|\| exportMessage"/)
})

test('对齐日志与分离日志各自独立，不共用全局日志', () => {
  assert.match(processSource, /const alignLogs = ref<KLogLine\[\]>\(\[\]\)/)
  assert.match(processSource, /const sepLogs = ref<KLogLine\[\]>\(\[\]\)/)
  assert.match(processSource, /function processLog\(text: string, level: KLogLine\['level'\] = 'info'\)/)
  assert.match(processSource, /:lines="alignLogs"/)
  assert.match(processSource, /<KaraokeLog :lines="sepLogs"/)
  assert.doesNotMatch(processSource, /:lines="karaokeStore\.logs"/)
})

test('对齐控制激活项 hover 不会变成红底红字', () => {
  assert.match(processSource, /\.k-seg__btn:not\(\.k-seg__btn--active\):hover \{ color: var\(--k-align-accent\); \}/)
  assert.match(processSource, /\.k-seg__btn--active:hover \{ color: var\(--surface-1\); \}/)
})

test('对齐页可点击控件与上游行为一致', () => {
  // 上游 AlignNudgePanel 的五个微调按钮
  assert.match(processSource, /function nudgeOffset\(deltaSeconds: number\)/)
  assert.match(processSource, /function resetOffset\(\)/)
  assert.match(processSource, /@click="nudgeOffset\(-0\.1\)"/)
  assert.match(processSource, /@click="nudgeOffset\(-0\.01\)"/)
  assert.match(processSource, /@click="resetOffset"/)
  assert.match(processSource, /@click="nudgeOffset\(0\.01\)"/)
  assert.match(processSource, /@click="nudgeOffset\(0\.1\)"/)
  // 上游 _refresh_alignment_preview_controls 的启用条件
  assert.match(processSource, /const canGenerateWaveform = computed/)
  assert.match(processSource, /const canAutoAlign = computed/)
  assert.match(processSource, /const canPreview = computed/)
  assert.match(processSource, /const canExportAligned = computed/)
  assert.match(processSource, /:disabled="!canGenerateWaveform"/)
  assert.match(processSource, /:disabled="!canAutoAlign"/)
  assert.match(processSource, /:disabled="!canExportAligned"/)
  // 上游 _clear_alignment_inputs / _auto_align_waveforms / _open_align_output_dir
  assert.match(processSource, /if \(alignRunning\.value \|\| exporting\.value\) \{\s*processLog\('当前对齐任务还在处理中/)
  assert.match(processSource, /karaokeStore\.clearLogs\(\)\s*alignProgress\.value = 0/)
  assert.match(processSource, /请先生成波形'\s*return/)
  assert.match(processSource, /await revealDirectoryCreating\(alignOutDir\.value\)/)
  // 尾裁按钮仅波形已生成且对齐字幕视频时可用
  assert.match(processSource, /:disabled="!hasWaveforms \|\| alignTarget !== 'subtitle'" @click="setTrimEnd"/)
})

test('波形对齐补齐上游快捷键与平移拖动模式', () => {
  assert.match(processSource, /key === 'd'/)
  assert.match(processSource, /event\.altKey && key === 'v'/)
  assert.match(processSource, /event\.code === 'Space'/)
  assert.match(processSource, /shortcutTargetIsTextInput\(event\.target\)/)
  assert.match(processSource, /:drag-mode="alignDragMode"/)
  assert.match(waveformSource, /dragMode\?: 'offset' \| 'pan'/)
  assert.match(waveformSource, /dragKind\.value = props\.dragMode === 'pan' \? 'pan' : 'offset'/)
  assert.match(waveformSource, /dragKind\.value === 'pan'/)
})

test('自动对齐从视图左边界搜索并写入上游评分指标', () => {
  assert.match(processSource, /viewStartMs: \(\) => number/)
  assert.match(waveformSource, /function viewStartMs\(\): number/)
  assert.match(waveformSource, /defineExpose\(\{[^}]*viewStartMs/)
  assert.match(processSource, /const viewStartMs = waveRef\.value\?\.viewStartMs\(\) \?\? 0/)
  assert.match(processSource, /startMs: viewStartMs/)
  assert.match(processSource, /自动对齐分析从当前视图左边界开始/)
  assert.match(processSource, /自动对齐评分：score=/)
  assert.match(processSource, /second=\$\{Number\(data\.secondScore/)
  assert.match(processSource, /overlap=\$\{\(Number\(data\.overlapMs/)
  assert.match(processSource, /search=±\$\{Number\(data\.searchSeconds/)
})
