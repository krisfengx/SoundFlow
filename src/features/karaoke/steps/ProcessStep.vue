<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import AudioMergeStep from './AudioMergeStep.vue'
import AlignDropCard from '../components/AlignDropCard.vue'
import AlignSettingsDialog from '../components/AlignSettingsDialog.vue'
import AlignWaveform from '../components/AlignWaveform.vue'
import KaraokeCard from '../components/KaraokeCard.vue'
import HandoffConfirm from '../components/HandoffConfirm.vue'
import KaraokeLog from '../components/KaraokeLog.vue'
import KaraokeTaskBar from '../components/KaraokeTaskBar.vue'
import {
  alignedAudioHandoffPrompt,
  alignedHandoffPrompt,
  separatedHandoffPrompt,
  type HandoffOption,
  type HandoffPrompt,
} from '../engine/handoff'
import {
  ALIGN_ZOOM_SLIDER_MAX,
  ALIGN_ZOOM_SLIDER_MIN,
  alignCardMode,
  alignExportDurationMs,
  alignExportKind,
  alignExportLabel,
  alignMaterialStatus,
  alignZoneMode,
  autoAlignStatusText,
  formatOffset,
  headModeEnabled,
  ppsToSlider,
  resolveHeadMode,
  sliderToPps,
  waveformResolution,
  type AlignHeadMode,
  type AlignTailMode,
  type AlignTarget,
} from '../engine/alignView'
import {
  readAlignSettings,
  writeAlignSettings,
  type AlignSettings,
} from '../engine/alignSettings'
import {
  eventMessage,
  eventResults,
  pickAudioFile,
  pickMediaFile,
  pickMediaFiles,
  pickOutputFolder,
  revealDirectory,
  revealDirectoryCreating,
  startKaraokeTask,
  type KaraokeEvent,
  type KaraokeTask,
} from '../api'
import { assetFromPath, karaokeStore, type KAsset, type KLogLine } from '../store'
import { buildAlignedName } from '../engine/exportOptions'
import { isTauriRuntime } from '@/utils/appStore'

type Tab = 'align' | 'separate' | 'merge'
type SepTaskKey = 'vocals' | 'instrumental' | 'harmony'
type HeadMode = AlignHeadMode
type TailMode = AlignTailMode
type Encoder = 'software' | 'hardware'

interface SepState {
  status: 'idle' | 'queued' | 'running' | 'done' | 'error' | 'cancelled'
  percent: number
  message: string
}

interface SepOutput {
  path?: string
  kind?: string
  name?: string
}

const tab = ref<Tab>('align')

// 参考项目每个 Tab 有自己的日志视图：对齐日志 / 分离日志分开，
// 不共用 karaokeStore.logs，避免合成、下载等其他页面的日志串进来。
const alignLogs = ref<KLogLine[]>([])
const sepLogs = ref<KLogLine[]>([])

function processLog(text: string, level: KLogLine['level'] = 'info') {
  const target = tab.value === 'separate' ? sepLogs : alignLogs
  target.value.push({
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    level,
    text,
  })
  if (target.value.length > 300) target.value.shift()
}

/* ---------------- 波形对齐 ---------------- */
const videoAsset = computed(() => karaokeStore.video)
const audioAsset = computed(() => karaokeStore.audio)
const durationMs = computed(() => videoAsset.value?.durationMs || audioAsset.value?.durationMs || 0)
const durationKnown = computed(() => durationMs.value > 0)
const videoMs = computed(() => videoAsset.value?.durationMs || 0)
const audioMs = computed(() => audioAsset.value?.durationMs || 0)
/** 偏移量始终表示「被移动的那条轨道自身的位移」（与参考软件一致）。 */
const offsetMs = ref(0)
const offsetLabel = computed(() => formatOffset(offsetMs.value))
const playheadMs = ref(0)
const playing = ref(false)
const muted = ref(false)
const volume = ref(70)
const alignMessage = ref('等待导入素材并生成波形')
/** 工具栏进度条（0~1）：生成波形 / 自动对齐时前进，完成后填满，失败清零。 */
const alignProgress = ref(0)
/** 状态行只在出错时标红，正常状态用次要色（与参考软件的工具栏一致）。 */
const alignMessageError = computed(() => /失败|错误|请先|无法|未/.test(alignMessage.value))
const alignRunning = ref(false)
const alignTarget = ref<AlignTarget>('subtitle')
/** 波形区拖动语义，与上游 Alt+V 的 pan/offset 切换一致。 */
const alignDragMode = ref<'offset' | 'pan'>('offset')
const headMode = ref<HeadMode>('black')
/** 记住最近一次选的补画面档位，正偏移时恢复它。 */
const lastFillMode = ref<AlignHeadMode>('black')
const tailMode = ref<TailMode>('none')
const encoder = ref<Encoder>('hardware')
const reencode = ref(false)
const keepAudio = ref(false)
/** 尾裁点（毫秒），由播放头位置设置，导出时作为截点。 */
const trimEndMs = ref<number | null>(null)

/* ---------------- 波形对齐设置（命名模板 + 导出位置） ---------------- */
const alignSettings = ref<AlignSettings>(readAlignSettings())
const settingsOpen = ref(false)
const videoTemplate = computed(() => alignSettings.value.videoTemplate)
const audioTemplate = computed(() => alignSettings.value.audioTemplate)
/** 当前目标轨道的命名模板：字幕视频用视频模板，原唱音源用音频模板。 */
const activeTemplate = computed(() => (
  alignExportKind(alignTarget.value) === 'wav' ? audioTemplate.value : videoTemplate.value
))
const alignedNamePreview = computed(() => buildAlignedName(
  videoAsset.value?.name || '',
  audioAsset.value?.name || '',
  activeTemplate.value,
  [],
  alignExportKind(alignTarget.value) === 'wav' ? 'wav' : 'mp4',
))
const videoDir = computed(() => {
  const path = videoAsset.value?.path || ''
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return cut > 0 ? path.slice(0, cut) : ''
})
/** 跟随视频目录时导出到字幕视频旁边，与参考软件 resolve_output_dir 一致。 */
const alignOutDir = computed(() => (
  alignSettings.value.outputDirMode === 'custom' ? alignSettings.value.customDir : videoDir.value
))

function applyAlignSettings(next: AlignSettings) {
  alignSettings.value = next
  writeAlignSettings(next)
  settingsOpen.value = false
  processLog(
    `波形对齐设置已保存：视频 ${next.videoTemplate} / 音频 ${next.audioTemplate}，`
    + `导出位置 ${next.outputDirMode === 'custom' ? next.customDir : '跟随字幕视频目录'}`,
    'ok',
  )
}

const exporting = ref(false)
const exportPercent = ref(0)
const exportMessage = ref('')
const exportKind = computed(() => alignExportKind(alignTarget.value))
const exportLabel = computed(() => alignExportLabel(alignTarget.value))
/** 与上游 _refresh_alignment_preview_controls 的按钮启用条件一致。 */
const hasWaveforms = computed(() => videoPeaks.value.length > 0 && audioPeaks.value.length > 0)
const alignBusy = computed(() => alignRunning.value || exporting.value || previewPreparing.value)
const canGenerateWaveform = computed(() => materialCount.value === 2 && !playing.value && !alignBusy.value)
const canAutoAlign = computed(() => hasWaveforms.value && !playing.value && !alignBusy.value)
const canPreview = computed(() => playing.value || (hasWaveforms.value && !alignBusy.value))
const canExportAligned = computed(() => hasWaveforms.value && !playing.value && !alignBusy.value)
const projectedDuration = computed(() => alignExportDurationMs({
  target: alignTarget.value,
  videoMs: videoMs.value,
  audioMs: audioMs.value,
  offsetMs: offsetMs.value,
  trimEndMs: trimEndMs.value,
  tailMode: tailMode.value,
}) ?? 0)

/* ---------------- 素材卡 ---------------- */
const materialCount = computed(() => Number(Boolean(videoAsset.value)) + Number(Boolean(audioAsset.value)))
const cardMode = computed(() => alignCardMode(Boolean(videoAsset.value), Boolean(audioAsset.value)))
const videoCardMode = computed(() => alignZoneMode(Boolean(videoAsset.value), cardMode.value === 'chip'))
const audioCardMode = computed(() => alignZoneMode(Boolean(audioAsset.value), cardMode.value === 'chip'))
const materialStatus = computed(() => alignMaterialStatus(Boolean(videoAsset.value), Boolean(audioAsset.value)))
const dropRejected = ref(false)

const videoPeaks = ref<number[]>([])
const audioPeaks = ref<number[]>([])
const waveRef = ref<{
  fit: () => void
  zoomIn: () => void
  zoomOut: () => void
  setZoom: (pps: number) => void
  resetView: () => void
  jumpToEnd: () => void
  viewStartMs: () => number
} | null>(null)
/** 画布当前的像素/秒；缩放滑杆跟着它走，滚轮缩放也会回写。 */
const currentPps = ref(120)
const zoomSlider = computed({
  get: () => ppsToSlider(currentPps.value),
  set: (value: number) => {
    currentPps.value = sliderToPps(value)
    waveRef.value?.setZoom(currentPps.value)
  },
})
let playTimer: number | undefined

