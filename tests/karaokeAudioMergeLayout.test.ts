import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const source = readFileSync(
  new URL('../src/features/karaoke/steps/AudioMergeStep.vue', import.meta.url),
  'utf8',
)

test('音频合成页按参考布局：素材/输出/时间轴/设置/就绪', () => {
  assert.match(source, /<KaraokeCard title="音频素材"/)
  assert.match(source, /<KaraokeCard title="输出"/)
  assert.match(source, /<KaraokeCard title="合成时间轴"/)
  assert.match(source, /<KaraokeCard title="🎛 合成设置"/)
  assert.match(source, /<KaraokeCard :title="statusText"/)
  assert.match(source, /k-merge__section[\s\S]*?拼接与淡化/)
  assert.match(source, /k-merge__section[\s\S]*?静音检测/)
  assert.match(source, /class="k-merge__range"/)
  assert.match(source, /\.k-merge__slider-row \{ display: grid; grid-template-columns: 96px minmax\(0, 1fr\) 92px;/)
  // 滑块颜色跟随主题 accent，不再写死红色。
  assert.match(source, /accent-color: var\(--k-accent\)/)
  assert.doesNotMatch(source, /accent-color: var\(--k-red\)/)
})

test('拼接与淡化控件与上游一一对应', () => {
  assert.match(source, /<option value="butt">直拼（截断后拼接）<\/option>/)
  assert.match(source, /<option value="crossfade">交叉淡化（重叠切歌）<\/option>/)
  assert.match(source, /接缝淡化时长/)
  assert.match(source, /拼接间隔/)
  assert.match(source, /首部整体淡入/)
  assert.match(source, /尾部整体淡出/)
  assert.match(source, /直拼：接缝处前后短淡入\/淡出防爆音/)
})

test('静音检测控件与上游一一对应', () => {
  assert.match(source, /静音阈值/)
  assert.match(source, /最短静音时长/)
  assert.match(source, /保留余量/)
  assert.match(source, /静音检测参数修改后，用「重新检测本条 \/ 全部」生效/)
  assert.match(source, /min="-60" max="-20"/)
  assert.match(source, /min="50" max="2000"/)
  assert.match(source, /min="0" max="300"/)
})

test('所有可点击事件都有对应处理', () => {
  assert.match(source, /@click="addAudio"/)
  assert.match(source, /@drop\.prevent="onDrop"/)
  assert.match(source, /@click="clearSegments"/)
  assert.match(source, /@click="chooseOutputDir"/)
  assert.match(source, /@click="openOutputDir"/)
  assert.match(source, /@click="redetectAll"/)
  assert.match(source, /@click="redetectSelected"/)
  assert.match(source, /@click="start"/)
  assert.match(source, /@stop="stop"/)
  assert.match(source, /@click="zoomIn"/)
  assert.match(source, /@click="zoomOut"/)
  assert.match(source, /@click="fitWidth"/)
  assert.match(source, /@click="togglePreview"/)
  assert.match(source, /@click="stopPreview"/)
  assert.match(source, /@click="resetTrim"/)
  assert.match(source, /@change="applyTrim"/)
  // 就绪卡右上角：打开输出目录 + 重新检测
  assert.match(source, /title="打开输出目录"/)
  assert.match(source, /title="按当前参数重新检测静音"/)
})

test('素材选择与上游一致：音频/视频三项过滤，并生成真实波形', () => {
  assert.match(source, /pickMergeMediaFiles/)
  assert.match(source, /const MEDIA_EXT = \/\\\.\(wav\|flac\|mp3\|m4a\|aac\|ape\|alac\|ogg\|opus\|aiff\|wma\|mp4\|mkv\|mov\|avi\|webm\|flv\|ts\|m4v\|wmv\)\$\/i/)
  assert.match(source, /startKaraokeTask\('waveform_audio'/)
  assert.match(source, /class="k-merge__timeline-wave"/)
  assert.match(source, /function segmentInfo\(segment: AudioSegment\)/)
  assert.match(source, /已静音/)
})

test('素材拖放区更大，选中条目有说明与空状态，空闲时不显示进度条', () => {
  assert.match(source, /min-height: 220px/)
  assert.match(source, /title="选择要调整起点\/终点、试听的音频条目"/)
  assert.match(source, /<option v-if="!segments\.length" :value="0">先接入音频<\/option>/)
  assert.match(source, /v-if="running \|\| percent > 0 \|\| message"/)
})

test('时间轴支持点击定位播放和拖动播放头', () => {
  assert.match(source, /function playFromTimeline\(time: number\)/)
  assert.match(source, /function seekPlayback\(time: number\)/)
  assert.match(source, /function beginPlayheadDrag\(event: PointerEvent\)/)
  assert.match(source, /@pointerdown\.stop\.prevent="beginPlayheadDrag"/)
  assert.match(source, /@pointermove="movePlayhead"/)
  assert.match(source, /if \(playing\.value\) seekPlayback\(time\)/)
  assert.match(source, /else playFromTimeline\(time\)/)
})

test('时间轴刻度按像素/秒自适应，放大后细化到 0.1s', () => {
  assert.match(source, /const RULER_STEPS = \[0\.1, 0\.2, 0\.5, 1, 2, 5, 10, 15, 30, 60, 120, 300\]/)
  assert.match(source, /candidate \* effectivePps\.value >= 72/)
  assert.match(source, /resolution: 20000/)
})

test('时间轴与素材行提供上游同款操作', () => {
  assert.match(source, /class="k-merge__timeline"/)
  assert.match(source, /class="k-merge__playhead"/)
  assert.match(source, /@click="onTimelineClick"/)
  assert.match(source, /height: 210px/)
  assert.match(source, /@wheel\.prevent="onTimelineWheel"/)
  assert.match(source, /function onTimelineWheel\(event: WheelEvent\)/)
  assert.match(source, /const fitPps = computed/)
  assert.match(source, /function applyZoomAt\(targetPps: number, clientX\?: number\)/)
  assert.match(source, /scrollLeft \+= event\.deltaY \* 0\.6/)
  assert.match(source, /preserveAspectRatio="none"/)
  assert.match(source, /function waveformPath\(segment: AudioSegment\)/)
  assert.match(source, /const waveformPaths = computed<Record<string, string>>/)
  assert.match(source, /requestAnimationFrame\(\(\) => \{/)
  assert.match(source, /const sourceTime = start \+ fraction \* span/)
  assert.match(source, /\.k-merge__timeline-wave \{ position: absolute; inset: 0; width: 100%; height: 100%;/)
  assert.match(source, /const CLIP_COLORS = \['#2F6BFF', '#F04452', '#2e9e5b', '#c07f1a'\]/)
  assert.match(source, /:style="\{ background: clipColor\(index\), color: '#fff' \}"/)
  assert.match(source, /'--clip-color': clipColor\(index\)/)
  assert.match(source, /title="试听"/)
  assert.match(source, /title="上移"/)
  assert.match(source, /title="下移"/)
  assert.match(source, /title="移除"/)
  assert.match(source, /重新检测本条/)
  assert.match(source, /重新检测全部/)
  assert.match(source, /draggable="true"/)
  assert.match(source, /@drop\.stop="onClipDrop\(index\)"/)
})

test('音频任务登记为全局活跃任务，插件更新可前置拦截', () => {
  const api = readFileSync(new URL('../src/features/karaoke/api.ts', import.meta.url), 'utf8')
  assert.match(api, /const activeKaraokeTasks = new Set<string>\(\)/)
  assert.match(api, /export function hasActiveKaraokeTask\(\): boolean/)
  assert.match(api, /async function ensureTaskTracking\(\)/)
  assert.match(api, /cancel: \(\) => \{/)
})

test('切 Tab 后素材列表从本地恢复', () => {
  assert.match(source, /const SEGMENTS_KEY = 'soundflow\.karaoke\.audioMergeSegments'/)
  assert.match(source, /function loadSegments\(\): boolean/)
  assert.match(source, /function saveSegments\(\)/)
  assert.match(source, /watch\(segments, saveSegments, \{ deep: true \}\)/)
  assert.match(source, /const restored = loadSegments\(\)/)
})

test('合成日志只留在本页，不串到对齐日志', () => {
  assert.match(source, /合成日志只留在本页/)
  assert.doesNotMatch(source, /karaokeStore\.log\(/)
})

test('接入按钮有素材就接入，没有素材就打开文件选择', () => {
  assert.match(source, /async function syncFromStore\(force = false\)/)
  assert.match(source, /没有可接入的上一步素材，请选择本地音频/)
  assert.match(source, /await addAudio\(\)/)
  assert.match(source, /已接入 \$\{additions\.length\} 段音频/)
  assert.match(source, /getCurrentWebview\(\)\.onDragDropEvent/)
})

test('合成请求把拼接/间隔/首尾淡化传给 worker', () => {
  assert.match(source, /spliceMode: spliceMode\.value/)
  assert.match(source, /jointFadeMs: jointFadeMs\.value/)
  assert.match(source, /gapMs: spliceMode\.value === 'butt' \? gapMs\.value : 0/)
  assert.match(source, /headFade: headFade\.value/)
  assert.match(source, /tailFade: tailFade\.value/)
  assert.match(source, /startKaraokeTask\('audio_merge_detect'/)
})
