<script setup lang="ts">
// 音频合成：音频素材 / 输出 / 合成时间轴 / 合成设置 / 就绪，按参考项目 merge/page.py 布局。
// 实际合成仍由 worker 的 audio_merge action 执行；本组件只负责素材、参数与任务状态。
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { convertFileSrc } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import KaraokeCard from '../components/KaraokeCard.vue'
import KaraokeTaskBar from '../components/KaraokeTaskBar.vue'
import {
  eventMessage,
  eventResults,
  pickMergeMediaFiles,
  pickOutputFolder,
  revealDirectoryCreating,
  startKaraokeTask,
  type KaraokeEvent,
  type KaraokeTask,
} from '../api'
import type { AudioSegment } from '../engine/audioMerge.ts'
import { assetFromPath, karaokeStore, type KLogLine } from '../store'

type SpliceMode = 'butt' | 'crossfade'

const SETTINGS_KEY = 'soundflow.karaoke.audioMerge'
const SEGMENTS_KEY = 'soundflow.karaoke.audioMergeSegments'

const segments = ref<AudioSegment[]>([])
const selectedIndex = ref(0)
const trimStart = ref(0)
const trimEnd = ref(0)
const spliceMode = ref<SpliceMode>('butt')
const jointFadeMs = ref(30)
const gapMs = ref(0)
const headFade = ref(false)
const tailFade = ref(false)
const thresholdDb = ref(-40)
const minSilenceMs = ref(100)
const padMs = ref(50)
const outputDir = ref('')
const outputName = ref('')
const outputFormat = ref<'wav' | 'flac' | 'mp3' | 'm4a'>('wav')
const running = ref(false)
const percent = ref(0)
const message = ref('')
const mergeLogs = ref<KLogLine[]>([])
const zoomPps = ref<number | null>(null)
const viewportWidth = ref(0)
const playheadSec = ref(0)
const playing = ref(false)
const dragIndex = ref<number | null>(null)
const peaksByPath = ref<Record<string, number[]>>({})
const durationByPath = ref<Record<string, number>>({})
const peaksLoading = ref<Record<string, boolean>>({})
const timelineScroll = ref<HTMLElement | null>(null)
const CLIP_COLORS = ['#2F6BFF', '#F04452', '#2e9e5b', '#c07f1a']
let wheelRaf = 0
let wheelPps: number | null = null
let wheelAnchorX = 0
let resizeObserver: ResizeObserver | null = null
let task: KaraokeTask | null = null
const peakTasks = new Set<KaraokeTask>()
let audioEl: HTMLAudioElement | null = null
let unlistenDrag: (() => void) | null = null