const headOptions: { value: HeadMode; label: string }[] = [
  { value: 'crop', label: '裁剪' },
  { value: 'black', label: '补黑' },
  { value: 'white', label: '补白' },
  { value: 'freeze', label: '首帧定格' },
]
const sepStages = ['准备音频', '下载模型', '加载模型', '分离处理', '编码/接收输出', '保存结果']

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const handoffPrompt = ref<HandoffPrompt | null>(null)
let handoffAsset: KAsset | null = null

function applyHandoff(option: HandoffOption) {
  if (!handoffAsset) return
  const asset = handoffAsset
  if (option.target === 'subtitleBackground') {
    karaokeStore.handoff('video', asset)
    processLog(`已交接「${asset.name}」作为字幕渲染背景`, 'ok')
  } else if (option.target === 'hiresOnVocal') {
    karaokeStore.handoff('video', asset)
    processLog(`已交接「${asset.name}」作为 Hi-Res 原唱音源`, 'ok')
  } else if (option.target === 'hiresInstrumental') {
    karaokeStore.addInstrumental(asset)
    processLog(`已交接「${asset.name}」到 Hi-Res 伴奏卡`, 'ok')
  } else if (option.target === 'alignAudioSource') {
    karaokeStore.handoff('audio', asset)
    processLog(`已交接「${asset.name}」作为对齐用的原唱音源`, 'ok')
  }
  karaokeStore.setStep(option.step)
  handoffPrompt.value = null
  handoffAsset = null
}

function dismissHandoff() {
  handoffPrompt.value = null
  handoffAsset = null
}

function fmtTime(ms: number): string {
  const total = Math.max(0, Math.round(ms))
  const minutes = Math.floor(total / 60000)
  const seconds = Math.floor((total % 60000) / 1000)
  const milli = total % 1000
  return `${minutes}:${String(seconds).padStart(2, '0')}.${String(milli).padStart(3, '0')}`
}

function fmtClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

/**
 * 峰值归一化：整段按全局最大值缩放到 0..1。
 * 之前只取前 2000 个点算最大值，高分辨率下会把后半首歌直接截掉。
 */
function normalizePeaks(values: unknown): number[] {
  if (!Array.isArray(values) || !values.length) return []
  const numbers = values.map(value => Math.abs(Number(value) || 0))
  let max = 0
  for (const value of numbers) {
    if (value > max) max = value
  }
  if (max <= 0) return numbers.map(() => 0.02)
  return numbers.map(value => Math.max(0.02, Math.min(1, value / max)))
}

/** 波形峰值为空时不再用路径哈希伪造，明确显示“暂无”。 */
function buildPeaks() {
  videoPeaks.value = []
  audioPeaks.value = []
}

async function requestWaveform(announce: boolean) {
  if (!videoAsset.value || !audioAsset.value) {
    if (announce) alignMessage.value = '请先导入视频与音频素材'
    return
  }
  if (alignRunning.value || exporting.value) return
  // 上游：每次生成波形先清空对齐日志。
  karaokeStore.clearLogs()
  alignRunning.value = true
  alignProgress.value = 0
  if (announce) alignMessage.value = '正在解码真实波形…'
  processLog('开始生成波形：解码两路音轨并提取峰值包络', 'info')
  let finished = false
  let lastStageMessage = ''
  let taskRef: KaraokeTask | null = null
  const finish = (message: string, ok: boolean) => {
    finished = true
    alignRunning.value = false
    alignProgress.value = ok ? 1 : 0
    alignMessage.value = message
    processLog(message, ok ? 'ok' : 'error')
    if (taskRef) taskRef.stop()
  }
  try {
    taskRef = await startKaraokeTask('waveform_peaks', {
      video: videoAsset.value.path,
      audio: audioAsset.value.path,
      // 参考软件按每秒 80 个峰值取包络：4 分钟歌曲约 19040 点。
      // 固定 4000 点摊到整首歌只有 16.8 点/秒，放大后就是一格格色块。
      resolution: waveformResolution(Math.max(videoMs.value, audioMs.value)),
    }, (ev) => {
      if (ev.type === 'task_progress') {
        const percent = Number(ev.payload?.percent)
        if (Number.isFinite(percent)) alignProgress.value = Math.max(0, Math.min(1, percent / 100))
        const stage = eventMessage(ev)
        if (announce) alignMessage.value = stage || '正在解码真实波形…'
        if (stage && stage !== lastStageMessage) {
          lastStageMessage = stage
          processLog(stage, 'info')
        }
      } else if (ev.type === 'task_done') {
        const data = (ev.payload ?? {}) as Record<string, unknown>
        const video = normalizePeaks(data.videoPeaks)
        const audio = normalizePeaks(data.audioPeaks)
        applyProbeDurations(data)
        if (video.length) videoPeaks.value = video
        if (audio.length) audioPeaks.value = audio
        finish(video.length && audio.length ? '真实波形已生成' : '波形生成失败：后台未返回峰值',
          Boolean(video.length && audio.length))
      } else if (ev.type === 'error') {
        finish(`波形生成失败：${eventMessage(ev) || '未知错误'}`, false)
      }
    })
    if (finished) taskRef.stop()
  } catch (error) {
    finish(`波形生成失败：${errText(error)}`, false)
  }
}

/* ---------------- 试听预览 ----------------
 * 参考软件用 ffmpeg → ffplay 管道播放，播放头由墙钟推进。
 * 这里改成：worker 把两条音轨按当前偏移混成一个 WAV 落盘，前端用 <audio> 播放，
 * 播放头直接跟音频时钟（currentTime）走 —— 有声音，且进度和声音严格同步。
 */
const previewAudio = shallowRef<HTMLAudioElement | null>(null)
const previewKey = ref('')
const previewPreparing = ref(false)
let previewRaf = 0
/** 播放头是被音频时钟写入时置位，避免回写 currentTime 形成回声。 */
let applyingAudioClock = false
/** 读成 Blob 再播放：Blob URL 的 seek 最稳，不依赖 asset 协议支不支持 Range。 */
let previewObjectUrl = ''

function previewRequestKey(): string {
  return [videoAsset.value?.path, audioAsset.value?.path, offsetMs.value, alignTarget.value].join('|')
}

function releasePreviewAudio() {
  const audio = previewAudio.value
  if (audio) {
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
  }
  previewAudio.value = null
  previewKey.value = ''
  if (previewObjectUrl) {
    URL.revokeObjectURL(previewObjectUrl)
    previewObjectUrl = ''
  }
}

async function previewSourceUrl(path: string): Promise<string> {
  const direct = convertFileSrc(path)
  try {
    const response = await fetch(direct)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    previewObjectUrl = URL.createObjectURL(await response.blob())
    return previewObjectUrl
  } catch {
    // 取不到字节就退回直连，至少还能播（只是 seek 可能不精确）
    return direct
  }
}

/** 跑一次性任务并等它结束；任务自己会 stop，不留在界面上。 */
function runTaskOnce(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let settled = false
    let task: KaraokeTask | null = null
    void startKaraokeTask(action, payload, (ev) => {
      if (settled) return
      if (ev.type === 'task_done') {
        settled = true
        resolve((ev.payload ?? {}) as Record<string, unknown>)
        task?.stop()
      } else if (ev.type === 'error') {
        settled = true
        reject(new Error(eventMessage(ev) || `${action} 失败`))
        task?.stop()
      }
    }).then((ref) => {
      task = ref
      if (settled) ref.stop()
    }).catch(reject)
  })
}

async function ensurePreviewAudio(): Promise<HTMLAudioElement | null> {
  if (!videoAsset.value || !audioAsset.value) return null
  const key = previewRequestKey()
  if (previewAudio.value && previewKey.value === key) return previewAudio.value
  // 浏览器预览没有 asset 协议，退回计时器方案。
  if (!isTauriRuntime()) return null
  previewPreparing.value = true
  alignMessage.value = '正在准备预览音频…'
  try {
    const data = await runTaskOnce('align_preview_audio', {
      video: videoAsset.value.path,
      audio: audioAsset.value.path,
      offsetMs: offsetMs.value,
      alignTarget: alignTarget.value,
    })
    const path = String(data.path || '')
    if (!path) throw new Error('预览音频路径为空')
    releasePreviewAudio()
    const audio = new Audio(await previewSourceUrl(path))
    audio.preload = 'auto'
    previewAudio.value = audio
    previewKey.value = key
    return audio
  } catch (error) {
    processLog(`试听预览不可用：${errText(error)}`, 'error')
    alignMessage.value = `试听预览不可用：${errText(error)}`
    return null
  } finally {
    previewPreparing.value = false
  }
}

function stopPlayback(reset = false) {
  playing.value = false
  if (playTimer !== undefined) window.clearInterval(playTimer)
  playTimer = undefined
  if (previewRaf) window.cancelAnimationFrame(previewRaf)
  previewRaf = 0
  const audio = previewAudio.value
  if (audio && !audio.paused) audio.pause()
  if (reset) playheadMs.value = 0
}

/** 拿不到预览音频时的兜底：只推进播放头，至少能看清位置。 */
function startFallbackPlayback() {
  const total = durationMs.value
  if (!total || playheadMs.value >= total) playheadMs.value = 0
  alignMessage.value = '正在播放预览（无音频）'
  playTimer = window.setInterval(() => {
    const next = playheadMs.value + 100
    playheadMs.value = total ? Math.min(total, next) : next
    if (total && playheadMs.value >= total) stopPlayback()
  }, 100)
}

async function togglePlay() {
  if (playing.value) {
    stopPlayback()
    alignMessage.value = '预览已停止'
    processLog('播放预览已停止', 'info')
    return
  }
  if (!videoAsset.value || !audioAsset.value) {
    alignMessage.value = '请先导入字幕视频与原唱音源'
    return
  }
  if (!hasWaveforms.value || alignRunning.value || exporting.value) {
    alignMessage.value = '请先生成波形，且不要在对齐/导出时试听'
    return
  }
  const audio = await ensurePreviewAudio()
  playing.value = true
  if (!audio) {
    startFallbackPlayback()
    return
  }
  try {
    audio.currentTime = Math.max(0, playheadMs.value) / 1000
    audio.volume = muted.value ? 0 : Math.min(1, Math.max(0, volume.value / 100))
    await audio.play()
  } catch (error) {
    playing.value = false
    alignMessage.value = `播放失败：${errText(error)}`
    processLog(`播放失败：${errText(error)}`, 'error')
    return
  }
  alignMessage.value = '正在播放预览'
  processLog(`播放预览：音量 ${muted.value ? 0 : volume.value}%`, 'info')
  const tick = () => {
    if (!playing.value) return
    const el = previewAudio.value
    if (!el) return
    applyingAudioClock = true
    playheadMs.value = Math.max(0, el.currentTime * 1000)
    applyingAudioClock = false
    if (el.ended || el.paused) {
      stopPlayback()
      alignMessage.value = '预览播放完毕'
      processLog('播放预览结束', 'info')
      return
    }
    previewRaf = window.requestAnimationFrame(tick)
  }
  previewRaf = window.requestAnimationFrame(tick)
}

/** 拖动播放头 / 点标尺定位时，把音频跟着 seek 过去。 */
watch(playheadMs, (value) => {
  if (applyingAudioClock || !playing.value) return
  const audio = previewAudio.value
  if (!audio || audio.paused) return
  if (Math.abs(audio.currentTime * 1000 - value) > 250) {
    audio.currentTime = Math.max(0, value) / 1000
  }
}, { flush: 'sync' })

watch([volume, muted], () => {
  const audio = previewAudio.value
  if (!audio) return
  audio.volume = muted.value ? 0 : Math.min(1, Math.max(0, volume.value / 100))
  audio.muted = muted.value
})

/** 偏移/目标轨道变了，预览音频就作废：先停下来，下次播放重新生成。 */
watch([offsetMs, alignTarget], () => {
  if (playing.value) {
    stopPlayback()
    alignMessage.value = '偏移已改变，预览已停止'
  }
})

/** 偏移只在目标轨道上生效：切换目标轨道时归零（两条轨道的基准点不同）。 */
watch(alignTarget, () => {
  // 上游 _on_alignment_target_changed：先停预览，再切换目标并归零偏移。
  stopPlayback()
  offsetMs.value = 0
  alignMessage.value = `已切换到「${alignTarget.value === 'subtitle' ? '对齐字幕视频' : '对齐原唱音频'}」，偏移已归零`
})

/** 视频提前（负偏移）只能裁剪片头，视频延后（正偏移）只能补画面。 */
const headModes = computed(() => headOptions.map(option => ({
  ...option,
  disabled: !headModeEnabled(option.value, offsetMs.value),
})))

watch([offsetMs, alignTarget], () => {
  if (headMode.value !== 'crop') lastFillMode.value = headMode.value
  const resolved = resolveHeadMode(headMode.value, offsetMs.value, lastFillMode.value)
  if (resolved !== headMode.value) headMode.value = resolved
})

function setTrimEnd() {
  trimEndMs.value = playheadMs.value
  processLog(`已设置尾裁点 ${fmtTime(trimEndMs.value)}`, 'info')
}

function clearTrimEnd() {
  trimEndMs.value = null
  processLog('已清除尾裁点', 'info')
}

async function pickVideo() {
  const paths = await pickMediaFiles()
  if (paths.length) {
    karaokeStore.handoff('video', assetFromPath(paths[0]))
  }
}

/** 原唱音源支持音频与视频（参考项目直接用 mp4 作对齐音源，波形从视频提取音轨）。 */
async function pickAlignAudio() {
  const path = await pickMediaFile()
  if (path) {
    karaokeStore.handoff('audio', assetFromPath(path))
  }
}

/* ---------------- 拖拽导入 ---------------- */
// Tauri 的拖放是窗口级事件，没有目标元素；按扩展名把文件分流到「字幕视频」和「原唱音源」。
// 音频与视频都可作为任一槽位（参考项目两个槽位都放 mp4）；视频格式同时属于两类的候选。
const VIDEO_EXT = /\.(mkv|mp4|mov|avi|webm|flv|ts|m4v)$/i
const AUDIO_EXT = /\.(flac|wav|mp3|m4a|aac|ape|alac|ogg|opus|aiff|wma)$/i
const dropActive = ref(false)
let unlistenDrop: (() => void) | null = null

function acceptDroppedPaths(paths: string[]) {
  const media = paths.filter(path => VIDEO_EXT.test(path) || AUDIO_EXT.test(path))
  const rest = paths.filter(path => !VIDEO_EXT.test(path) && !AUDIO_EXT.test(path))
  // 纯音频只能进原唱音源；视频则可填「字幕视频」或「原唱音源」的空缺，
  // 按现有素材自动分流，让连续拖入两个 mp4 与参考项目一致。
  for (const path of media) {
    const isVideo = VIDEO_EXT.test(path)
    const target = !karaokeStore.video ? 'video'
      : !karaokeStore.audio ? 'audio'
        : isVideo && !AUDIO_EXT.test(path) ? 'audio' : 'video'
    karaokeStore.handoff(target, assetFromPath(path))
    processLog(`已导入${target === 'video' ? '字幕视频' : '原唱音源'}：${assetFromPath(path).name}`, 'ok')
  }
  if (!media.length) {
    const hint = rest.length ? `不支持的格式：${rest[0].split(/[\\/]/).pop()}` : '未识别到视频或音频文件'
    processLog(hint, 'error')
    alignMessage.value = hint
    // 参考软件在拖入不支持的文件时把卡片边框切成红色并提示重新选择。
    dropRejected.value = true
    window.setTimeout(() => { dropRejected.value = false }, 1600)
  }
}

async function registerDropZone() {
  try {
    unlistenDrop = await getCurrentWebview().onDragDropEvent((event) => {
      const type = event.payload.type
      if (type === 'over' || type === 'enter') {
        dropActive.value = true
      } else if (type === 'drop') {
        dropActive.value = false
        const paths = (event.payload as { paths?: string[] }).paths || []
        if (paths.length) acceptDroppedPaths(paths)
      } else {
        dropActive.value = false
      }
    })
  } catch {
    // 非 Tauri 环境（浏览器预览）静默降级为点击选择
  }
}

function applyProbeDurations(data: Record<string, unknown>) {
  const probedVideoMs = Number(data.videoDurationMs)
  const probedAudioMs = Number(data.audioDurationMs)
  if (videoAsset.value && Number.isFinite(probedVideoMs) && probedVideoMs > 0) {
    karaokeStore.handoff('video', { ...videoAsset.value, durationMs: probedVideoMs })
  }
  if (audioAsset.value && Number.isFinite(probedAudioMs) && probedAudioMs > 0) {
    karaokeStore.handoff('audio', { ...audioAsset.value, durationMs: probedAudioMs })
  }
}