const MEDIA_EXT = /\.(wav|flac|mp3|m4a|aac|ape|alac|ogg|opus|aiff|wma|mp4|mkv|mov|avi|webm|flv|ts|m4v|wmv)$/i

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 合成页自己的运行日志；同时写全局日志，方便其他步骤查看。 */
function log(text: string, level: KLogLine['level'] = 'info') {
  mergeLogs.value.push({
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    level,
    text,
  })
  if (mergeLogs.value.length > 200) mergeLogs.value.shift()
  // 参考项目每个页面有自己的日志视图：合成日志只留在本页，
  // 不再写 karaokeStore.logs，避免串到「波形对齐」的对齐日志里。
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

function peaksFor(segment: AudioSegment): number[] {
  return peaksByPath.value[segment.path] || []
}

function clipColor(index: number): string {
  return CLIP_COLORS[index % CLIP_COLORS.length]
}

/** 参考上游 paintEvent：每个像素画一条以中线对称的竖线，振幅占轨道高度 36%。
 *  波形按当前裁剪区间 [startSec, endSec] 映射，而不是整首文件。 */
function waveformPath(segment: AudioSegment): string {
  const peaks = peaksFor(segment)
  if (!peaks.length) return ''
  const width = 1000
  const center = 50
  const amplitude = 36
  const total = Math.max(0.1, (durationByPath.value[segment.path] || 30000) / 1000)
  const start = Math.max(0, Math.min(total, Number(segment.startSec) || 0))
  const end = Math.max(start, Math.min(total, Number(segment.endSec) || total))
  const span = Math.max(0.01, end - start)
  const commands: string[] = []
  for (let index = 0; index < width; index += 1) {
    const fraction = index / (width - 1)
    const sourceTime = start + fraction * span
    const peakIndex = Math.min(peaks.length - 1, Math.max(0, Math.floor(sourceTime / total * peaks.length)))
    const half = Math.max(0.4, Math.min(1, peaks[peakIndex] || 0) * amplitude)
    commands.push(`M${index},${(center - half).toFixed(2)}L${index},${(center + half).toFixed(2)}`)
  }
  return commands.join('')
}

async function loadPeaks(path: string) {
  if (!path || peaksByPath.value[path] || peaksLoading.value[path]) return
  peaksLoading.value = { ...peaksLoading.value, [path]: true }
  let taskRef: KaraokeTask | null = null
  let settled = false
  const finish = () => {
    if (settled) return
    settled = true
    if (taskRef) {
      peakTasks.delete(taskRef)
      taskRef.stop()
    }
    peaksLoading.value = { ...peaksLoading.value, [path]: false }
  }
  try {
    taskRef = await startKaraokeTask('waveform_audio', { audio: path, resolution: 20000 }, (ev) => {
      if (ev.type === 'task_done') {
        const peaks = Array.isArray(ev.payload?.audioPeaks) ? ev.payload.audioPeaks as number[] : []
        const durationMs = Number(ev.payload?.audioDurationMs ?? ev.payload?.durationMs ?? 0)
        if (peaks.length) peaksByPath.value = { ...peaksByPath.value, [path]: peaks }
        if (durationMs > 0) {
          durationByPath.value = { ...durationByPath.value, [path]: durationMs }
          const segment = segments.value.find(item => item.path === path)
          if (segment && segment.endSec === undefined) segment.endSec = durationMs / 1000
        }
        finish()
      } else if (ev.type === 'error') {
        log(`波形生成失败：${eventMessage(ev) || baseName(path)}`, 'error')
        finish()
      }
    })
    if (taskRef) peakTasks.add(taskRef)
    if (settled) {
      peakTasks.delete(taskRef)
      taskRef.stop()
    }
  } catch (error) {
    log(`波形生成失败：${errText(error)}`, 'error')
    finish()
  }
}

function segmentDurationSec(segment: AudioSegment): number {
  const start = Math.max(0, Number(segment.startSec) || 0)
  const end = Number(segment.endSec)
  const known = durationByPath.value[segment.path]
  const fallbackEnd = known ? known / 1000 : start + 30
  return Math.max(0.1, (Number.isFinite(end) && end > start ? end : fallbackEnd) - start)
}

function segmentInfo(segment: AudioSegment): string {
  const start = Math.max(0, Number(segment.startSec) || 0)
  const end = Number(segment.endSec) || (durationByPath.value[segment.path] || 30000) / 1000
  const total = (durationByPath.value[segment.path] || end * 1000) / 1000
  return `时长 ${total.toFixed(3)}s · 裁切 ${start.toFixed(3)}s - ${end.toFixed(3)}s（保留 ${Math.max(0, end - start).toFixed(3)}s）`
}

function fmtTime(seconds: number): string {
  const total = Math.max(0, Math.round(seconds * 1000))
  const minutes = Math.floor(total / 60000)
  const secs = Math.floor((total % 60000) / 1000)
  const millis = total % 1000
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(millis).padStart(3, '0')}`
}

const validCount = computed(() => segments.value.filter(segment => Boolean(segment.path)).length)
const statusText = computed(() => running.value ? (message.value || '正在合成…') : (message.value || '就绪'))
const logs = computed(() => mergeLogs.value)
const totalDurationSec = computed(() => segments.value.reduce((sum, segment) => sum + segmentDurationSec(segment), 0))
// 上游口径：默认「适应宽度」= 视口宽度 / 总时长；缩放档存的是像素/秒。
const fitPps = computed(() => viewportWidth.value > 0 && totalDurationSec.value > 0
  ? viewportWidth.value / totalDurationSec.value
  : 1)
const effectivePps = computed(() => zoomPps.value ?? fitPps.value)
const contentWidthPx = computed(() => totalDurationSec.value > 0
  ? Math.max(1, totalDurationSec.value * effectivePps.value)
  : viewportWidth.value)
const playheadPercent = computed(() => totalDurationSec.value > 0
  ? Math.min(100, Math.max(0, playheadSec.value / totalDurationSec.value * 100))
  : 0)
/** 波形路径只在素材/裁剪/峰值变化时重算；缩放只改宽度，不重算路径。 */
const waveformPaths = computed<Record<string, string>>(() => {
  const paths: Record<string, string> = {}
  segments.value.forEach(segment => { paths[segment.id] = waveformPath(segment) })
  return paths
})
const RULER_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]
function rulerLabel(second: number, step: number): string {
  if (step < 1) return `${second.toFixed(1)}s`
  if (second < 60) return `${Math.round(second)}s`
  const minutes = Math.floor(second / 60)
  const rest = Math.round(second % 60)
  return `${minutes}:${String(rest).padStart(2, '0')}`
}
const rulerMarks = computed(() => {
  const total = totalDurationSec.value
  if (!total) return []
  // 上游 _draw_ruler：选第一个「步长 × 像素/秒 >= 72px」的档位。
  let step = RULER_STEPS[0]
  for (const candidate of RULER_STEPS) {
    step = candidate
    if (candidate * effectivePps.value >= 72) break
  }
  const marks: Array<{ label: string; percent: number }> = []
  for (let second = 0; second <= total + 1e-6; second += step) {
    marks.push({ label: rulerLabel(second, step), percent: total ? second / total * 100 : 0 })
  }
  return marks
})

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (!raw) return
    const data = JSON.parse(raw) as Record<string, unknown>
    if (data.spliceMode === 'crossfade' || data.spliceMode === 'butt') spliceMode.value = data.spliceMode
    if (Number.isFinite(Number(data.jointFadeMs))) jointFadeMs.value = Math.max(0, Number(data.jointFadeMs))
    if (Number.isFinite(Number(data.gapMs))) gapMs.value = Math.max(0, Number(data.gapMs))
    headFade.value = Boolean(data.headFade)
    tailFade.value = Boolean(data.tailFade)
    if (Number.isFinite(Number(data.thresholdDb))) thresholdDb.value = Math.max(-60, Math.min(-20, Number(data.thresholdDb)))
    if (Number.isFinite(Number(data.minSilenceMs))) minSilenceMs.value = Math.max(50, Number(data.minSilenceMs))
    if (Number.isFinite(Number(data.padMs))) padMs.value = Math.max(0, Number(data.padMs))
    if (typeof data.outputFormat === 'string' && ['wav', 'flac', 'mp3', 'm4a'].includes(data.outputFormat)) {
      outputFormat.value = data.outputFormat as typeof outputFormat.value
    }
    if (typeof data.outputName === 'string') outputName.value = data.outputName
    if (typeof data.outputDir === 'string') outputDir.value = data.outputDir
  } catch {
    // 损坏的本地设置直接忽略，保持默认值。
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      spliceMode: spliceMode.value,
      jointFadeMs: jointFadeMs.value,
      gapMs: gapMs.value,
      headFade: headFade.value,
      tailFade: tailFade.value,
      thresholdDb: thresholdDb.value,
      minSilenceMs: minSilenceMs.value,
      padMs: padMs.value,
      outputFormat: outputFormat.value,
      outputName: outputName.value,
      outputDir: outputDir.value,
    }))
  } catch {
    // 隐私模式下 localStorage 可能不可写，不影响合成。
  }
}

function addPaths(paths: string[]) {
  const unique = [...new Set(paths.filter(path => path && MEDIA_EXT.test(path)))]
  if (!unique.length) {
    log('没有可接入的音频或视频文件（支持 wav / flac / mp3 / m4a / aac / ape / alac / mp4 / mkv / mov 等）', 'error')
    return
  }
  const existing = new Set(segments.value.map(segment => segment.path).filter(Boolean))
  const additions = unique
    .filter(path => !existing.has(path))
    .map((path, index) => ({ id: `S${segments.value.length + index + 1}`, path }))
  if (!additions.length) {
    log('这些音频已经在素材列表里了', 'info')
    return
  }
  segments.value.push(...additions)
  selectSegment(segments.value.length - 1)
  additions.forEach(item => { void loadPeaks(item.path) })
  log(`已接入 ${additions.length} 段音频`, 'ok')
}

/** 切 Tab 会卸载本组件；素材列表落到本地，回来时恢复。 */
function loadSegments(): boolean {
  try {
    const raw = localStorage.getItem(SEGMENTS_KEY)
    if (raw === null) return false
    const data = JSON.parse(raw) as unknown
    if (!Array.isArray(data)) return false
    const restored: AudioSegment[] = data
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item, index) => ({
        id: String(item.id || `S${index + 1}`),
        path: String(item.path || ''),
        ...(Number.isFinite(Number(item.startSec)) ? { startSec: Math.max(0, Number(item.startSec)) } : {}),
        ...(Number.isFinite(Number(item.endSec)) ? { endSec: Math.max(0, Number(item.endSec)) } : {}),
      }))
      .filter(segment => Boolean(segment.path))
    segments.value = restored
    if (restored.length) {
      selectSegment(0)
      restored.forEach(segment => { void loadPeaks(segment.path) })
    }
    return true
  } catch {
    return false
  }
}

function saveSegments() {
  try {
    localStorage.setItem(SEGMENTS_KEY, JSON.stringify(segments.value.map(segment => ({
      id: segment.id,
      path: segment.path,
      ...(segment.startSec !== undefined ? { startSec: segment.startSec } : {}),
      ...(segment.endSec !== undefined ? { endSec: segment.endSec } : {}),
    }))))
  } catch {
    // 隐私模式/存储满时忽略，不影响当前会话。
  }
}

/** 「接入」：优先接入上一步产物；没有可接入素材时直接打开文件选择。 */
async function syncFromStore(force = false) {
  if (!force && validCount.value > 0) return
  // 自动接入只取主音频，避免把「人声 + 伴奏」误当成两首歌拼在一起；
  // 手动点「接入」时把上一步所有可用产物都带进来。
  const sources = (force
    ? [karaokeStore.audio, karaokeStore.vocals, ...karaokeStore.instrumental]
    : (karaokeStore.audio ? [karaokeStore.audio] : [karaokeStore.vocals, ...karaokeStore.instrumental])
  ).filter((asset): asset is NonNullable<typeof asset> => Boolean(asset?.path))
  if (!sources.length) {
    if (force) {
      log('没有可接入的上一步素材，请选择本地音频', 'info')
      await addAudio()
    }
    return
  }
  addPaths(sources.map(asset => asset.path))
  if (!force && !segments.value.length) selectSegment(0)
}

async function addAudio() {
  const paths = await pickMergeMediaFiles()
  if (!paths.length) return
  addPaths(paths)
}

function onDrop(event: DragEvent) {
  const files = Array.from(event.dataTransfer?.files || [])
  const paths = files
    .map(file => (file as File & { path?: string }).path)
    .filter((path): path is string => Boolean(path))
  addPaths(paths)
}

function clearSegments() {
  stopPreview()
  segments.value = []
  selectedIndex.value = 0
  log('已清空合成素材', 'info')
}

function selectSegment(index: number) {
  const segment = segments.value[index]
  if (!segment) return
  selectedIndex.value = index
  trimStart.value = Math.max(0, Number(segment.startSec) || 0)
  trimEnd.value = Math.max(trimStart.value, Number(segment.endSec) || trimStart.value + 30)
}

function applyTrim() {
  const segment = segments.value[selectedIndex.value]
  if (!segment) return
  const start = Math.max(0, Number(trimStart.value) || 0)
  const end = Math.max(start, Number(trimEnd.value) || start)
  segment.startSec = start
  segment.endSec = end
}

function resetTrim() {
  const segment = segments.value[selectedIndex.value]
  if (!segment) return
  segment.startSec = 0
  segment.endSec = undefined
  trimStart.value = 0
  trimEnd.value = 30
}

function moveSegment(index: number, delta: number) {
  const target = index + delta
  if (target < 0 || target >= segments.value.length) return
  const copy = [...segments.value]
  const [item] = copy.splice(index, 1)
  copy.splice(target, 0, item)
  segments.value = copy
  selectSegment(target)
}

function removeSegment(index: number) {
  if (segments.value.length <= 1) return
  segments.value.splice(index, 1)
  selectSegment(Math.min(index, segments.value.length - 1))
}

function onClipDragStart(index: number, event: DragEvent) {
  dragIndex.value = index
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}

function onClipDrop(target: number) {
  const from = dragIndex.value
  dragIndex.value = null
  if (from === null || from === target || from < 0 || from >= segments.value.length) return
  const copy = [...segments.value]
  const [item] = copy.splice(from, 1)
  copy.splice(target, 0, item)
  segments.value = copy
  selectSegment(target)
}

/** 上游 _apply_zoom：锚点时间保持在同一屏幕横坐标，按新的像素/秒重算滚动偏移。 */
function applyZoomAt(targetPps: number, clientX?: number) {
  const scroll = timelineScroll.value
  const pps = Math.max(1, Math.min(4000, targetPps))
  if (!scroll) {
    zoomPps.value = pps
    return
  }
  const rect = scroll.getBoundingClientRect()
  const anchorX = clientX === undefined ? rect.width / 2 : clientX - rect.left
  const anchorTime = (scroll.scrollLeft + anchorX) / Math.max(0.001, effectivePps.value)
  zoomPps.value = pps
  void nextTick(() => {
    const current = timelineScroll.value
    if (!current) return
    current.scrollLeft = Math.max(0, anchorTime * effectivePps.value - anchorX)
  })
}

function zoomIn() { applyZoomAt(effectivePps.value * 1.25) }
function zoomOut() { applyZoomAt(effectivePps.value / 1.25) }

function fitWidth() {
  zoomPps.value = null
  void nextTick(() => { if (timelineScroll.value) timelineScroll.value.scrollLeft = 0 })
}

/** 上游 wheelEvent：滚轮缩放（以鼠标位置为锚点），Shift+滚轮横向平移。
 *  连续滚轮按动画帧合并，避免每个 wheel 事件都重排一次时间轴。 */
function onTimelineWheel(event: WheelEvent) {
  if (!segments.value.length) return
  if (event.shiftKey) {
    // 与上游 _set_offset(_offset_px - delta * 0.6) 同方向；
    // Qt 的 angleDelta 向上为正，浏览器 deltaY 向下为正，所以这里用 +=。
    if (timelineScroll.value) timelineScroll.value.scrollLeft += event.deltaY * 0.6
    return
  }
  const factor = event.deltaY < 0 ? 1.25 : 1 / 1.25
  wheelPps = Math.max(1, Math.min(4000, (wheelPps ?? effectivePps.value) * factor))
  wheelAnchorX = event.clientX
  if (wheelRaf) return
  wheelRaf = requestAnimationFrame(() => {
    wheelRaf = 0
    const target = wheelPps
    wheelPps = null
    if (target !== null) applyZoomAt(target, wheelAnchorX)
  })
}

function timeFromClientX(clientX: number): number {
  const scroll = timelineScroll.value
  if (!scroll || !totalDurationSec.value) return 0
  const rect = scroll.getBoundingClientRect()
  const contentX = clientX - rect.left + scroll.scrollLeft
  return Math.max(0, Math.min(totalDurationSec.value, contentX / Math.max(0.001, effectivePps.value)))
}

function timelineOffsetSec(index: number): number {
  let total = 0
  for (let i = 0; i < index && i < segments.value.length; i += 1) total += segmentDurationSec(segments.value[i])
  return total
}

function segmentAtTime(time: number): { index: number; within: number } {
  let cursor = 0
  for (let index = 0; index < segments.value.length; index += 1) {
    const duration = segmentDurationSec(segments.value[index])
    if (time < cursor + duration) return { index, within: Math.max(0, time - cursor) }
    cursor += duration
  }
  const last = Math.max(0, segments.value.length - 1)
  return { index: last, within: Math.max(0, segmentDurationSec(segments.value[last]) - 0.01) }
}

let previewToken = 0
let previewIndex = -1

function stopPreview() {
  previewToken += 1
  previewIndex = -1
  if (audioEl) {
    audioEl.pause()
    audioEl = null
  }
  playing.value = false
}

function startSegmentPlayback(index: number, within: number) {
  const segment = segments.value[index]
  if (!segment?.path) {
    stopPreview()
    return
  }
  const token = ++previewToken
  previewIndex = index
  if (audioEl) {
    audioEl.pause()
    audioEl = null
  }
  const start = Math.max(0, Number(segment.startSec) || 0)
  const duration = segmentDurationSec(segment)
  const offset = timelineOffsetSec(index)
  try {
    const audio = new Audio(convertFileSrc(segment.path))
    audioEl = audio
    const applyPosition = () => {
      if (token !== previewToken) return
      try { audio.currentTime = Math.min(start + duration - 0.001, start + Math.max(0, within)) } catch { /* 元数据未就绪时忽略 */ }
    }
    audio.ontimeupdate = () => {
      if (token !== previewToken) return
      playheadSec.value = Math.min(totalDurationSec.value, offset + Math.max(0, audio.currentTime - start))
    }
    audio.onended = () => {
      if (token !== previewToken) return
      if (index + 1 < segments.value.length) startSegmentPlayback(index + 1, 0)
      else stopPreview()
    }
    if (audio.readyState >= 1) applyPosition()
    else audio.addEventListener('loadedmetadata', applyPosition, { once: true })
    void audio.play().catch((error) => {
      log(`试听失败：${errText(error)}`, 'error')
      stopPreview()
    })
    playing.value = true
    playheadSec.value = offset + Math.max(0, within)
  } catch (error) {
    log(`试听失败：${errText(error)}`, 'error')
    stopPreview()
  }
}

function playFromTimeline(time: number) {
  if (!segments.value.length) return
  const clamped = Math.min(Math.max(0, time), Math.max(0, totalDurationSec.value - 0.01))
  const position = segmentAtTime(clamped)
  startSegmentPlayback(position.index, position.within)
}

function seekPlayback(time: number) {
  if (!playing.value) return
  const clamped = Math.min(Math.max(0, time), Math.max(0, totalDurationSec.value - 0.01))
  const position = segmentAtTime(clamped)
  if (position.index === previewIndex && audioEl) {
    const segment = segments.value[position.index]
    const start = Math.max(0, Number(segment.startSec) || 0)
    try { audioEl.currentTime = start + position.within } catch { /* 忽略 seek 失败 */ }
    playheadSec.value = clamped
    return
  }
  startSegmentPlayback(position.index, position.within)
}

function onTimelineClick(event: MouseEvent) {
  const time = timeFromClientX(event.clientX)
  playheadSec.value = time
  // 播放中点击 = 立即跳转继续播放；未播放点击 = 从点击位置起播。
  if (playing.value) seekPlayback(time)
  else playFromTimeline(time)
}

function togglePreview() {
  if (playing.value) {
    stopPreview()
    return
  }
  const start = playheadSec.value >= totalDurationSec.value - 0.05 ? 0 : playheadSec.value
  playFromTimeline(start)
}

/* 播放头拖动：按下后捕获指针，移动时实时 seek；播放中拖动会继续播放。 */
const draggingPlayhead = ref(false)

function beginPlayheadDrag(event: PointerEvent) {
  if (!segments.value.length) return
  draggingPlayhead.value = true
  ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
  const time = timeFromClientX(event.clientX)
  playheadSec.value = time
  if (playing.value) seekPlayback(time)
}

function movePlayhead(event: PointerEvent) {
  if (!draggingPlayhead.value) return
  const time = timeFromClientX(event.clientX)
  playheadSec.value = time
  if (playing.value) seekPlayback(time)
}

function endPlayheadDrag(event: PointerEvent) {
  if (!draggingPlayhead.value) return
  draggingPlayhead.value = false
  ;(event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId)
}

async function chooseOutputDir() {
  const path = await pickOutputFolder()
  if (path) {
    outputDir.value = path
    saveSettings()
  }
}

async function openOutputDir() {
  if (!outputDir.value) await chooseOutputDir()
  if (!outputDir.value) return
  try {
    await revealDirectoryCreating(outputDir.value)
  } catch (error) {
    log(`打开输出目录失败：${errText(error)}`, 'error')
  }
}

/** 参考项目「重新检测全部」：按当前参数重新跑 silencedetect，并写入运行日志。 */
async function redetect(targets: AudioSegment[] = segments.value) {
  const filled = targets.filter(segment => Boolean(segment.path))
  if (!filled.length) return
  log(
    `正在重新检测静音：阈值 ${thresholdDb.value} dB / 最短 ${minSilenceMs.value} ms / 余量 ${padMs.value} ms`,
    'info',
  )
  let taskRef: KaraokeTask | null = null
  let settled = false
  const finish = (text: string, level: 'info' | 'ok' | 'error' = 'info') => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (taskRef) {
      peakTasks.delete(taskRef)
      taskRef.stop()
    }
    log(text, level)
  }
  const timer = setTimeout(() => finish('静音检测超时，请稍后重试', 'error'), 120_000)
  try {
    taskRef = await startKaraokeTask('audio_merge_detect', {
      segments: filled,
      thresholdDb: thresholdDb.value,
      minSilenceMs: minSilenceMs.value,
    }, (ev) => {
      if (ev.type === 'task_done') {
        const total = Number(ev.payload?.total ?? 0)
        finish(`静音检测完成：共 ${total} 段静音区间`, 'ok')
      } else if (ev.type === 'error') {
        finish(eventMessage(ev) || '静音检测失败', 'error')
      }
    })
    if (taskRef) peakTasks.add(taskRef)
    if (settled) {
      peakTasks.delete(taskRef)
      taskRef.stop()
    }
  } catch (error) {
    finish(`静音检测失败：${errText(error)}`, 'error')
  }
}

function redetectAll() {
  void redetect()
}

function redetectSelected() {
  const segment = segments.value[selectedIndex.value]
  if (segment) void redetect([segment])
}

function stop() {
  if (!task) return
  task.cancel()
  task = null
  running.value = false
  message.value = '任务已停止'
  log('音频合成已停止', 'info')
}

function consume(ev: KaraokeEvent): boolean {
  if (ev.type === 'task_progress') {
    const value = Number(ev.payload?.percent ?? percent.value)
    percent.value = Math.max(0, Math.min(100, Number.isFinite(value) ? value : percent.value))
    message.value = eventMessage(ev) || message.value
    return false
  }
  if (ev.type === 'task_done') {
    const results = eventResults<{ path?: string }>(ev)
    const path = String(ev.payload?.path ?? results[0]?.path ?? '')
    message.value = path ? `合成完成：${path}` : '合成完成'
    karaokeStore.handoff('audio', assetFromPath(path))
    log(message.value, 'ok')
    percent.value = 100
    return true
  }
  if (ev.type === 'error') {
    message.value = eventMessage(ev) || '合成失败'
    log(message.value, 'error')
    return true
  }
  return false
}

async function start() {
  if (running.value) return
  if (validCount.value < 1) {
    log('请至少选择一段音频', 'error')
    return
  }
  const payload = {
    segments: segments.value.filter(segment => Boolean(segment.path)),
    options: {
      thresholdDb: thresholdDb.value,
      minSilenceMs: minSilenceMs.value,
      padMs: padMs.value,
      removeSilence: true,
      crossfadeMs: spliceMode.value === 'crossfade' ? jointFadeMs.value : 0,
      outputFormat: outputFormat.value,
    },
    spliceMode: spliceMode.value,
    jointFadeMs: jointFadeMs.value,
    gapMs: spliceMode.value === 'butt' ? gapMs.value : 0,
    headFade: headFade.value,
    tailFade: tailFade.value,
    outputDir: outputDir.value,
    outputName: outputName.value || 'merged',
    outputFormat: outputFormat.value,
  }
  running.value = true
  percent.value = 0
  message.value = '准备合成…'
  let finished = false
  try {
    task = await startKaraokeTask('audio_merge', payload, (ev) => {
      if (consume(ev)) finished = true
    })
    if (finished) stop()
  } catch (error) {
    running.value = false
    message.value = `合成失败：${errText(error)}`
    log(message.value, 'error')
  }
}

watch(
  [spliceMode, jointFadeMs, gapMs, headFade, tailFade, thresholdDb, minSilenceMs, padMs, outputFormat, outputName],
  saveSettings,
)

watch(segments, saveSegments, { deep: true })

onMounted(async () => {
  loadSettings()
  const restored = loadSegments()
  if (!restored) void syncFromStore()
  // Tauri 的拖拽文件只给路径，HTML5 File.path 在部分 WebView 不可用，这里兜底。
  try {
    unlistenDrag = await getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type !== 'drop') return
      addPaths(event.payload.paths || [])
    })
  } catch {
    // 浏览器预览没有 Tauri 拖拽 API，保留 HTML5 drop。
  }
  if (timelineScroll.value) {
    viewportWidth.value = timelineScroll.value.clientWidth
    resizeObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      if (width > 0) viewportWidth.value = width
    })
    resizeObserver.observe(timelineScroll.value)
  }
})

onBeforeUnmount(() => {
  task?.cancel()
  task = null
  peakTasks.forEach(handle => handle.cancel())
  peakTasks.clear()
  unlistenDrag?.()
  unlistenDrag = null
  if (wheelRaf) cancelAnimationFrame(wheelRaf)
  wheelRaf = 0
  resizeObserver?.disconnect()
  resizeObserver = null
  stopPreview()
})
</script>

<template>
  <div class="k-merge">
    <div class="k-merge__top">
      <KaraokeCard title="音频素材">
        <template #actions>
          <button class="k-btn k-btn--ghost" type="button" title="从已导入素材重新接入" @click="syncFromStore(true)">↻ 接入</button>
          <button class="k-btn k-btn--ghost" type="button" title="清空素材" :disabled="!segments.length" @click="clearSegments">清空</button>
        </template>
        <div class="k-merge__drop" @click="addAudio" @dragover.prevent @drop.prevent="onDrop">
          <span class="k-merge__drop-icon">♪</span>
          <b>点击选择文件，或拖拽多条音频到此处</b>
          <span class="k-hint">支持音频或视频（wav / flac / mp3 / m4a / aac / ape / alac / mp4 / mkv / mov 等），按顺序拼接</span>
        </div>
        <div v-if="segments.length" class="k-merge__clips">
          <div
            v-for="(segment, index) in segments"
            :key="segment.id"
            class="k-merge__clip-row"
            :class="{ 'k-merge__clip-row--selected': index === selectedIndex }"
            @click="selectSegment(index)"
          >
            <span class="k-merge__index" :style="{ background: clipColor(index), color: '#fff' }">{{ index + 1 }}</span>
            <div class="k-merge__clip-meta">
              <b>{{ baseName(segment.path) }}</b>
              <span class="k-hint">{{ segmentInfo(segment) }}</span>
            </div>
            <span class="k-merge__badge" :class="{ 'k-merge__badge--muted': !peaksFor(segment).length }">
              {{ peaksFor(segment).length ? '已静音' : '待分析' }}
            </span>
            <button class="k-btn k-btn--ghost k-icon-btn" type="button" title="试听" @click.stop="selectSegment(index); togglePreview()">▶</button>
            <button class="k-btn k-btn--ghost k-icon-btn" type="button" title="上移" :disabled="index === 0" @click.stop="moveSegment(index, -1)">↑</button>
            <button class="k-btn k-btn--ghost k-icon-btn" type="button" title="下移" :disabled="index === segments.length - 1" @click.stop="moveSegment(index, 1)">↓</button>
            <button class="k-btn k-btn--ghost k-icon-btn" type="button" title="移除" :disabled="segments.length === 1" @click.stop="removeSegment(index)">✕</button>
          </div>
        </div>
        <p v-else class="k-hint k-merge__empty-hint">拖入多条音频后自动分析静音并生成波形。</p>
      </KaraokeCard>

      <KaraokeCard title="输出">
        <div class="k-merge__output-form">
          <label class="k-merge__output-row">
            <span class="k-hint">选择输出目录（默认同素材目录）</span>
            <span class="k-merge__dir-line">
              <input :value="outputDir" class="k-input k-mono" readonly placeholder="默认：素材目录 / audio_merge" />
              <button class="k-btn" type="button" @click="chooseOutputDir">浏览</button>
            </span>
          </label>
          <label class="k-merge__output-row">
            <span class="k-hint">输出格式</span>
            <select v-model="outputFormat" class="k-select">
              <option value="wav">WAV（无损）</option>
              <option value="flac">FLAC（无损）</option>
              <option value="mp3">MP3</option>
              <option value="m4a">M4A</option>
            </select>
          </label>
          <label class="k-merge__output-row">
            <span class="k-hint">输出文件名</span>
            <input v-model="outputName" class="k-input" placeholder="留空则按 合成_日期时间 命名" />
          </label>
          <button class="k-btn k-btn--primary k-merge__merge-btn" type="button" :disabled="running || validCount < 1" @click="start">
            {{ running ? '合成中…' : '合成' }}
          </button>
          <div v-if="running || percent > 0 || message" class="k-merge__progress" title="合成任务进度">
            <KaraokeTaskBar :running="running" :percent="percent" :message="message" @stop="stop" />
          </div>
        </div>
      </KaraokeCard>
    </div>

    <KaraokeCard title="合成时间轴">
      <p class="k-hint k-merge__timeline-hint">拖拽条目调整顺序，拖动条目边缘调整裁剪；点击刻度尺移动播放头后按「播放」试听。播放中修改切割/拼接会自动重渲染并从当前位置续播。</p>
      <div ref="timelineScroll" class="k-merge__timeline-scroll" @wheel.prevent="onTimelineWheel">
        <div class="k-merge__timeline-inner" :style="{ width: `${contentWidthPx}px` }">
          <div v-if="rulerMarks.length" class="k-merge__ruler">
            <span v-for="mark in rulerMarks" :key="mark.label" :style="{ left: `${mark.percent}%` }">{{ mark.label }}</span>
          </div>
          <div class="k-merge__timeline" @click="onTimelineClick">
            <div
              v-for="(segment, index) in segments"
              :key="`clip-${segment.id}`"
              class="k-merge__timeline-clip"
              :class="{ 'k-merge__timeline-clip--selected': index === selectedIndex }"
              :style="{ flexGrow: segmentDurationSec(segment), '--clip-color': clipColor(index) }"
              draggable="true"
              @dragstart="onClipDragStart(index, $event)"
              @dragover.prevent
              @drop.stop="onClipDrop(index)"
              @click="selectSegment(index)"
            >
              <svg v-if="waveformPaths[segment.id]" class="k-merge__timeline-wave" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
                <path :d="waveformPaths[segment.id]" :stroke="clipColor(index)" stroke-width="1" vector-effect="non-scaling-stroke" fill="none" />
              </svg>
              <span class="k-merge__timeline-label">{{ index + 1 }}. {{ baseName(segment.path) }}</span>
            </div>
            <span v-if="!segments.length" class="k-merge__timeline-empty">拖入多条音频后，在这里排列剪辑并试听整体效果</span>
            <i
              class="k-merge__playhead"
              :style="{ left: `${playheadPercent}%` }"
              title="拖动播放头定位"
              @pointerdown.stop.prevent="beginPlayheadDrag"
              @pointermove="movePlayhead"
              @pointerup="endPlayheadDrag"
              @pointercancel="endPlayheadDrag"
            />
          </div>
        </div>
      </div>

      <div class="k-merge__transport">
        <button class="k-btn k-btn--ghost k-icon-btn" type="button" title="缩小" @click="zoomOut">🔍－</button>
        <button class="k-btn k-btn--ghost k-icon-btn" type="button" title="放大" @click="zoomIn">🔍＋</button>
        <button class="k-btn k-btn--ghost" type="button" @click="fitWidth">适应宽度</button>
        <button class="k-btn" type="button" :disabled="!segments.length" @click="togglePreview">{{ playing ? '暂停' : '播放' }}</button>
        <button class="k-btn" type="button" :disabled="!playing" @click="stopPreview">停止</button>
        <span class="k-hint k-mono">{{ fmtTime(playheadSec) }} / {{ fmtTime(totalDurationSec) }}</span>
        <span class="k-spacer" />
        <span class="k-hint" title="选择要调整起点/终点、试听的音频条目">选中条目</span>
        <select
          :value="selectedIndex"
          class="k-select k-merge__selected"
          :disabled="!segments.length"
          title="选择要调整起点/终点、试听的音频条目"
          @change="selectSegment(Number(($event.target as HTMLSelectElement).value))"
        >
          <option v-if="!segments.length" :value="0">先接入音频</option>
          <option v-for="(segment, index) in segments" :key="`opt-${segment.id}`" :value="index">{{ index + 1 }}. {{ baseName(segment.path) }}</option>
        </select>
        <label class="k-merge__trim">起点 <input v-model.number="trimStart" class="k-input" type="number" min="0" step="0.1" @change="applyTrim" /></label>
        <label class="k-merge__trim">终点 <input v-model.number="trimEnd" class="k-input" type="number" min="0" step="0.1" @change="applyTrim" /></label>
        <button class="k-btn k-btn--ghost" type="button" :disabled="!segments.length" @click="resetTrim">重置为全长</button>
        <button class="k-btn k-btn--ghost" type="button" :disabled="!segments.length" @click="redetectSelected">重新检测本条</button>
        <button class="k-btn k-btn--ghost" type="button" :disabled="!segments.length" @click="redetectAll">重新检测全部</button>
      </div>
    </KaraokeCard>

    <KaraokeCard title="🎛 合成设置">
      <div class="k-merge__section">
        <i class="k-merge__dot k-merge__dot--splice" />
        <b>拼接与淡化</b>
      </div>

      <div class="k-merge__mode-row">
        <span class="k-merge__label">拼接方式</span>
        <select v-model="spliceMode" class="k-select k-merge__mode">
          <option value="butt">直拼（截断后拼接）</option>
          <option value="crossfade">交叉淡化（重叠切歌）</option>
        </select>
      </div>

      <div class="k-merge__slider-row">
        <span class="k-merge__label">接缝淡化时长</span>
        <input v-model.number="jointFadeMs" class="k-merge__range" type="range" min="0" max="15000" step="5" aria-label="接缝淡化时长" />
        <label class="k-merge__value"><input v-model.number="jointFadeMs" class="k-input" type="number" min="0" max="15000" step="5" /> ms</label>
      </div>

      <div class="k-merge__slider-row">
        <span class="k-merge__label">拼接间隔</span>
        <input v-model.number="gapMs" class="k-merge__range" type="range" min="0" max="5000" step="50" :disabled="spliceMode === 'crossfade'" aria-label="拼接间隔" />
        <label class="k-merge__value"><input v-model.number="gapMs" class="k-input" type="number" min="0" max="5000" step="50" :disabled="spliceMode === 'crossfade'" /> ms</label>
      </div>

      <div class="k-merge__checks">
        <label class="k-check"><input v-model="headFade" type="checkbox" /> 首部整体淡入</label>
        <label class="k-check"><input v-model="tailFade" type="checkbox" /> 尾部整体淡出</label>
      </div>

      <p class="k-hint k-merge__desc">
        直拼：接缝处前后短淡入/淡出防爆音，不改变总时长；交叉淡化：相邻两条重叠接缝淡化时长（DJ 切歌式过渡，此时间隔不参与）。
      </p>

      <div class="k-merge__section">
        <i class="k-merge__dot k-merge__dot--detect" />
        <b>静音检测</b>
      </div>

      <div class="k-merge__slider-row">
        <span class="k-merge__label">静音阈值</span>
        <input v-model.number="thresholdDb" class="k-merge__range" type="range" min="-60" max="-20" step="1" aria-label="静音阈值" />
        <label class="k-merge__value"><input v-model.number="thresholdDb" class="k-input" type="number" min="-60" max="-20" step="1" /> dB</label>
      </div>

      <div class="k-merge__slider-row">
        <span class="k-merge__label">最短静音时长</span>
        <input v-model.number="minSilenceMs" class="k-merge__range" type="range" min="50" max="2000" step="10" aria-label="最短静音时长" />
        <label class="k-merge__value"><input v-model.number="minSilenceMs" class="k-input" type="number" min="50" max="2000" step="10" /> ms</label>
      </div>

      <div class="k-merge__slider-row">
        <span class="k-merge__label">保留余量</span>
        <input v-model.number="padMs" class="k-merge__range" type="range" min="0" max="300" step="5" aria-label="保留余量" />
        <label class="k-merge__value"><input v-model.number="padMs" class="k-input" type="number" min="0" max="300" step="5" /> ms</label>
      </div>

      <p class="k-hint k-merge__desc">静音检测参数修改后，用「重新检测本条 / 全部」生效（会覆盖该条的裁剪）。</p>
    </KaraokeCard>

    <KaraokeCard :title="statusText">
      <template #actions>
        <button class="k-btn k-btn--ghost k-icon-btn" type="button" title="打开输出目录" :disabled="!outputDir" @click="openOutputDir">📁</button>
        <button class="k-btn k-btn--ghost k-icon-btn" type="button" title="按当前参数重新检测静音" :disabled="running || !validCount" @click="redetectAll">↻</button>
      </template>

      <div class="k-merge__log">
        <div v-for="(line, index) in logs" :key="`${line.time}-${index}`" class="k-merge__log-line" :class="`k-merge__log-line--${line.level}`">
          <span class="k-mono">{{ line.time }}</span>
          <span>{{ line.text }}</span>
        </div>
        <span v-if="!logs.length" class="k-hint">运行日志</span>
      </div>
    </KaraokeCard>
  </div>
</template>

<style scoped>
.k-merge { display: flex; flex-direction: column; gap: 10px; flex: 1 1 auto; min-height: 0; overflow-y: auto; }
.k-merge__top { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(300px, 1fr); gap: 10px; align-items: stretch; }
.k-merge__drop { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; min-height: 220px; padding: 24px; border: 1px dashed var(--k-border); border-radius: 8px; background: var(--k-card-2); text-align: center; cursor: pointer; }
.k-merge__drop:hover { border-color: var(--k-accent); background: var(--k-accent-soft); }
.k-merge__drop-icon { font-size: 28px; line-height: 1; color: var(--k-accent); }
.k-merge__drop b { font-size: 12px; font-weight: 500; }
.k-merge__clips { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; max-height: 220px; overflow-y: auto; }
.k-merge__clip-row { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card); cursor: pointer; }
.k-merge__clip-row--selected { border-color: var(--k-accent); background: var(--k-accent-soft); }
.k-merge__index { width: 20px; height: 20px; flex: 0 0 auto; display: grid; place-items: center; border-radius: 50%; background: var(--k-accent-soft); color: var(--k-accent); font-size: 10px; }
.k-merge__clip-meta { display: flex; flex-direction: column; flex: 1; min-width: 0; }
.k-merge__clip-meta b { font-size: 11px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-merge__badge { flex: 0 0 auto; padding: 1px 7px; border-radius: 99px; font-size: 10px; color: var(--k-green); background: color-mix(in srgb, var(--k-green) 12%, transparent); }
.k-merge__badge--muted { color: var(--k-muted); background: var(--k-card-2); }
.k-merge__empty-hint { margin: 8px 0 0; }
.k-merge__output-form { display: flex; flex-direction: column; gap: 10px; }
.k-merge__output-row { display: flex; flex-direction: column; gap: 4px; }
.k-merge__dir-line { display: flex; gap: 6px; }
.k-merge__dir-line .k-input { flex: 1; min-width: 0; }
.k-merge__merge-btn { align-self: flex-end; min-width: 96px; }
.k-merge__progress { margin-top: 2px; }
.k-merge__timeline-hint { margin: 0 0 8px; }
.k-merge__timeline-scroll { overflow-x: auto; overflow-y: hidden; padding-bottom: 4px; }
.k-merge__timeline-inner { width: 100%; }
.k-merge__ruler { position: relative; height: 24px; margin: 0 0 0; color: var(--k-muted); font-size: 10px; }
.k-merge__ruler span { position: absolute; top: 0; transform: translateX(-50%); white-space: nowrap; }
.k-merge__ruler span:first-child { transform: none; }
.k-merge__timeline { position: relative; display: flex; gap: 2px; height: 210px; overflow: hidden; border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card-2); }
.k-merge__timeline-clip { position: relative; display: flex; flex-direction: column; justify-content: flex-end; gap: 3px; min-width: 36px; padding: 6px; border-right: 1px solid var(--k-border); background: color-mix(in srgb, var(--clip-color, var(--k-accent)) 14%, var(--k-card)); color: var(--k-text); font-size: 10px; overflow: hidden; cursor: pointer; border-radius: 6px; }
/* 显式铺满条目：SVG 不设高度会按默认 150px 渲染，导致波形偏上。 */
.k-merge__timeline-wave { position: absolute; inset: 0; width: 100%; height: 100%; display: block; opacity: 0.9; pointer-events: none; }
.k-merge__timeline-label { position: relative; z-index: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; color: #fff; text-shadow: 0 1px 2px rgb(0 0 0 / 55%); }
.k-merge__timeline-clip--selected { background: color-mix(in srgb, var(--clip-color, var(--k-accent)) 24%, var(--k-card)); box-shadow: inset 0 0 0 2px var(--k-accent); }
.k-merge__timeline-empty { position: absolute; inset: 0; display: grid; place-items: center; color: var(--k-muted); font-size: 11px; }
.k-merge__playhead { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--k-red); cursor: ew-resize; pointer-events: auto; z-index: 3; }
.k-merge__playhead::before { content: ''; position: absolute; top: 0; bottom: 0; left: -6px; width: 14px; }
.k-merge__transport { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
.k-merge__selected { max-width: 180px; }
.k-merge__trim { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--k-muted); }
.k-merge__trim .k-input { width: 76px; }
.k-merge__section { display: flex; align-items: center; gap: 8px; margin: 14px 0 8px; font-size: 12px; }
.k-merge__section:first-of-type { margin-top: 2px; }
.k-merge__dot { width: 9px; height: 9px; border-radius: 50%; flex: 0 0 auto; }
.k-merge__dot--splice { background: #2f6bff; }
.k-merge__dot--detect { background: #c07f1a; }
.k-merge__mode-row { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; }
.k-merge__label { width: 96px; flex: 0 0 auto; color: var(--k-muted); font-size: 11px; }
.k-merge__mode { width: 220px; }
.k-merge__slider-row { display: grid; grid-template-columns: 96px minmax(0, 1fr) 92px; align-items: center; gap: 12px; margin: 8px 0; }
.k-merge__range { width: 100%; accent-color: var(--k-accent); }
.k-merge__value { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--k-muted); }
.k-merge__value .k-input { width: 60px; text-align: right; padding: 5px 6px; }
.k-merge__checks { display: flex; gap: 18px; padding-left: 108px; margin: 6px 0; }
.k-merge__desc { margin: 4px 0 0; }
.k-merge__log { min-height: 120px; max-height: 220px; overflow: auto; padding: 8px 10px; border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card-2); font-size: 11px; line-height: 1.7; }
.k-merge__log-line { display: flex; gap: 8px; }
.k-merge__log-line--error { color: var(--k-red); }
.k-merge__log-line--ok { color: var(--k-green); }
.k-icon-btn { min-width: 28px; padding: 4px 6px; line-height: 1; }
@media (max-width: 860px) {
  .k-merge__top { grid-template-columns: 1fr; }
  .k-merge__slider-row { grid-template-columns: 82px minmax(0, 1fr) 84px; gap: 8px; }
  .k-merge__checks { padding-left: 90px; }
}
</style>