async function runAutoAlign() {
  if (!videoAsset.value || !audioAsset.value) {
    alignMessage.value = '请先导入视频与音频素材'
    return
  }
  if (alignRunning.value || exporting.value) return
  // 上游：自动对齐要求两条波形都已生成，且开始前停止试听。
  if (!hasWaveforms.value) {
    alignMessage.value = '请先生成波形'
    return
  }
  if (playing.value) stopPlayback()
  alignRunning.value = true
  alignProgress.value = 0.2
  const viewStartMs = waveRef.value?.viewStartMs() ?? 0
  alignMessage.value = `正在 ±6s 搜索互相关峰值（视图 ${(viewStartMs / 1000).toFixed(3)}s 起）…`
  processLog(
    `自动对齐分析从当前视图左边界开始：视频 ${(viewStartMs / 1000).toFixed(3)}s，`
    + `音频 ${(viewStartMs / 1000).toFixed(3)}s；搜索范围 ±6s`,
    'info',
  )
  let finished = false
  let lastStageMessage = ''
  let taskRef: KaraokeTask | null = null
  const finish = (message: string, ok: boolean) => {
    finished = true
    alignRunning.value = false
    alignProgress.value = ok ? 1 : 0
    alignMessage.value = message
    processLog(message, ok ? 'ok' : 'error')
    if (taskRef) taskRef.stop()
  }
  try {
    taskRef = await startKaraokeTask('align_auto', {
      video: videoAsset.value.path,
      audio: audioAsset.value.path,
      searchMs: 6000,
      startMs: viewStartMs,
    }, (ev) => {
      if (ev.type === 'task_progress') {
        const stage = eventMessage(ev)
        alignMessage.value = stage || '正在分析波形…'
        if (stage && stage !== lastStageMessage) {
          lastStageMessage = stage
          processLog(stage, 'info')
        }
      } else if (ev.type === 'task_done') {
        const data = (eventResults<Record<string, unknown>>(ev)[0] ?? {}) as Record<string, unknown>
        const rawOffset = Number(data.offsetMs)
        const rawConfidence = Number(data.confidence ?? 0)
        applyProbeDurations(data)
        if (!Number.isFinite(rawOffset)) {
          finish('后台未返回偏移量，请手动微调波形', false)
          return
        }
        // 互相关给的是「音源需要移动多少」；对齐字幕视频时移动的是视频轨，符号相反。
        const targetOffset = alignTarget.value === 'vocals' ? rawOffset : -rawOffset
        offsetMs.value = Math.round(targetOffset)
        const trackLabel = alignTarget.value === 'vocals' ? '原唱音源' : '字幕视频'
        // 状态行只报置信度（参考软件同款文案），细节留在日志里。
        finish(autoAlignStatusText(rawConfidence), true)
        processLog(
          `自动对齐完成：移动${trackLabel} ${formatOffset(offsetMs.value)}，`
          + `媒体相对偏移 ${formatOffset(Number(data.mediaOffsetMs ?? -rawOffset))}，`
          + `置信度 ${Math.round(rawConfidence * 100)}%`,
          'info',
        )
        processLog(
          `自动对齐评分：score=${Number(data.score ?? 0).toFixed(3)}, `
          + `second=${Number(data.secondScore ?? 0).toFixed(3)}, `
          + `overlap=${(Number(data.overlapMs ?? 0) / 1000).toFixed(2)}s, `
          + `search=±${Number(data.searchSeconds ?? Number(data.searchRangeMs ?? 6000) / 1000).toFixed(0)}s`,
          'info',
        )
        if (rawConfidence > 0 && rawConfidence < 0.6) {
          processLog('自动对齐置信度偏低，建议先试听预览再确认偏移', 'error')
        }
      } else if (ev.type === 'error') {
        finish(`自动对齐失败：${eventMessage(ev) || '未知错误'}`, false)
      }
    })
    if (finished) taskRef.stop()
  } catch (error) {
    finish(`自动对齐失败：${errText(error)}`, false)
  }
}

function generateWaveform() { void requestWaveform(true) }
function autoAlign() { void runAutoAlign() }
/** 上游波形卡右下角的微调条：-0.1 / -0.01 / 归零 / +0.01 / +0.1（秒）。 */
function nudgeOffset(deltaSeconds: number) {
  if (!hasWaveforms.value) return
  offsetMs.value = Math.round(offsetMs.value + deltaSeconds * 1000)
}
function resetOffset() {
  if (!hasWaveforms.value) return
  offsetMs.value = 0
}
function toggleDragMode() {
  alignDragMode.value = alignDragMode.value === 'pan' ? 'offset' : 'pan'
  // 上游只改按钮提示，不改状态行；状态行留给任务进度。
  const text = alignDragMode.value === 'pan' ? '当前：平移视图，Alt+V 切换为移动偏移' : '当前：移动偏移，Alt+V 切换为平移视图'
  processLog(text, 'info')
}

async function exportAligned() {
  if (exporting.value || alignRunning.value) return
  if (!hasWaveforms.value) {
    processLog('请先生成波形并完成对齐', 'error')
    return
  }
  // 与参考项目一致：播放预览时禁止导出（按钮置灰，Ctrl+S 也一并拦住）。
  if (playing.value) {
    processLog('播放预览期间不能导出，请先停止播放', 'info')
    return
  }
  if (!videoAsset.value || !audioAsset.value) {
    processLog('请先导入视频与音频素材', 'error')
    return
  }
  // 导出位置由「波形对齐设置」决定：跟随视频目录，或用户指定目录。
  if (!alignOutDir.value) {
    processLog('没有可用的导出目录，请在「波形对齐设置」里指定保存位置', 'error')
    settingsOpen.value = true
    return
  }
  const kind = alignExportKind(alignTarget.value)
  exporting.value = true
  exportPercent.value = 0
  exportMessage.value = '准备导出…'
  processLog(
    `开始导出${kind === 'wav' ? '对齐原唱音频' : '对齐字幕视频'}：输出到 ${alignOutDir.value}，偏移 ${offsetLabel.value}`,
    'info',
  )
  let finished = false
  let taskRef: KaraokeTask | null = null
  const finish = (ok: boolean, message: string, path?: string) => {
    finished = true
    exporting.value = false
    exportMessage.value = message
    if (ok) exportPercent.value = 100
    if (path) {
      const asset = assetFromPath(path)
      handoffAsset = asset
      if (kind === 'wav') {
        // 对齐音频是原唱音源：交回第 2 步的蓝色音源槽
        karaokeStore.handoff('audio', asset)
        handoffPrompt.value = alignedAudioHandoffPrompt(asset.name)
      } else {
        // 对齐后的成片是字幕渲染的背景素材，交接给第 5 步（SubtitleStep 以 store.video 为背景）
        karaokeStore.handoff('video', asset)
        handoffPrompt.value = alignedHandoffPrompt(asset.name)
      }
    }
    processLog(message, ok ? 'ok' : 'error')
    if (taskRef) taskRef.stop()
  }
  try {
    taskRef = await startKaraokeTask('align_export', {
      video: videoAsset.value.path,
      audio: audioAsset.value.path,
      offsetMs: offsetMs.value,
      leadFill: headMode.value,
      tailMode: tailMode.value,
      encoder: encoder.value,
      outDir: alignOutDir.value,
      nameTemplate: activeTemplate.value,
      alignTarget: alignTarget.value,
      cutPointMs: trimEndMs.value,
      reencode1080p60: reencode.value,
      keepAudio: keepAudio.value,
    }, (ev) => {
      if (ev.type === 'task_progress') {
        const percent = Number(ev.payload?.percent ?? exportPercent.value)
        exportPercent.value = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : exportPercent.value))
        exportMessage.value = eventMessage(ev) || exportMessage.value
      } else if (ev.type === 'task_done') {
        const results = eventResults<{ path?: string }>(ev)
        const path = String(ev.payload?.path ?? results[0]?.path ?? '')
        finish(true, kind === 'wav' ? '对齐音频导出完成' : '对齐视频导出完成', path || undefined)
      } else if (ev.type === 'error') {
        finish(false, eventMessage(ev) || '导出失败')
      }
    })
    exportTask = taskRef
    if (finished) taskRef.stop()
  } catch (error) {
    finish(false, `导出失败：${errText(error)}`)
  }
}

let exportTask: KaraokeTask | null = null

function stopExport() {
  if (!exportTask) return
  processLog('正在停止导出…', 'info')
  void invoke('cancel_task', { taskId: exportTask.taskId }).catch(() => { /* 忽略取消失败 */ })
  exportTask.stop()
  exportTask = null
  exporting.value = false
  exportMessage.value = '导出已停止'
  processLog('导出已停止', 'info')
}

async function openAlignFolder() {
  if (!alignOutDir.value) {
    settingsOpen.value = true
    return
  }
  try {
    // 上游：不存在时创建目录再打开。
    await revealDirectoryCreating(alignOutDir.value)
  } catch (error) {
    processLog(`打开输出目录失败：${errText(error)}`, 'error')
  }
}

function shortcutTargetIsTextInput(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable
}

function handleShortcut(event: KeyboardEvent) {
  if (tab.value !== 'align' || event.repeat) return
  const key = event.key.toLowerCase()
  const command = event.ctrlKey || event.metaKey
  // Ctrl+S 与上游一致：导出对齐文件；即使焦点在输入框里也保留。
  if (command && key === 's') {
    event.preventDefault()
    void exportAligned()
    return
  }
  if (shortcutTargetIsTextInput(event.target)) return
  if (command && key === 'd') {
    event.preventDefault()
    autoAlign()
  } else if (event.altKey && key === 'v') {
    event.preventDefault()
    toggleDragMode()
  } else if (!command && !event.altKey && (event.code === 'Space' || key === ' ')) {
    event.preventDefault()
    if (playing.value) {
      stopPlayback()
      alignMessage.value = '预览已停止'
      return
    }
    // 上游：已有波形则播放预览，否则生成波形。
    if (videoPeaks.value.length && audioPeaks.value.length) void togglePlay()
    else void generateWaveform()
  }
}

/* ---------------- 音频分离 ---------------- */
const sepInput = ref<KAsset | null>(karaokeStore.audio)
const sepOutDir = ref('')
const sepOutFormat = ref<'wav' | 'flac'>('wav')
const sepModel = ref('htdemucs')
const sepQueue = ref<SepTaskKey[]>([])
const sepTask = ref<KaraokeTask | null>(null)
const sepTaskKey = ref<SepTaskKey | null>(null)
const sepPercent = ref(0)
const sepStage = ref('准备音频')
const sepElapsed = ref('00:00')
const sepFile = ref('')
const sepLoading = ref(false)
const sepBannerOpen = ref(true)
const sepStatus = reactive<Record<SepTaskKey, SepState>>({
  vocals: { status: 'idle', percent: 0, message: '' },
  instrumental: { status: 'idle', percent: 0, message: '' },
  harmony: { status: 'idle', percent: 0, message: '' },
})

const sepDefs: {
  key: SepTaskKey; title: string; desc: string; output: string; icon: string
  disabled?: boolean; tip?: string
}[] = [
  { key: 'vocals', title: '分离人声', desc: '得到去掉伴奏的人声。', output: '人声', icon: '♫' },
  { key: 'instrumental', title: '分离伴奏', desc: '得到可用于卡拉 OK 的伴奏轨。', output: '伴奏', icon: '♪' },
  {
    key: 'harmony', title: '提取和声伴奏', desc: '去掉主唱，保留伴奏与和声（需模型提供 other/karaoke 音轨）。',
    output: '和声伴奏', icon: '♬',
    tip: '需要带独立 other/karaoke 音轨的和声模型；普通两轨模型会给出明确提示，不会用伴奏冒充',
  },
]

watch(() => karaokeStore.audio, asset => {
  if (asset && !sepInput.value) sepInput.value = asset
})

const activeStageIndex = computed(() => Math.max(0, sepStages.indexOf(sepStage.value)))
const currentSepTitle = computed(() => sepDefs.find(def => def.key === sepTaskKey.value)?.title || '无')
const currentSepNumber = computed(() => sepTaskKey.value ? sepDefs.findIndex(def => def.key === sepTaskKey.value) + 1 : 0)
const sepDurationMs = computed(() => sepInput.value?.durationMs || durationMs.value)
const sepPlayedMs = computed(() => sepDurationMs.value * sepPercent.value / 100)

let sepTimer: number | undefined

function startSepTimer() {
  const begin = Date.now()
  stopSepTimer()
  sepTimer = window.setInterval(() => { sepElapsed.value = fmtClock((Date.now() - begin) / 1000) }, 1000)
}

function stopSepTimer() {
  if (sepTimer !== undefined) window.clearInterval(sepTimer)
  sepTimer = undefined
}

function sepStatusLabel(key: SepTaskKey): string {
  if (sepDefs.find(def => def.key === key)?.disabled) return '暂不支持'
  const status = sepStatus[key].status
  const map: Record<SepState['status'], string> = {
    idle: '待选择', queued: '排队中', running: '进行中', done: '已完成', error: '失败', cancelled: '已取消',
  }
  return map[status]
}

function sepStatusClass(key: SepTaskKey): string {
  const status = sepStatus[key].status
  if (status === 'done') return 'k-tag--ok'
  if (status === 'running' || status === 'queued') return 'k-tag--run'
  return ''
}

async function pickSepInput() {
  const path = await pickAudioFile()
  if (path) sepInput.value = assetFromPath(path)
}

async function chooseSepOutDir() {
  const path = await pickOutputFolder()
  if (path) sepOutDir.value = path
}

async function openSepFolder() {
  if (!sepOutDir.value) await chooseSepOutDir()
  if (!sepOutDir.value) return
  try {
    await revealDirectory(sepOutDir.value)
  } catch (error) {
    processLog(`打开输出目录失败：${errText(error)}`, 'error')
  }
}

function inferStage(message: string): string {
  if (message.includes('准备')) return sepStages[0]
  if (message.includes('下载')) return sepStages[1]
  if (message.includes('加载')) return sepStages[2]
  if (message.includes('编码') || message.includes('接收')) return sepStages[4]
  if (message.includes('保存')) return sepStages[5]
  if (message.includes('分离')) return sepStages[3]
  return sepStage.value
}

function routeSepOutputs(key: SepTaskKey, ev: KaraokeEvent) {
  const results = eventResults<SepOutput>(ev)
  const paths = results.map(item => item.path).filter((item): item is string => Boolean(item))
  const payloadPath = ev.payload?.path ? String(ev.payload.path) : ''
  const all = payloadPath ? [payloadPath, ...paths] : paths
  if (!all.length) {
    processLog('分离完成，但后台未返回输出文件路径', 'error')
    return
  }
  for (const path of all) {
    const asset = assetFromPath(path)
    const hint = `${asset.name} ${key}`.toLowerCase()
    const isVocal = key === 'vocals' && !hint.includes('other') && !hint.includes('karaoke')
    if (isVocal) {
      karaokeStore.handoff('vocals', asset)
    } else {
      // 和声伴奏与伴奏都归入第 6 步的伴奏列表（和声也是一条伴奏变体）。
      karaokeStore.addInstrumental(asset)
    }
    processLog(`已接收产物：${asset.name}`, 'ok')
    handoffAsset = asset
    handoffPrompt.value = separatedHandoffPrompt(asset.name, isVocal ? 'vocals' : 'instrumental')
  }
}

function startSeparation(key: SepTaskKey) {
  const def = sepDefs.find(item => item.key === key)
  if (def?.disabled) {
    processLog(`${def.title}：${def.tip || '暂不支持'}`, 'error')
    return
  }
  if (sepStatus[key].status === 'running' || sepStatus[key].status === 'queued') return
  if (!sepInput.value) {
    processLog('请先选择需要分离的音频素材', 'error')
    return
  }
  sepStatus[key].status = 'queued'
  sepStatus[key].message = '等待中'
  sepQueue.value.push(key)
  sepLoading.value = true
  void runSepQueue()
}

async function runSepQueue() {
  if (sepTask.value) return
  const key = sepQueue.value.shift()
  if (!key) {
    sepTaskKey.value = null
    sepLoading.value = false
    return
  }
  sepTaskKey.value = key
  sepStatus[key].status = 'running'
  sepStatus[key].message = '正在处理'
  sepPercent.value = 0
  sepStage.value = sepStages[0]
  sepFile.value = `krok_local_${key}_${Date.now().toString(36)}`
  let finished = false
  let taskRef: KaraokeTask | null = null
  const finish = (ok: boolean, message: string) => {
    if (finished) return
    finished = true
    sepStatus[key].status = ok ? 'done' : 'error'
    sepStatus[key].message = message
    sepStatus[key].percent = ok ? 100 : sepPercent.value
    if (ok) sepPercent.value = 100
    processLog(`${sepDefs.find(def => def.key === key)?.title ?? key}：${message}`, ok ? 'ok' : 'error')
    if (taskRef) taskRef.stop()
    sepTask.value = null
    stopSepTimer()
    void runSepQueue()
  }
  try {
    taskRef = await startKaraokeTask('separate_start', {
      input: sepInput.value?.path,
      model: sepModel.value,
      outFormat: sepOutFormat.value,
      outDir: sepOutDir.value,
      tasks: [key],
    }, (ev) => {
      if (ev.type === 'task_progress') {
        const percent = Number(ev.payload?.percent ?? sepPercent.value)
        sepPercent.value = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : sepPercent.value))
        sepStatus[key].percent = sepPercent.value
        const message = eventMessage(ev)
        if (message) sepStage.value = inferStage(message)
      } else if (ev.type === 'task_done') {
        routeSepOutputs(key, ev)
        finish(true, '分离完成')
      } else if (ev.type === 'error') {
        finish(false, eventMessage(ev) || '分离失败')
      }
    })
    sepTask.value = taskRef
    startSepTimer()
    if (finished) {
      taskRef.stop()
      sepTask.value = null
      void runSepQueue()
    }
  } catch (error) {
    finish(false, `分离失败：${errText(error)}`)
  }
}

function stopSeparation() {
  const task = sepTask.value
  if (!task) return
  void invoke('cancel_task', { taskId: task.taskId }).catch(() => { /* 忽略取消失败 */ })
  task.stop()
  sepTask.value = null
  sepQueue.value = []
  if (sepTaskKey.value) sepStatus[sepTaskKey.value].status = 'cancelled'
  sepTaskKey.value = null
  sepLoading.value = false
  stopSepTimer()
  processLog('分离任务已停止', 'info')
}

onMounted(() => {
  void requestWaveform(false)
  void registerDropZone()
  window.addEventListener('keydown', handleShortcut)
})

onBeforeUnmount(() => {
  unlistenDrop?.()
  stopPlayback()
  releasePreviewAudio()
  stopSepTimer()
  exportTask?.stop()
  sepTask.value?.stop()
  window.removeEventListener('keydown', handleShortcut)
})

watch([() => karaokeStore.video?.path, () => karaokeStore.audio?.path], () => {
  // 换素材相当于重新载入波形：偏移、播放头与尾裁点全部回到初始状态。
  stopPlayback()
  releasePreviewAudio()
  offsetMs.value = 0
  playheadMs.value = 0
  trimEndMs.value = null
  buildPeaks()
  void requestWaveform(false)
})

/** 单个槽位清空：只移除那一条素材，另一条保留（参考软件的 removeRequested）。 */
function clearMaterial(key: 'video' | 'audio') {
  const asset = key === 'video' ? videoAsset.value : audioAsset.value
  if (!asset) return
  karaokeStore.handoff(key, null)
  processLog(`已移除${key === 'video' ? '字幕视频' : '原唱音源'}：${asset.name}`, 'info')
}

function clearMaterials() {
  if (!materialCount.value) return
  // 上游 _clear_alignment_inputs：任务进行中不允许清空，并停试听、清波形与日志。
  if (alignRunning.value || exporting.value) {
    processLog('当前对齐任务还在处理中，请稍后再清空', 'error')
    return
  }
  stopPlayback()
  releasePreviewAudio()
  karaokeStore.handoff('video', null)
  karaokeStore.handoff('audio', null)
  buildPeaks()
  karaokeStore.clearLogs()
  alignProgress.value = 0
  alignMessage.value = '准备生成波形'
  processLog('已清空对齐素材', 'info')
}
</script>

<template>
  <div class="k-process">
    <div class="k-tabs k-process__tabs">
      <button class="k-tab" :class="{ 'k-tab--active': tab === 'align' }" @click="tab = 'align'">波形对齐</button>
      <button class="k-tab" :class="{ 'k-tab--active': tab === 'separate' }" @click="tab = 'separate'">音频分离</button>
      <button class="k-tab" :class="{ 'k-tab--active': tab === 'merge' }" @click="tab = 'merge'">音频合成</button>
    </div>

    <div v-if="tab === 'align'" class="k-process__align-pane">
      <div class="k-col k-process__align">
      <KaraokeCard title="素材输入" inline-sub>
        <template #sub>
          <span class="k-material-status" :class="`k-material-status--${materialStatus.tone}`">{{ materialStatus.text }}</span>
        </template>
        <template #actions>
          <button v-if="materialStatus.clearVisible" class="k-btn k-btn--ghost" @click="clearMaterials">清空</button>
          <button class="k-btn k-btn--ghost k-material-settings" type="button" title="波形对齐设置" aria-label="波形对齐设置" @click="settingsOpen = true">⚙</button>
        </template>
        <div class="k-assets">
          <AlignDropCard
            kind="video"
            :asset="videoAsset"
            :mode="videoCardMode"
            formats="支持 mkv / mp4 / mov / avi"
            :drop-active="dropActive"
            :drop-rejected="dropRejected"
            :missing-text="materialCount === 1 && !videoAsset ? '还需导入字幕视频' : ''"
            @pick="pickVideo"
            @clear="clearMaterial('video')"
          />
          <AlignDropCard
            kind="audio"
            :asset="audioAsset"
            :mode="audioCardMode"
            formats="支持 flac / wav / mp3 / m4a / aac / ape / alac / mkv / mp4（视频自动提取音轨）"
            :drop-active="dropActive"
            :drop-rejected="dropRejected"
            :missing-text="materialCount === 1 && !audioAsset ? '还需导入原唱音频' : ''"
            @pick="pickAlignAudio"
            @clear="clearMaterial('audio')"
          />
        </div>
      </KaraokeCard>

      <div class="k-card k-toolbar">
        <div class="k-row k-row--wrap">
          <button class="k-btn" :disabled="!canGenerateWaveform" @click="generateWaveform">♫ 生成波形</button>
          <button class="k-btn k-btn--primary" :disabled="!canAutoAlign" @click="autoAlign">⇄ 自动对齐</button>
          <button class="k-btn" :disabled="!canPreview && !playing" @click="togglePlay">{{ playing ? '⏹ 停止' : (previewPreparing ? '准备中…' : '▶ 播放') }}</button>
          <button class="k-btn k-btn--ghost k-toolbar__icon" :class="{ 'k-toolbar__icon--off': muted }" type="button" :title="muted ? '取消静音' : '静音'" :aria-label="muted ? '取消静音' : '静音'" @click="muted = !muted">{{ muted ? '🔇' : '🔊' }}</button>
          <input v-model.number="volume" class="k-range k-toolbar__range" type="range" min="0" max="100" :title="`音量 ${volume}%`" />
          <span class="k-spacer" />
          <button class="k-btn" @click="waveRef?.resetView()">⏮ 回到开头</button>
          <button class="k-btn" @click="waveRef?.jumpToEnd()">⏭ 跳到末尾</button>
          <button
            class="k-btn k-btn--ghost"
            type="button"
            :title="alignDragMode === 'pan' ? '当前：平移视图，Alt+V 切换为移动偏移' : '当前：移动偏移，Alt+V 切换为平移视图'"
            @click="toggleDragMode"
          >{{ alignDragMode === 'pan' ? '✋ 平移视图' : '↔ 移动偏移' }}</button>
          <span class="k-zoom" :title="`缩放：${Math.round(currentPps)} 像素/秒（也可用滚轮）`">
            <button class="k-toolbar__icon" type="button" aria-label="缩小" @click="waveRef?.zoomOut()">🔍−</button>
            <input
              v-model.number="zoomSlider"
              class="k-range k-zoom__range"
              type="range"
              :min="ALIGN_ZOOM_SLIDER_MIN"
              :max="ALIGN_ZOOM_SLIDER_MAX"
              step="1"
              aria-label="缩放"
            />
            <button class="k-toolbar__icon" type="button" aria-label="放大" @click="waveRef?.zoomIn()">🔍＋</button>
          </span>
          <span v-if="alignBusy" class="k-toolbar__progress" :title="`任务进度 ${Math.round(alignProgress * 100)}%`">
            <i :style="{ width: `${Math.round(alignProgress * 100)}%` }" />
          </span>
          <span class="k-hint k-toolbar__msg" :class="{ 'k-toolbar__msg--error': alignMessageError }">{{ alignMessage }}</span>
        </div>
      </div>

      <div class="k-process__wave-grid">
        <KaraokeCard title="波形工作区">
          <template #actions>
            <button class="k-btn k-btn--ghost" title="适应窗口" @click="waveRef?.fit()">⛶</button>
          </template>
          <div class="k-wave">
            <AlignWaveform
              ref="waveRef"
              v-model:offset-ms="offsetMs"
              v-model:playhead-ms="playheadMs"
              :video-peaks="videoPeaks"
              :audio-peaks="audioPeaks"
              :video-ms="videoMs"
              :audio-ms="audioMs"
              :target="alignTarget"
              :trim-end-ms="trimEndMs"
              :drag-mode="alignDragMode"
              @zoom="currentPps = $event"
            />
            <div v-if="!videoPeaks.length && !audioPeaks.length" class="k-wave__empty">
              <span>导入字幕视频与原唱音源后，点击「生成波形」即可在此查看对齐视图</span>
              <div class="k-row k-row--wrap k-wave__empty-actions" :class="{ 'k-wave__empty-actions--drop': dropActive }">
                <button class="k-btn k-btn--accent" type="button" @click="pickVideo">选择字幕视频</button>
                <button class="k-btn k-btn--accent" type="button" @click="pickAlignAudio">选择原唱音源</button>
                <span v-if="videoAsset || audioAsset" class="k-hint">已导入 {{ (videoAsset ? 1 : 0) + (audioAsset ? 1 : 0) }}/2</span>
              </div>
            </div>
          </div>
          <div class="k-nudge">
            <button class="k-btn k-btn--ghost" type="button" :disabled="!hasWaveforms" @click="nudgeOffset(-0.1)">-0.1</button>
            <button class="k-btn k-btn--ghost" type="button" :disabled="!hasWaveforms" @click="nudgeOffset(-0.01)">-0.01</button>
            <button class="k-btn" type="button" :disabled="!hasWaveforms" @click="resetOffset">归零</button>
            <button class="k-btn k-btn--ghost" type="button" :disabled="!hasWaveforms" @click="nudgeOffset(0.01)">+0.01</button>
            <button class="k-btn k-btn--ghost" type="button" :disabled="!hasWaveforms" @click="nudgeOffset(0.1)">+0.1</button>
            <span class="k-hint k-mono">当前 {{ offsetLabel }}</span>
          </div>
        </KaraokeCard>

        <div
          class="k-col k-process__right"
          :style="{ '--k-align-accent': alignTarget === 'subtitle' ? 'var(--k-red)' : 'var(--k-blue)' }"
        >
          <KaraokeCard title="对齐控制" class="k-align-control">
            <div class="k-seg">
              <button
                class="k-seg__btn"
                :class="{ 'k-seg__btn--active': alignTarget === 'subtitle' }"
                @click="alignTarget = 'subtitle'"
              >对齐字幕视频</button>
              <button
                class="k-seg__btn"
                :class="{ 'k-seg__btn--active': alignTarget === 'vocals' }"
                @click="alignTarget = 'vocals'"
              >对齐原唱音频</button>
            </div>
            <p v-if="!videoAsset || !audioAsset" class="k-hint k-align-placeholder">请先导入素材并生成波形</p>
            <template v-else-if="alignTarget === 'subtitle'">
              <div class="k-row k-row--wrap k-control-line">
                <span class="k-label">片头：</span>
                <button
                  v-for="option in headModes"
                  :key="option.value"
                  class="k-btn"
                  :class="{ 'k-btn--align': headMode === option.value }"
                  :disabled="option.disabled"
                  :title="option.disabled
                    ? (offsetMs < 0 ? '视频提前（负偏移）时只能裁剪片头' : '视频延后（正偏移）时只能补画面')
                    : ''"
                  @click="headMode = option.value"
                >{{ option.label }}</button>
              </div>
              <div class="k-row k-row--wrap k-control-line">
                <span class="k-label">片尾：</span>
                <button class="k-btn" :class="{ 'k-btn--align': tailMode === 'none' }" @click="tailMode = 'none'">不处理</button>
                <button class="k-btn" :class="{ 'k-btn--align': tailMode === 'audio-end' }" @click="tailMode = 'audio-end'">找到音频末尾</button>
              </div>
              <div class="k-row k-row--wrap k-control-line">
                <button class="k-btn" :disabled="!hasWaveforms || alignTarget !== 'subtitle'" @click="setTrimEnd">设置尾裁点</button>
                <button class="k-btn k-btn--ghost" :disabled="!hasWaveforms || alignTarget !== 'subtitle' || trimEndMs === null" @click="clearTrimEnd">清除尾裁点</button>
                <span class="k-hint">{{ trimEndMs === null ? '未设置' : fmtTime(trimEndMs) }}</span>
              </div>
              <div class="k-row k-row--wrap k-control-line">
                <span class="k-label">编码：</span>
                <label class="k-check"><input v-model="encoder" type="radio" value="software" /> 软编(CPU)</label>
                <label class="k-check"><input v-model="encoder" type="radio" value="hardware" /> 硬编(GPU)</label>
              </div>
              <div class="k-row k-row--wrap k-control-line">
                <label class="k-check"><input v-model="reencode" type="checkbox" /> 重编码1080p60</label>
                <label class="k-check"><input v-model="keepAudio" type="checkbox" /> 保留源音轨</label>
              </div>
            </template>
            <div v-else class="k-align-offset">
              <span class="k-align-offset__title">原唱音源偏移</span>
              <b class="k-align-offset__value">{{ offsetLabel }}</b>
            </div>
          </KaraokeCard>

          <KaraokeCard title="导出">
            <template #actions>
              <button class="k-btn k-btn--ghost" type="button" title="波形对齐设置" @click="settingsOpen = true">⚙</button>
            </template>
            <div v-if="videoAsset && audioAsset" class="k-export__name">
              <span class="k-label">命名规则</span>
              <span class="k-hint k-mono">{{ activeTemplate }}</span>
              <span class="k-hint k-mono">预览：{{ alignedNamePreview }}</span>
              <span class="k-hint" :title="alignOutDir">输出到：{{ alignOutDir || '未设置（请在波形对齐设置里指定）' }}</span>
            </div>
            <div class="k-export__time">
              预计时长 <b>{{ durationKnown ? fmtTime(projectedDuration) : '——:——' }}</b>
              <span class="k-hint">{{ durationKnown
                ? `（原始 ${fmtTime(exportKind === 'wav' ? audioMs : videoMs)}）`
                : '（时长未知）' }}</span>
            </div>
            <button
              class="k-btn k-export__go k-btn--align"
              :disabled="!canExportAligned"
              :title="playing ? '播放预览期间不能导出，请先停止播放' : (hasWaveforms ? '' : '请先生成波形')"
              @click="exportAligned"
            >{{ exportLabel }}</button>
            <KaraokeTaskBar
              v-if="exporting || exportPercent > 0 || exportMessage"
              :running="exporting"
              :percent="exportPercent"
              :message="exportMessage"
              @stop="stopExport"
            />
            <div class="k-row k-row--wrap">
              <button class="k-btn k-btn--ghost" :disabled="!exporting" @click="stopExport">✕ 停止导出</button>
              <button class="k-btn" :disabled="!hasWaveforms" @click="openAlignFolder">打开输出目录</button>
            </div>
          </KaraokeCard>
        </div>
      </div>

      <KaraokeLog
        class="k-process__log"
        title="对齐日志"
        :lines="alignLogs"
        :defaultCollapsed="true"
        @clear="alignLogs = []"
      />
      </div>
    </div>

    <div v-else-if="tab === 'separate'" class="k-col k-process__sep">
      <div v-if="sepLoading" class="k-notice">
        <span class="k-notice__icon">ⓘ</span>
        <div>
          <b>正在加载模型</b>
          <div class="k-hint">服务正在加载或切换模型</div>
        </div>
        <span class="k-spacer" />
        <button class="k-btn k-btn--ghost" @click="sepBannerOpen = !sepBannerOpen">{{ sepBannerOpen ? '⌃' : '⌄' }}</button>
      </div>

      <div class="k-row k-row--wrap k-sep__top">
        <KaraokeCard title="音频素材" class="k-sep__source">
          <template #actions>
            <button class="k-btn k-btn--ghost" @click="sepInput = null">✕</button>
          </template>
          <div v-if="sepInput" class="k-sep__asset">
            <span class="k-sep__check">✓</span>
            <div class="k-col">
              <b>{{ sepInput.name }}</b>
              <span class="k-hint k-mono">{{ sepInput.path }}</span>
            </div>
            <button class="k-btn" @click="pickSepInput">更换</button>
          </div>
          <button v-else class="k-btn k-btn--accent" @click="pickSepInput">选择音频素材</button>
        </KaraokeCard>

        <KaraokeCard title="输出设置" class="k-sep__out">
          <template #actions>
            <button class="k-btn k-btn--ghost" @click="chooseSepOutDir" title="浏览输出目录">📁</button>
          </template>
          <div class="k-row k-row--wrap k-sep__out-row">
            <input v-model="sepOutDir" class="k-input k-sep__dir" placeholder="选择输出目录（默认同素材目录）" />
            <button class="k-btn" @click="chooseSepOutDir">浏览</button>
          </div>
          <div class="k-row k-row--wrap k-sep__out-row">
            <span class="k-label">输出格式</span>
            <select v-model="sepOutFormat" class="k-select k-sep__format">
              <option value="wav">WAV（无损）</option>
              <option value="flac">FLAC（无损压缩）</option>
            </select>
          </div>
        </KaraokeCard>
      </div>

      <div class="k-sep__tasks">
        <KaraokeCard
          v-for="def in sepDefs"
          :key="def.key"
          class="k-sep__task"
          :title="def.title"
        >
          <template #actions>
            <span class="k-tag" :class="sepStatusClass(def.key)">{{ sepStatusLabel(def.key) }}</span>
          </template>
          <button
            class="k-sep__task-pick"
            :disabled="def.disabled || sepStatus[def.key].status === 'running'"
            :title="def.tip || ''"
            @click="startSeparation(def.key)"
          >
            <span class="k-sep__box">{{ sepStatus[def.key].status === 'done' ? '✓' : '' }}</span>
            <span>{{ def.icon }} {{ def.title }}</span>
          </button>
          <p class="k-hint k-sep__desc">{{ def.desc }}</p>
          <div v-if="def.tip" class="k-hint">{{ def.tip }}</div>
          <div v-else class="k-hint">预计输出 1 个文件：{{ def.output }}</div>
          <div class="k-hint">任务进行中，无法更改选择</div>
        </KaraokeCard>
      </div>

      <div class="k-hint k-sep__queue">正在执行 {{ sepQueue.length + (sepTask ? 1 : 0) }} / {{ sepDefs.length }} 个任务</div>

      <KaraokeLog :lines="sepLogs" @clear="sepLogs = []" />

      <KaraokeCard title="任务进度">
        <template #actions>
          <button class="k-btn k-btn--ghost" :disabled="!sepTask" @click="stopSeparation">✕ 停止任务</button>
        </template>
        <div class="k-row k-row--wrap k-sep__progress-head">
          <span>当前任务：{{ currentSepTitle }}（第 {{ currentSepNumber }} / 共 {{ sepDefs.length }} 个）</span>
          <span class="k-spacer" />
          <span class="k-hint">已用时 {{ sepElapsed }}</span>
          <button class="k-btn" @click="openSepFolder">打开输出目录</button>
        </div>
        <div class="k-sep__stage-list">
          <button
            v-for="(stage, index) in sepStages"
            :key="stage"
            class="k-stage"
            :class="{ 'k-stage--done': index < activeStageIndex, 'k-stage--active': index === activeStageIndex }"
            @click="sepStage = stage"
          >
            <i class="k-stage__dot" />{{ stage }}
          </button>
        </div>
        <div class="k-progress k-sep__progress"><i :style="{ width: `${sepPercent}%` }" /></div>
        <div class="k-row k-row--wrap k-hint k-sep__progress-foot">
          <span>已处理 {{ fmtClock(sepPlayedMs / 1000) }} / {{ fmtClock(sepDurationMs / 1000) }}（{{ Math.round(sepPercent) }}%）</span>
          <span class="k-spacer" />
          <span class="k-mono">{{ sepFile || '当前文件：等待任务开始' }}</span>
        </div>
      </KaraokeCard>
    </div>

    <div v-else class="k-col k-process__merge">
      <AudioMergeStep />
    </div>
  </div>
  <HandoffConfirm :prompt="handoffPrompt" @confirm="applyHandoff" @dismiss="dismissHandoff" />
  <AlignSettingsDialog
    :open="settingsOpen"
    :initial="alignSettings"
    :video-dir="videoDir"
    @close="settingsOpen = false"
    @save="applyAlignSettings"
  />
</template>

<style scoped>
.k-process { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
.k-process__tabs { padding: 2px 0; }
.k-process__align, .k-process__sep, .k-process__merge { flex: 1 1 auto; min-height: 0; }
/* 对齐页：上半区可滚动，日志独立固定在底部，标题永远可见。 */
.k-process__align-pane { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
.k-process__align { flex: 1 1 auto; min-height: 0; overflow-y: auto; }
.k-assets { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; align-items: stretch; }
.k-material-status { font-size: 11px; font-weight: 600; padding: 1px 8px; border-radius: 99px; }
.k-material-status--warn {
  color: var(--k-red);
  background: color-mix(in srgb, var(--k-red) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--k-red) 30%, transparent);
}
.k-material-status--plain { color: var(--k-text); }
.k-material-status--muted { color: var(--k-muted); }
.k-material-settings { font-size: 13px; line-height: 1; padding: 4px 7px; }
.k-wave__empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; text-align: center; color: var(--k-muted); font-size: 12px; pointer-events: none; }
/* 上游 AlignNudgePanel：波形卡右下角的微调按钮条。 */
.k-nudge { display: flex; justify-content: flex-end; align-items: center; gap: 6px; padding-top: 8px; flex-wrap: wrap; }
.k-wave__empty-actions { justify-content: center; pointer-events: auto; }
.k-wave__empty-actions--drop .k-btn { border-color: var(--k-accent); background: var(--k-accent-soft); }
.k-process__log { margin-top: 10px; flex: 0 0 auto; }
.k-process__log :deep(.k-log-card__head) { margin-bottom: 6px; }
/* 与上游 align_log.setMinimumHeight(120) 一致，展开后在正常流里向下撑高页面。 */
.k-process__log :deep(.k-log) { min-height: 120px; max-height: 180px; }
.k-toolbar { padding: 8px 10px; }
.k-range { width: 62px; accent-color: var(--k-accent); }
.k-toolbar__range { width: 56px; }
.k-toolbar__icon {
  padding: 2px 4px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--k-muted);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.k-toolbar__icon:hover { color: var(--k-accent); background: var(--k-card-2); }
.k-toolbar__icon--off { color: var(--k-red); }
.k-zoom { display: inline-flex; align-items: center; gap: 2px; }
.k-zoom__range { width: 96px; accent-color: var(--k-accent); }
.k-spacer { flex: 1; }
.k-toolbar__progress {
  display: block;
  width: 96px;
  height: 6px;
  border-radius: 99px;
  background: var(--k-card-2);
  overflow: hidden;
  flex: 0 0 auto;
}
.k-toolbar__progress > i {
  display: block;
  height: 100%;
  border-radius: 99px;
  background: var(--k-accent);
  transition: width 0.2s;
}
.k-toolbar__msg { color: var(--k-muted); }
.k-toolbar__msg--error { color: var(--k-red); }
/* 右栏与上游 right_sidebar.setFixedWidth(380) 接近，避免命名规则/输出路径被挤。 */
/* 高度由右栏内容自然撑开（与上游同高），不再固定高度把导出卡挤出去。 */
.k-process__wave-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(320px, 380px); gap: 10px; align-items: stretch; flex: 0 0 auto; min-height: 440px; }
.k-process__wave-grid > .k-card { display: flex; flex-direction: column; }
.k-process__wave-grid :deep(.k-wave) { min-height: 220px; }
/* 波形区固定高度、右栏同高；日志在下方正常流里，展开时整页变高而不是压缩波形。 */
.k-process__right { min-width: 0; }
.k-process__right > .k-card:first-child { flex: 0 0 auto; }
.k-process__right > .k-card:last-child { flex: 1 1 auto; display: flex; flex-direction: column; }
.k-align-control :deep(.k-card__head) { margin-bottom: 10px; }
.k-seg { display: flex; border: 1px solid var(--k-border); border-radius: 8px; overflow: hidden; margin-bottom: 12px; }
.k-seg__btn {
  flex: 1;
  padding: 8px 10px;
  border: 0;
  background: transparent;
  color: var(--k-text);
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}
/* 激活项本身是 accent 底色，hover 不能再把文字改成 accent，否则红底红字看不见。 */
.k-seg__btn:not(.k-seg__btn--active):hover { color: var(--k-align-accent); }
.k-seg__btn--active:hover { color: var(--surface-1); }
.k-seg__btn--active { background: var(--k-align-accent); color: var(--surface-1); font-weight: 600; }
.k-btn--align { background: var(--k-align-accent); border-color: var(--k-align-accent); color: var(--surface-1); font-weight: 600; }
.k-btn--align:disabled { opacity: 0.45; }
.k-align-placeholder { margin: 10px 0 4px; }
.k-align-offset {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 168px;
  padding: 18px 12px;
  border: 1px solid var(--k-border);
  border-radius: 8px;
}
.k-align-offset__title { font-size: 13px; color: var(--k-text); }
.k-align-offset__value {
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 30px;
  font-weight: 600;
  color: var(--k-align-accent);
  line-height: 1.1;
}
.k-control-line { padding-top: 2px; }
.k-check { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; cursor: pointer; }
.k-export__name { display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px; }
.k-export__time { text-align: center; font-size: 14px; }
.k-export__time b { font-size: 20px; font-weight: 600; }
.k-export__go { width: 100%; margin-top: 8px; }
/* 禁用时按参考项目显示为灰色实按钮，而不是「淡红」：播放预览/导出中/缺素材都不可点。 */
.k-export__go:disabled {
  opacity: 1;
  background: var(--k-card-3);
  border-color: var(--k-border);
  color: var(--k-muted);
  font-weight: 400;
  cursor: not-allowed;
}
.k-notice { display: flex; align-items: center; gap: 10px; padding: 9px 12px; border: 1px solid var(--k-border); border-radius: 8px; background: var(--k-card-2); }
.k-notice__icon { color: var(--k-blue); font-size: 16px; }
.k-sep__top > * { flex: 1; min-width: 240px; }
.k-sep__asset { display: flex; align-items: center; gap: 10px; padding: 10px; border: 1px solid var(--k-accent); border-radius: 6px; background: var(--k-accent-soft); }
.k-sep__asset .k-col { flex: 1; min-width: 0; }
.k-sep__asset span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-sep__check { width: 22px; height: 22px; flex: 0 0 auto; border: 1px solid var(--k-accent); border-radius: 50%; display: grid; place-items: center; color: var(--k-accent); }
.k-sep__out-row { padding-bottom: 4px; }
.k-sep__dir { flex: 1; min-width: 150px; }
.k-sep__format { width: 150px; }
.k-sep__tasks { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.k-sep__task-pick { display: flex; align-items: center; gap: 6px; width: 100%; padding: 6px 8px; background: transparent; border: 1px solid var(--k-border); border-radius: 6px; color: var(--k-text); cursor: pointer; font-size: 11px; }
.k-sep__task-pick:disabled { opacity: 0.6; cursor: not-allowed; }
.k-sep__box { width: 14px; height: 14px; border: 1px solid var(--k-border); border-radius: 4px; display: grid; place-items: center; color: var(--k-accent); font-size: 10px; }
.k-sep__desc { margin: 8px 0 6px; }
.k-sep__queue { text-align: right; }
.k-sep__stage-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 4px; margin: 8px 0; }
.k-stage { display: flex; align-items: center; gap: 6px; padding: 3px 4px; border: 0; background: transparent; color: var(--k-muted); cursor: pointer; font-size: 11px; text-align: left; }
.k-stage__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--k-border); flex: 0 0 auto; }
.k-stage--done { color: var(--k-green); }
.k-stage--done .k-stage__dot { background: var(--k-green); }
.k-stage--active { color: var(--k-blue); }
.k-stage--active .k-stage__dot { background: var(--k-blue); box-shadow: 0 0 0 3px rgba(91, 156, 255, 0.2); }
.k-sep__progress { margin-top: 6px; }
.k-sep__progress-foot { margin-top: 6px; }
.k-handoff-mask { position: fixed; inset: 0; z-index: 80; display: grid; place-items: center; background: rgba(0, 0, 0, 0.42); }
.k-handoff { width: min(440px, calc(100vw - 32px)); padding: 18px; border: 1px solid var(--k-border); border-radius: 12px; background: var(--k-card); box-shadow: 0 16px 48px rgba(0, 0, 0, 0.3); color: var(--k-text); }
.k-handoff__title { font-size: 14px; font-weight: 600; margin-bottom: 6px; }
.k-handoff__source { font-size: 11px; color: var(--k-muted); margin-bottom: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-handoff__options { display: grid; gap: 8px; }
.k-handoff__option { display: grid; gap: 3px; padding: 10px 12px; border: 1px solid var(--k-border); border-radius: 8px; background: var(--k-card-2); color: var(--k-text); text-align: left; cursor: pointer; }
.k-handoff__option:hover { border-color: var(--k-accent); }
.k-handoff__label { font-size: 12px; font-weight: 600; }
.k-handoff__label small { color: var(--k-accent); font-weight: 400; }
.k-handoff__detail { font-size: 10px; color: var(--k-muted); }
.k-handoff__dismiss { margin-top: 12px; width: 100%; }
@media (max-width: 1100px) {
  .k-process__wave-grid { grid-template-columns: minmax(0, 1fr); }
  .k-sep__tasks { grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); }
}
</style>
