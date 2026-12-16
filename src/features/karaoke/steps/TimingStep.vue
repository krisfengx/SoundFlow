<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { convertFileSrc } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { open as openFileDialog } from '@tauri-apps/plugin-dialog'
import { karaokeStore, type KAsset } from '@/features/karaoke/store'
import { useSettingsStore } from '@/stores/settings'
import type { KRole, KTrack, KChar, KLine } from '@/features/karaoke/engine/types.ts'
import {
  wipeRatio, nextPunchedStart, wipeGradient,
} from '@/features/karaoke/engine/lyricsWipe.ts'
import {
  applyGuideCandidates, DEFAULT_GUIDE_PARAMS, preflightCandidate, scanGuideCandidates,
  type GuideCandidate, type GuideParams,
} from '@/features/karaoke/engine/autoGuide.ts'
import {
  makeEmptyTrack, cloneTrack, parseLrc, parseNicokara, parseBracketWordLrc,
  punchChar, moveBoundary, evenLine, shiftTrack,
  assignRoleByParentheses, autoRuby,
  insertSpace, insertBlankLine, mergeLineUp, removeLine,
} from '@/features/karaoke/engine/timing.ts'
import {
  adjustRawTimestamps, appendTrack, applyRuby, applySinger, assignSingersByLine,
  autoInsertGuideChars, batchReplace, completeTimestamps, convertRubyToRomaji, deleteRuby, deleteTimestamps,
  DEFAULT_COMPLETE_OPTIONS, DEFAULT_SEPARATE_OPTIONS, fillMissingTimestamps,
  insertGuideChars, insertInterludeGuides, replaceChar, replaceLineText, rubyCandidates,
  separateSymbolTimestamps, timingStats,
  type BatchCharEdit, type CompleteTimestampOptions, type SeparateSymbolOptions,
  type RubyKind, type TrackScope,
} from '@/features/karaoke/engine/timingTools.ts'
import { pinyinDictionary } from '@/features/karaoke/engine/pinyinDictionary.ts'
import {
  DEFAULT_WAVE_SETTINGS, isDownbeat, readWaveSettings, writeWaveSettings,
  type WaveSettings,
} from '@/features/karaoke/engine/waveSettings.ts'
import {
  computeSpectrogram, mixdownToMono, resampleLinear, type SpectrogramData,
} from '@/features/karaoke/engine/spectrogram.ts'
import { modelForChoice, runAiTiming } from '@/features/karaoke/engine/aiTiming.ts'
import { buildProjectPayload, loadKaraokeProject, saveKaraokeProject, parseProjectFile } from '@/features/karaoke/engine/project'
import {
  applyRomajiRuby, pitchPreservingPlayback, fromKirakara, fromKra, fromSrt, fromTtml, fromTxt2Ass,
  type TimingExportFormat,
} from '@/features/karaoke/engine/timingExport.ts'
import { startKaraokeTask, pickMediaFile, eventMessage, type KaraokeTask } from '@/features/karaoke/api'
import KaraokeTaskBar from '@/features/karaoke/components/KaraokeTaskBar.vue'
import TimingExportDialog from '@/features/karaoke/components/TimingExportDialog.vue'
import TimingWaveSettings from '@/features/karaoke/components/TimingWaveSettings.vue'
import TimingAiDialog from '@/features/karaoke/components/TimingAiDialog.vue'
import TimingExportPanel from '@/features/karaoke/components/TimingExportPanel.vue'
import TimingSingersPanel from '@/features/karaoke/components/TimingSingersPanel.vue'
import type { AiAlignChoice } from '@/features/karaoke/engine/aiTiming.ts'

type DialogKind = 'char' | 'line' | 'batch' | 'range' | 'roles' | 'singers' | 'text' | 'find' | 'timestamp' | 'guide' | 'complete' | 'separate' | null

const RECENT_PROJECTS_KEY = 'soundflow:karaoke:recentProjects'

const track = ref<KTrack>(makeEmptyTrack())
const settings = useSettingsStore()
const router = useRouter()
const punched = ref<Set<string>>(new Set())
const currentLine = ref(0)
const currentWord = ref(0)
const currentMs = ref(0)
const totalMs = ref(0)
const playing = ref(false)
type PlaybackState = 'ready' | 'playing' | 'paused' | 'stopped' | 'finished' | 'range_finished'
const playbackState = ref<PlaybackState>('ready')
const PLAYBACK_STATE_TEXT: Record<PlaybackState, string> = {
  ready: '就绪',
  playing: '播放中',
  paused: '已暂停',
  stopped: '已停止',
  finished: '播放完毕',
  range_finished: '已到达锁定终点',
}
const speed = ref(1)
const volume = ref(80)
const keysound = ref(localStorage.getItem('soundflow:karaoke:keysound') !== '0')
function toggleKeysound(): void {
  keysound.value = !keysound.value
  try { localStorage.setItem('soundflow:karaoke:keysound', keysound.value ? '1' : '0') } catch { /* 忽略 */ }
}
const globalOffset = ref(0)
type ScrollMode = 'auto' | 'always' | 'never'
const SCROLL_MODE_KEY = 'soundflow:karaoke:scrollMode'
const scrollMode = ref<ScrollMode>(
  (localStorage.getItem(SCROLL_MODE_KEY) as ScrollMode) || 'auto',
)
const autoScroll = computed(() => scrollMode.value !== 'never')
const scrollModeLabel = computed(() => (
  scrollMode.value === 'always' ? '始终滚动' : scrollMode.value === 'never' ? '从不滚动' : '自动滚动'
))
function cycleScrollMode(): void {
  const modes: ScrollMode[] = ['auto', 'always', 'never']
  scrollMode.value = modes[(modes.indexOf(scrollMode.value) + 1) % modes.length]
  try { localStorage.setItem(SCROLL_MODE_KEY, scrollMode.value) } catch { /* 忽略 */ }
}
/** 参考项目 transport 的播放区间：A/B 锁定后循环。 */
const rangeStartMs = ref<number | null>(null)
const rangeEndMs = ref<number | null>(null)
/** 全局撤销/重做（参考项目 _on_undo/_on_redo）。 */
const undoStack: KTrack[] = []
const redoStack: KTrack[] = []
let restoringHistory = false
const showRuby = ref(true)
const aiRunning = ref(false)
const aiPercent = ref(0)
const aiMessage = ref('')
const exportDialogOpen = ref(false)
/** 打轴 / 导出 / 演唱者三个子页面，对应参考项目左侧竖栏。 */
const timingView = ref<'timing' | 'export' | 'singers'>('timing')
const romajiHistory = ref<KTrack[]>([])
let pitchWarningShown = false
const audioEl = ref<HTMLAudioElement | null>(null)
const waveCanvas = ref<HTMLCanvasElement | null>(null)
const lyricsScroll = ref<HTMLDivElement | null>(null)
let resizeObserver: ResizeObserver | null = null

const waveSettings = ref<WaveSettings>(readWaveSettings())
const waveSettingsOpen = ref(false)
/** 波形区右侧开关控制波形显示；齿轮仍打开高级设置（含节拍器）。 */
const waveformVisible = ref(true)
function toggleWaveform(): void {
  waveformVisible.value = !waveformVisible.value
  if (waveformVisible.value) void nextTick(drawWave)
}
const aiOpen = ref(false)
const concatBusy = ref(false)
const openMenu = ref<string | null>(null)
const dialog = ref<DialogKind>(null)
const dialogText = ref('')
const dialogText2 = ref('')
const batchRuby = ref('')
const batchCheckpoints = ref('')
const batchLinked = ref(false)
const guideParams = ref<GuideParams>({ ...DEFAULT_GUIDE_PARAMS })
const guideCandidates = ref<GuideCandidate[]>([])
const selectedGuideCandidates = ref<Set<string>>(new Set())
const completeOptions = ref<CompleteTimestampOptions>({ ...DEFAULT_COMPLETE_OPTIONS, scopeTypes: [...DEFAULT_COMPLETE_OPTIONS.scopeTypes] })
const separateOptions = ref<SeparateSymbolOptions>({ ...DEFAULT_SEPARATE_OPTIONS })
interface Toast { id: number; text: string; level: string; sticky?: boolean }
const toasts = ref<Toast[]>([])
let toastId = 0
function pushToast(text: string, level = 'info', sticky = false): number {
  const id = ++toastId
  toasts.value = [...toasts.value, { id, text, level, sticky }].slice(-4)
  if (!sticky) window.setTimeout(() => dismissToast(id), 6000)
  return id
}
function updateToast(id: number, text: string, level?: string): void {
  toasts.value = toasts.value.map(toast => toast.id === id ? { ...toast, text, ...(level ? { level } : {}) } : toast)
}
function dismissToast(id: number): void {
  toasts.value = toasts.value.filter(toast => toast.id !== id)
}
const dialogRuby = ref('')
const textAreaEl = ref<HTMLTextAreaElement | null>(null)
const findQuery = ref('')
const replaceText = ref('')
let findPos = 0
const timestampDelta = ref(100)
const timestampScope = ref<TrackScope>('all')
const dialogScope = ref<TrackScope>('all')
const dialogFrom = ref(0)
const dialogTo = ref(0)
const selectedRoleId = ref('T1')
const lineRoles = ref<string[]>([])
const recentProjects = ref<string[]>(readRecentProjects())

const peaks = ref<number[]>([])
const peaksLoading = ref(false)
const spectrogram = ref<SpectrogramData | null>(null)
const spectrogramCanvas = ref<HTMLCanvasElement | null>(null)
const spectrogramLoading = ref(false)
const zoomX = ref(50)

const audioPath = computed(() => karaokeStore.audio?.path || karaokeStore.vocals?.path || karaokeStore.video?.path || '')
const audioSrc = computed(() => (audioPath.value ? convertFileSrc(audioPath.value) : ''))
const audioName = computed(() => karaokeStore.audio?.name || karaokeStore.vocals?.name || karaokeStore.video?.name || '')
const songName = computed(() => track.value.name?.trim() || karaokeStore.lyrics?.name || karaokeStore.video?.name || '当前歌曲')

const lines = computed(() => track.value.lines.map((line, index) => ({
  id: line.id,
  index,
  text: line.chars.map(char => char.char).join(''),
  start: line.start,
  end: line.end,
  role: (line.row === 1 || line.chars[0]?.role === 'T2') ? 'blue' as const : 'pink' as const,
  chars: line.chars,
})))
const activeLine = computed(() => lines.value[currentLine.value] || null)
/**
 * 播放行与编辑光标分离（参考项目 _last_auto_scroll_line_idx / _current_line_idx）：
 * 播放时视觉高亮和视口跟播放行，编辑光标 currentLine 不动；暂停后才回到光标行。
 */
const playbackLineIndex = ref(0)
const effectiveLineIndex = computed(() => playing.value ? playbackLineIndex.value : currentLine.value)
const stats = computed(() => timingStats(track.value))
const playheadPercent = computed(() => totalMs.value > 0 ? Math.min(100, currentMs.value / totalMs.value * 100) : 0)
const waveHeight = computed(() => waveSettings.value.displayMode === 'spectrum'
  ? waveSettings.value.spectrumHeight
  : waveSettings.value.height)
const needsGuideCount = computed(() => track.value.lines.reduce(
  (count, line) => count + line.chars.filter(char => char.needsGuide).length, 0,
))
const statusLineDetail = computed(() => {
  const line = track.value.lines[currentLine.value]
  if (!line) return '当前行: -'
  const text = activeLine.value?.text || ''
  const preview = text.length > 30 ? `${text.slice(0, 30)}...` : text
  const char = line.chars[currentWord.value]
  let charInfo = ''
  if (char) {
    const stamps = [char.start, ...(char.checkpoints || []), char.end]
      .filter((value, index, all) => value > 0 && all.indexOf(value) === index)
      .map(formatPrecise)
    charInfo = ` | 字 ${currentWord.value + 1}/${line.chars.length} | 「${char.char}」 ${stamps.join(', ') || '未打轴'}`
  }
  if (selectedChars.value.size) charInfo += ` | 已选 ${selectedChars.value.size} 字（跨字符）`
  return `行 ${currentLine.value + 1}/${lines.value.length}: ${preview}${charInfo}`
})
const roleOptions = computed(() => track.value.roles.length ? track.value.roles : [{ id: 'T1', name: '主唱', color: '#ffffff' }, { id: 'T2', name: '和声', color: '#ff8fb1' }])

function readRecentProjects(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_PROJECTS_KEY) || '[]')
    return Array.isArray(raw) ? raw.map(String).filter(Boolean).slice(0, 6) : []
  } catch {
    return []
  }
}
function pushRecentProject(name: string) {
  const next = [name, ...recentProjects.value.filter(item => item !== name)].slice(0, 6)
  recentProjects.value = next
  try { localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(next)) } catch { /* 忽略配额错误 */ }
}
function clearRecentProjects(): void {
  recentProjects.value = []
  try { localStorage.removeItem(RECENT_PROJECTS_KEY) } catch { /* 忽略 */ }
}

/* ---------------- 时间格式 ---------------- */
function formatPrecise(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00.000'
  const value = Math.round(ms)
  const minutes = Math.floor(value / 60000)
  const seconds = Math.floor((value % 60000) / 1000)
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(value % 1000).padStart(3, '0')}`
}

function formatClock(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0
  const total = Math.floor(ms / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}
function formatTick(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0
  return `${(ms / 1000).toFixed(1)}s`
}
function formatDecimal(ms: number): string {
  return (Math.max(0, ms) / 1000).toFixed(3)
}
function fmtDuration(ms: number): string {
  if (!ms) return '未知'
  const total = Math.round(ms / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/* ---------------- 轨道基础操作 ---------------- */
function allPunchedKeys(source: KTrack): Set<string> {
  const keys = new Set<string>()
  source.lines.forEach(line => line.chars.forEach((_, index) => keys.add(`${line.id}:${index}`)))
  return keys
}
function setTrack(source: KTrack, markAll = false) {
  track.value = source
  punched.value = markAll ? allPunchedKeys(source) : new Set()
  currentLine.value = 0
  currentWord.value = 0
  void nextTick(drawWave)
}
function mutateTrack(fn: (draft: KTrack) => void) {
  const next = cloneTrack(track.value)
  fn(next)
  track.value = next
}
function isPunched(lineId: string, index: number): boolean {
  return punched.value.has(`${lineId}:${index}`)
}

/** 当前行亮、已过行更暗、未来行次之；播放时按播放行而不是编辑光标判断。 */
function lineTextClass(index: number): string {
  if (index === effectiveLineIndex.value) return 'tm-line__text--current'
  return index < effectiveLineIndex.value ? 'tm-line__text--past' : 'tm-line__text--future'
}

function lineBaseColor(index: number): string {
  if (index === effectiveLineIndex.value) return 'var(--k-lyric-current)'
  return index < effectiveLineIndex.value ? 'var(--k-lyric-past)' : 'var(--k-lyric-future)'
}

function singerColorOf(lineIndex: number, charIndex: number): string {
  const line = track.value.lines[lineIndex]
  if (!line) return 'var(--k-accent)'
  const char = line.chars[charIndex]
  const roleId = char?.role || line.chars[0]?.role || 'T1'
  const color = track.value.roles.find(role => role.id === roleId)?.color
  // 默认主唱色是纯白：浅色主题下走完字会消失，按参考项目改用主题高亮色。
  if (!color || ['#fff', '#ffffff', 'white'].includes(color.trim().toLowerCase())) return 'var(--k-accent)'
  return color
}

/** 参考项目：播放头经过已打轴字时，从行底色线性 wipe 到演唱者色。 */
function charWipeStyle(lineIndex: number, charIndex: number): Record<string, string> {
  const line = track.value.lines[lineIndex]
  const char = line?.chars[charIndex]
  if (!char || char.start <= 0) return {}
  const end = nextPunchedStart(line.chars, charIndex, line.end)
  const ratio = wipeRatio(char.start, end, currentMs.value)
  if (ratio <= 0) return {}
  return {
    background: wipeGradient(singerColorOf(lineIndex, charIndex), lineBaseColor(lineIndex), ratio),
    backgroundClip: 'text',
    WebkitBackgroundClip: 'text',
    WebkitTextFillColor: 'transparent',
  }
}

function parsePlainTrack(text: string): KTrack {
  const rows = String(text || '').split(/\r?\n/).map(row => row.trim()).filter(row => row && !row.startsWith('['))
  const step = (totalMs.value || 180000) / Math.max(rows.length, 1)
  const result = makeEmptyTrack()
  result.lines = rows.map((row, index) => {
    const start = Math.round(index * step)
    const end = Math.round((index + 1) * step)
    const chars: KChar[] = Array.from(row).filter(char => char.trim()).map(char => ({ char, start, end }))
    return { id: `L${index + 1}`, chars, start, end, page: 1, row: 0 }
  })
  return result
}

function importStoreLyrics() {
  const lyric = karaokeStore.lyrics
  if (!lyric?.text?.trim()) {
    karaokeStore.log('尚未导入歌词，请先到「歌词检索」步骤拉取歌词', 'error')
    return
  }
  const nicokara = /\[(?:T[12]|v[12])\]|@ruby|\[shared\]/i.test(lyric.text)
  let parsed = nicokara ? parseNicokara(lyric.text) : parseLrc(lyric.text)
  if (!parsed.lines.length) parsed = parsePlainTrack(lyric.text)
  parsed.name = lyric.name || parsed.name
  setTrack(parsed, /<\d{1,3}:\d{1,2}/.test(lyric.text))
  karaokeStore.log(`已导入歌词并生成 ${parsed.lines.length} 行：${lyric.name}`, 'ok')
  karaokeStore.notify('歌词已加载', `已加载 ${parsed.lines.length} 行歌词`)
}

/* ---------------- 波形 / 声谱图 ---------------- */
function themeColor(name: string, fallback: string) {
  const scope = document.querySelector('.karaoke-module') || document.documentElement
  const value = getComputedStyle(scope).getPropertyValue(name).trim()
  return value || fallback
}

function viewWindow() {
  const total = totalMs.value || 1
  const visibleMs = Math.max(1000, Math.min(total, total * (50 / Math.max(1, zoomX.value))))
  const maxStart = Math.max(0, total - visibleMs)
  const start = waveSettings.value.playheadCenter
    ? Math.min(maxStart, Math.max(0, currentMs.value - visibleMs / 2))
    : 0
  return { start, visibleMs }
}

function spectrogramColor(value: number, colormap: WaveSettings['colormap']): [number, number, number] {
  const v = Math.max(0, Math.min(1, value))
  if (colormap === 'gray') return [Math.round(v * 255), Math.round(v * 255), Math.round(v * 255)]
  if (colormap === 'viridis') {
    return [
      Math.round(68 + v * 187),
      Math.round(1 + v * 173 * Math.min(1, v * 1.6)),
      Math.round(84 + v * 106 * v),
    ]
  }
  return [
    Math.min(255, Math.round(255 * Math.min(1, v * 1.9))),
    Math.round(255 * Math.max(0, v * 1.5 - 0.35)),
    Math.round(255 * Math.max(0, 0.55 - v * 0.55) + 40 * v),
  ]
}

function buildSpectrogramCanvas(data: SpectrogramData, settings: WaveSettings): HTMLCanvasElement | null {
  if (!data.columns.length) return null
  const canvas = document.createElement('canvas')
  canvas.width = data.columns.length
  canvas.height = data.bands
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const image = ctx.createImageData(canvas.width, canvas.height)
  for (let col = 0; col < data.columns.length; col += 1) {
    const column = data.columns[col]
    for (let band = 0; band < data.bands; band += 1) {
      const nyquist = Math.max(1, data.sampleRate / 2)
      const frequency = (band + 0.5) / data.bands * nyquist
      let ratio: number
      if (frequency < settings.freqMin || frequency > settings.freqMax) {
        ratio = -1
      } else if (settings.scale === 'log') {
        ratio = Math.log((frequency + 1) / (settings.freqMin + 1))
          / Math.log((settings.freqMax + 1) / (settings.freqMin + 1))
      } else {
        ratio = (frequency - settings.freqMin) / Math.max(1, settings.freqMax - settings.freqMin)
      }
      const raw = ratio < 0 || ratio > 1
        ? 0
        : column[Math.min(data.bands - 1, Math.max(0, Math.round(ratio * (data.bands - 1))))] / 255
      const value = Math.pow(raw, 100 / Math.max(20, settings.dynamicRange))
      const [r, g, b] = spectrogramColor(value, settings.colormap)
      const offset = ((data.bands - 1 - band) * canvas.width + col) * 4
      image.data[offset] = r
      image.data[offset + 1] = g
      image.data[offset + 2] = b
      image.data[offset + 3] = 255
    }
  }
  ctx.putImageData(image, 0, 0)
  return canvas
}

async function requestPeaks() {
  const path = audioPath.value
  if (!path || peaksLoading.value) return
  peaksLoading.value = true
  let task: KaraokeTask | null = null
  try {
    task = await startKaraokeTask('waveform_audio', { audio: path, resolution: 1600 }, (ev) => {
      if (ev.type === 'task_done') {
        const raw = ev.payload?.peaks ?? ev.payload?.audioPeaks
        if (Array.isArray(raw) && raw.length) {
          peaks.value = raw.map(value => Math.max(0.01, Math.min(1, Number(value) || 0)))
          const ms = Number(ev.payload?.durationMs ?? ev.payload?.audioDurationMs ?? 0)
          if (ms > 0 && !totalMs.value) totalMs.value = ms
          void nextTick(drawWave)
        }
        task?.stop()
        task = null
      } else if (ev.type === 'error') {
        karaokeStore.log(`波形生成失败：${eventMessage(ev)}`, 'error')
        task?.stop()
        task = null
      }
    })
  } catch (error) {
    karaokeStore.log(`波形生成失败：${String(error)}`, 'error')
  } finally {
    peaksLoading.value = false
  }
}

async function requestSpectrogram() {
  const path = audioPath.value
  if (!path || spectrogramLoading.value || spectrogram.value) return
  spectrogramLoading.value = true
  try {
    const response = await fetch(convertFileSrc(path))
    const bytes = await response.arrayBuffer()
    const ctx = new OfflineAudioContext(1, 1, 22050)
    const buffer = await ctx.decodeAudioData(bytes)
    const mono = mixdownToMono(buffer)
    const reduced = resampleLinear(mono, buffer.sampleRate, 11025)
    const settings = waveSettings.value
    const hop = Math.max(32, Math.round(settings.fftSize * (1 - settings.overlap)))
    const data = computeSpectrogram(reduced, {
      sampleRate: 11025,
      windowSize: settings.fftSize,
      bands: 96,
      hop,
      maxColumns: 2000,
    })
    spectrogram.value = data
    spectrogramCanvas.value = buildSpectrogramCanvas(data, settings)
    if (!totalMs.value) totalMs.value = buffer.duration * 1000
    void nextTick(drawWave)
  } catch (error) {
    karaokeStore.log(`声谱图生成失败（可继续用波形图）：${String(error)}`, 'error')
  } finally {
    spectrogramLoading.value = false
  }
}

/** 简易自动 BPM：统计波形起音间隔的众数，够参考项目「自动 BPM」的日常使用。 */
function detectBpm(): void {
  const data = peaks.value
  if (data.length < 200 || !totalMs.value) {
    karaokeStore.log('波形数据不足，无法估算 BPM', 'error')
    return
  }
  const per = totalMs.value / data.length
  const onsets: number[] = []
  for (let i = 1; i < data.length; i += 1) {
    if (data[i] > 0.12 && data[i] - data[i - 1] > 0.06) onsets.push(i * per)
  }
  if (onsets.length < 4) {
    karaokeStore.log('没有检测到足够清晰的节拍', 'error')
    return
  }
  const buckets = new Map<number, number>()
  for (let i = 1; i < onsets.length; i += 1) {
    const diff = onsets[i] - onsets[i - 1]
    if (diff < 250 || diff > 1500) continue
    const bucket = Math.round(diff / 10) * 10
    buckets.set(bucket, (buckets.get(bucket) || 0) + 1)
  }
  let bestInterval = 0
  let bestCount = 0
  for (const [interval, count] of buckets) {
    if (count > bestCount) { bestInterval = interval; bestCount = count }
  }
  if (!bestInterval) {
    karaokeStore.log('没有检测到稳定节拍', 'error')
    return
  }
  let bpm = 60000 / bestInterval
  while (bpm < 60) bpm *= 2
  while (bpm > 180) bpm /= 2
  waveSettings.value.bpm = Math.round(bpm * 10) / 10
  karaokeStore.log(`自动 BPM：${waveSettings.value.bpm}`, 'ok')
}

/** 波形点击/拖拽：参考项目 timeline_widget 的 tag 拖动，改的是字级 start。 */
interface WaveDragState {
  lineIndex: number
  charIndex: number
  startMs: number
  original: KTrack
  moved: boolean
  pointerId: number
}
const waveDrag = ref<WaveDragState | null>(null)
/** 框选：参考项目 timeline_widget 的 marquee，选中多个时间戳后批量删除/调整。 */
const selectedChars = ref<Set<string>>(new Set())
const waveMarquee = ref<{ x1: number; y1: number; x2: number; y2: number } | null>(null)
let wavePress: { x: number; y: number; ms: number; pointerId: number } | null = null

function charKey(lineIndex: number, charIndex: number): string {
  return `${lineIndex}:${charIndex}`
}
function selectedCount(): number {
  return selectedChars.value.size
}
function deleteSelectedTimestamps(): void {
  if (!selectedChars.value.size) return
  const keys = selectedChars.value
  mutateTrack(next => {
    next.lines.forEach((line, lineIndex) => {
      line.chars.forEach((char, charIndex) => {
        if (!keys.has(charKey(lineIndex, charIndex))) return
        char.start = 0
        char.end = 0
        delete char.checkpoints
      })
      normalizeLineTimes(line)
    })
  })
  punched.value = allPunchedKeys(track.value)
  selectedChars.value = new Set()
  karaokeStore.log(`已删除 ${keys.size} 个所选时间戳`, 'ok')
}

function waveMsAt(event: PointerEvent): number {
  const canvas = waveCanvas.value
  if (!canvas) return 0
  const rect = canvas.getBoundingClientRect()
  const { start, visibleMs } = viewWindow()
  return Math.max(0, Math.min(totalMs.value || 0, start + ((event.clientX - rect.left) / Math.max(1, rect.width)) * visibleMs))
}

function hitWaveMarker(event: PointerEvent): { lineIndex: number; charIndex: number } | null {
  const canvas = waveCanvas.value
  if (!canvas) return null
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  const { start, visibleMs } = viewWindow()
  const width = Math.max(1, rect.width)
  for (let li = 0; li < track.value.lines.length; li += 1) {
    const line = track.value.lines[li]
    for (let ci = 0; ci < line.chars.length; ci += 1) {
      const char = line.chars[ci]
      if (!isPunched(line.id, ci) || char.start <= 0) continue
      const markerX = (char.start - start) / visibleMs * width
      if (Math.abs(markerX - x) <= 6) return { lineIndex: li, charIndex: ci }
    }
  }
  return null
}

function normalizeLineTimes(line: KLine): void {
  const starts = line.chars.map(char => char.start).filter(start => start > 0)
  const ends = line.chars.map(char => char.end).filter(end => end > 0)
  line.start = starts.length ? Math.min(...starts) : 0
  line.end = ends.length ? Math.max(...ends) : line.start
}

function onWavePointerDown(event: PointerEvent): void {
  const hit = waveSettings.value.tagEdit ? hitWaveMarker(event) : null
  if (!hit) {
    const rect = waveCanvas.value?.getBoundingClientRect()
    wavePress = {
      x: event.clientX - (rect?.left || 0),
      y: event.clientY - (rect?.top || 0),
      ms: waveMsAt(event),
      pointerId: event.pointerId,
    }
    waveCanvas.value?.setPointerCapture(event.pointerId)
    return
  }
  const char = track.value.lines[hit.lineIndex]?.chars[hit.charIndex]
  if (!char) return
  waveDrag.value = {
    ...hit,
    startMs: char.start,
    original: cloneTrack(track.value),
    moved: false,
    pointerId: event.pointerId,
  }
  waveCanvas.value?.setPointerCapture(event.pointerId)
  event.preventDefault()
}

function onWavePointerMove(event: PointerEvent): void {
  const rect = waveCanvas.value?.getBoundingClientRect()
  const x = event.clientX - (rect?.left || 0)
  const y = event.clientY - (rect?.top || 0)
  if (wavePress && wavePress.pointerId === event.pointerId) {
    if (!waveMarquee.value && Math.hypot(x - wavePress.x, y - wavePress.y) > 4) {
      waveMarquee.value = { x1: wavePress.x, y1: wavePress.y, x2: x, y2: y }
    }
    if (waveMarquee.value) {
      waveMarquee.value = { ...waveMarquee.value, x2: x, y2: y }
      const left = Math.min(waveMarquee.value.x1, x)
      const right = Math.max(waveMarquee.value.x1, x)
      const { start, visibleMs } = viewWindow()
      const width = Math.max(1, rect?.width || 1)
      const selected = new Set<string>()
      track.value.lines.forEach((line, lineIndex) => {
        line.chars.forEach((char, charIndex) => {
          if (!isPunched(line.id, charIndex) || char.start <= 0) return
          const markerX = (char.start - start) / visibleMs * width
          if (markerX >= left && markerX <= right) selected.add(charKey(lineIndex, charIndex))
        })
      })
      selectedChars.value = selected
      drawWave()
    }
    return
  }
  const drag = waveDrag.value
  if (!drag || drag.pointerId !== event.pointerId) return
  const char = track.value.lines[drag.lineIndex]?.chars[drag.charIndex]
  if (!char) return
  char.start = Math.round(waveMsAt(event))
  char.end = Math.max(char.start + 1, char.end)
  normalizeLineTimes(track.value.lines[drag.lineIndex])
  drag.moved = true
  drawWave()
}

function onWavePointerUp(event: PointerEvent): void {
  if (wavePress && wavePress.pointerId === event.pointerId) {
    const press = wavePress
    wavePress = null
    if (!waveMarquee.value) seekTo(press.ms)
    waveMarquee.value = null
    drawWave()
    return
  }
  const drag = waveDrag.value
  if (!drag || drag.pointerId !== event.pointerId) return
  waveDrag.value = null
  if (!drag.moved) return
  const finalStart = track.value.lines[drag.lineIndex]?.chars[drag.charIndex]?.start ?? drag.startMs
  // 先恢复拖动前状态，再走一次 mutateTrack，让撤销栈记录完整的一次拖动。
  restoringHistory = true
  track.value = drag.original
  restoringHistory = false
  mutateTrack(next => {
    const line = next.lines[drag.lineIndex]
    const char = line?.chars[drag.charIndex]
    if (!line || !char) return
    char.start = finalStart
    char.end = Math.max(finalStart + 1, char.end)
    normalizeLineTimes(line)
  })
  karaokeStore.log(`时间戳已调整为 ${formatDecimal(finalStart)}s`, 'ok')
}

function drawWave() {
  const canvas = waveCanvas.value
  if (!canvas) return
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (!width || !height) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  canvas.width = Math.floor(width * dpr)
  canvas.height = Math.floor(height * dpr)
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.fillStyle = themeColor('--k-card-2', '#23272e')
  ctx.fillRect(0, 0, width, height)

  const { start, visibleMs } = viewWindow()
  const total = totalMs.value || 1
  const xOf = (ms: number) => (ms - start) / visibleMs * width
  const mode = waveSettings.value.displayMode

  // 时间网格
  if (waveSettings.value.timeGrid) {
    const step = visibleMs > 60000 ? 10000 : visibleMs > 20000 ? 5000 : visibleMs > 6000 ? 1000 : 500
    ctx.strokeStyle = themeColor('--k-border', '#313139')
    ctx.lineWidth = 1
    for (let ms = Math.ceil(start / step) * step; ms <= start + visibleMs; ms += step) {
      const x = xOf(ms)
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, height)
      ctx.stroke()
      ctx.fillStyle = themeColor('--k-muted', '#9b9ba5')
      ctx.font = '9px sans-serif'
      ctx.fillText(formatTick(ms), x + 3, 10)
    }
  }

  // BPM 网格
  if (waveSettings.value.bpmGrid) {
    const beatMs = 60000 / Math.max(30, waveSettings.value.bpm)
    ctx.lineWidth = Math.max(1, waveSettings.value.gridWidth - 1)
    let beatIndex = Math.ceil((start - waveSettings.value.bpmOffsetMs) / beatMs)
    for (; ; beatIndex += 1) {
      const ms = waveSettings.value.bpmOffsetMs + beatIndex * beatMs
      if (ms > start + visibleMs) break
      if (ms < start) continue
      const down = isDownbeat(beatIndex, waveSettings.value.timeSignature)
      ctx.strokeStyle = down
        ? themeColor('--k-accent-border', 'rgba(124,158,217,0.4)')
        : themeColor('--k-border-strong', 'rgba(229,231,235,0.10)')
      const x = xOf(ms)
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, height)
      ctx.stroke()
    }
  }

  const showWave = mode === 'waveform' || mode === 'both'
  const showSpec = mode === 'spectrum' || mode === 'both'
  const waveTop = 12
  const waveHeight = showSpec && showWave ? (height - 12) / 2 : height - 12

  if (showSpec && spectrogramCanvas.value && spectrogram.value) {
    const data = spectrogram.value
    const specTop = showWave ? waveTop + waveHeight : waveTop
    const specHeight = showWave ? height - specTop : height - 12
    const perColumnMs = data.hopMs || 1
    const fromCol = Math.max(0, Math.floor(start / perColumnMs))
    const toCol = Math.min(data.columns.length, Math.ceil((start + visibleMs) / perColumnMs))
    if (toCol > fromCol) {
      ctx.imageSmoothingEnabled = true
      ctx.drawImage(
        spectrogramCanvas.value,
        fromCol, 0, toCol - fromCol, data.bands,
        0, specTop, width, specHeight,
      )
    }
  } else if (showSpec) {
    const specTop = showWave ? waveTop + waveHeight : waveTop
    const specHeight = showWave ? height - specTop : height - 12
    ctx.fillStyle = themeColor('--k-muted', '#9b9ba5')
    ctx.font = '11px sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(
      spectrogramLoading.value ? '正在计算声谱图…' : '加载音频后自动计算声谱图',
      width / 2,
      specTop + specHeight / 2 + 4,
    )
    ctx.textAlign = 'left'
  }

  if (showWave) {
    const middle = waveTop + waveHeight / 2
    ctx.strokeStyle = themeColor('--k-border-strong', 'rgba(229,231,235,0.14)')
    ctx.beginPath()
    ctx.moveTo(0, middle)
    ctx.lineTo(width, middle)
    ctx.stroke()
    if (peaks.value.length) {
      const perPeakMs = total / peaks.value.length
      const fromIndex = Math.max(0, Math.floor(start / perPeakMs))
      const toIndex = Math.min(peaks.value.length, Math.ceil((start + visibleMs) / perPeakMs))
      const barWidth = Math.max(1, width / Math.max(1, toIndex - fromIndex) * 0.7)
      ctx.fillStyle = themeColor('--k-blue', '#7c9ed9')
      for (let index = fromIndex; index < toIndex; index += 1) {
        const x = xOf(index * perPeakMs)
        const amplitude = peaks.value[index] * (waveHeight / 2 - 2)
        ctx.fillRect(x, middle - amplitude, barWidth, amplitude * 2)
        if (waveSettings.value.doubleWave) {
          // RMS 近似：用相邻峰值的滑动平均画内层，视觉上区分峰值与能量
          const prev = peaks.value[Math.max(0, index - 1)]
          const next = peaks.value[Math.min(peaks.value.length - 1, index + 1)]
          const rms = (prev + peaks.value[index] * 2 + next) / 4 * 0.6
          ctx.globalAlpha = 0.55
          const innerAmplitude = rms * (waveHeight / 2 - 2)
          ctx.fillRect(x, middle - innerAmplitude, barWidth, innerAmplitude * 2)
          ctx.globalAlpha = 1
        }
      }
    } else {
      ctx.fillStyle = themeColor('--k-muted', '#9b9ba5')
      ctx.font = '11px sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText(peaksLoading.value ? '正在生成波形…' : '加载音频后自动生成波形', width / 2, middle)
      ctx.textAlign = 'left'
    }
  }

  // 逐字打点：每个已打轴的字画一条竖线，顶部小框显示该字/注音。
  if (showWave) {
    const accent = themeColor('--k-accent', '#7c9ed9')
    ctx.fillStyle = accent
    ctx.strokeStyle = accent
    ctx.lineWidth = 1
    ctx.font = '9px sans-serif'
    for (const line of track.value.lines) {
      const lineIndex = track.value.lines.indexOf(line)
      line.chars.forEach((char, index) => {
        if (!isPunched(line.id, index) || char.start <= 0) return
        const x = xOf(char.start)
        if (x < -2 || x > width + 2) return
        const selected = selectedChars.value.has(charKey(lineIndex, index))
        ctx.beginPath()
        ctx.moveTo(x, 0)
        ctx.lineTo(x, height)
        ctx.stroke()
        if (selected) {
          ctx.strokeStyle = themeColor('--k-warning', '#d0ab70')
          ctx.lineWidth = 2
          ctx.strokeRect(x - 3, 0, 6, height)
          ctx.strokeStyle = accent
          ctx.lineWidth = 1
        }
        const labelParts: string[] = []
        if (waveSettings.value.tagChar) labelParts.push(char.char)
        if (waveSettings.value.tagRuby && char.ruby) labelParts.push(char.ruby)
        const label = labelParts.join(' ') || char.char
        const boxWidth = Math.max(10, label.length * 7 + 4)
        ctx.fillRect(x + 1, 2, boxWidth, 12)
        ctx.fillStyle = themeColor('--surface-1', '#fff')
        ctx.fillText(label, x + 3, 11)
        ctx.fillStyle = accent
        // 检查点：字内额外时间戳画成短刻度，不抢主标记的视觉。
        for (const checkpoint of char.checkpoints || []) {
          const cx = xOf(checkpoint)
          if (cx < -2 || cx > width + 2) continue
          ctx.strokeStyle = themeColor('--k-warning', '#d0ab70')
          ctx.beginPath()
          ctx.moveTo(cx, height - 8)
          ctx.lineTo(cx, height - 1)
          ctx.stroke()
          ctx.strokeStyle = accent
        }
      })
    }
  }

  if (waveMarquee.value) {
    const m = waveMarquee.value
    ctx.strokeStyle = themeColor('--k-accent', '#7c9ed9')
    ctx.fillStyle = themeColor('--k-accent-soft', 'rgba(124,158,217,0.15)')
    ctx.lineWidth = 1
    ctx.setLineDash([4, 3])
    const left = Math.min(m.x1, m.x2)
    const top = Math.min(m.y1, m.y2)
    const mw = Math.abs(m.x2 - m.x1)
    const mh = Math.abs(m.y2 - m.y1)
    ctx.fillRect(left, top, mw, mh)
    ctx.strokeRect(left, top, mw, mh)
    ctx.setLineDash([])
  }

  // 播放头
  const headX = xOf(currentMs.value)
  if (headX >= 0 && headX <= width) {
    ctx.strokeStyle = themeColor('--k-accent', '#7c9ed9')
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(headX, 0)
    ctx.lineTo(headX, height)
    ctx.stroke()
  }
}

/* ---------------- 播放 ---------------- */
/** 用 rAF 按帧推进播放头，逐字 wipe 才能像参考项目一样平滑走色。 */
let playbackFrame = 0
function tickPlaybackFrame() {
  if (!playing.value || !audioEl.value) {
    playbackFrame = 0
    return
  }
  currentMs.value = audioEl.value.currentTime * 1000
  applyRangeLoop()
  // 只更新播放行，不碰编辑光标；高亮与滚动用同一个索引。
  const index = lineIndexAtTime(currentMs.value)
  if (index >= 0) playbackLineIndex.value = index
  syncPlaybackScroll()
  playbackFrame = requestAnimationFrame(tickPlaybackFrame)
}
function startPlaybackFrame() {
  if (playbackFrame) cancelAnimationFrame(playbackFrame)
  playbackFrame = requestAnimationFrame(tickPlaybackFrame)
}
function stopPlaybackFrame() {
  if (playbackFrame) cancelAnimationFrame(playbackFrame)
  playbackFrame = 0
}
function onPlay() {
  playing.value = true
  playbackState.value = 'playing'
  const index = lineIndexAtTime(currentMs.value)
  if (index >= 0) playbackLineIndex.value = index
  lastPlaybackScrollLine = -1
  startPlaybackFrame()
}
function onPause() {
  playing.value = false
  playbackState.value = 'paused'
  stopPlaybackFrame()
}

function togglePlay() {
  const audio = audioEl.value
  if (!audio) {
    karaokeStore.log('请先加载音频文件', 'error')
    return
  }
  if (playing.value) {
    audio.pause()
    stopPlaybackFrame()
  } else {
    void audio.play().catch(error => karaokeStore.log(`播放失败：${String(error)}`, 'error'))
  }
}
function stopPlayback() {
  const audio = audioEl.value
  if (!audio) return
  audio.pause()
  audio.currentTime = 0
  currentMs.value = 0
  playing.value = false
  playbackState.value = 'stopped'
  lastPlaybackScrollLine = -1
  stopPlaybackFrame()
}
function seekTo(ms: number) {
  currentMs.value = Math.max(0, Math.min(totalMs.value || ms, ms))
  if (audioEl.value && Number.isFinite(audioEl.value.duration)) audioEl.value.currentTime = currentMs.value / 1000
  // 播放中 seek（含 A/B 循环）不动编辑光标；暂停时 seek 才同步当前行。
  if (!playing.value) syncActiveByTime()
  lastPlaybackScrollLine = -1
  syncPlaybackScroll()
}
/**
 * 当前时间对应的歌词行：取最后一个 start <= time 的已打轴行。
 * 这样即使行尾时间缺失或行间有停顿，也能像播放器一样持续跟行。
 */
function lineIndexAtTime(timeMs: number): number {
  const lines = track.value.lines
  if (!lines.length) return -1
  // 全曲都没打轴时没有可靠时间轴，保持第一行，不做假跟踪。
  if (!lines.some(line => line.start > 0)) return 0
  let candidate = -1
  let candidateStart = Number.NEGATIVE_INFINITY
  for (let i = 0; i < lines.length; i += 1) {
    const start = lines[i].start
    // 用最大 start 而不是数组最后一个：T1/T2 行可能不是按时间排序的。
    if (start <= timeMs && start >= candidateStart) {
      candidate = i
      candidateStart = start
    }
  }
  return candidate >= 0 ? candidate : 0
}

function syncActiveByTime() {
  const index = lineIndexAtTime(currentMs.value)
  if (index >= 0 && index !== currentLine.value) {
    currentLine.value = index
    currentWord.value = 0
  }
}
function onTimeUpdate() {
  if (!audioEl.value) return
  currentMs.value = audioEl.value.currentTime * 1000
  applyRangeLoop()
  const index = lineIndexAtTime(currentMs.value)
  if (index >= 0) playbackLineIndex.value = index
  syncPlaybackScroll()
  tickMetronome()
  drawWave()
}
function onLoadedMeta() {
  if (audioEl.value && Number.isFinite(audioEl.value.duration)) totalMs.value = audioEl.value.duration * 1000
  drawWave()
}
function onEnded() {
  playing.value = false
  playbackState.value = 'finished'
  stopPlaybackFrame()
}
function applyPlaybackSettings() {
  const audio = audioEl.value
  if (!audio) return
  const settings = pitchPreservingPlayback(speed.value)
  const legacy = audio as HTMLAudioElement & { webkitPreservesPitch?: boolean }
  audio.playbackRate = settings.playbackRate
  if ('preservesPitch' in audio) audio.preservesPitch = settings.preservesPitch
  if ('webkitPreservesPitch' in legacy) legacy.webkitPreservesPitch = settings.preservesPitch
  const pitchHeld = audio.preservesPitch === true || legacy.webkitPreservesPitch === true
  if (!pitchHeld && !pitchWarningShown) {
    pitchWarningShown = true
    karaokeStore.log('当前浏览器不支持变速不变调，速度变化可能伴随音高变化', 'error')
  }
}
function applySpeed() { applyPlaybackSettings() }
function applyVolume() { if (audioEl.value) audioEl.value.volume = Math.max(0, Math.min(1, volume.value / 100)) }

/* ---------------- 节拍器 ---------------- */
let metronomeCtx: AudioContext | null = null
let lastBeatIndex = -1
/** 打轴按键音：短促方波，和参考项目 keysound 一样只做操作反馈。 */
function playKeySound(): void {
  if (!keysound.value) return
  try {
    if (!metronomeCtx) metronomeCtx = new AudioContext()
    const ctx = metronomeCtx
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'square'
    osc.frequency.value = 880
    gain.gain.setValueAtTime(0.0001, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.08, ctx.currentTime + 0.004)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.05)
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.06)
  } catch { /* 无音频设备时静默 */ }
}

function metronomeClick(downbeat: boolean) {
  if (!metronomeCtx) return
  const gain = metronomeCtx.createGain()
  const volume = Math.max(0, Math.min(1, waveSettings.value.metronomeVolume / 100))
  gain.gain.value = (downbeat ? 0.22 : 0.12) * volume
  const osc = metronomeCtx.createOscillator()
  osc.frequency.value = downbeat ? 1600 : 1000
  osc.connect(gain)
  gain.connect(metronomeCtx.destination)
  const now = metronomeCtx.currentTime
  osc.start(now)
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.05)
  osc.stop(now + 0.06)
}
function tickMetronome() {
  if (!waveSettings.value.metronome || !playing.value) return
  const beatMs = 60000 / Math.max(30, waveSettings.value.bpm)
  const index = Math.floor((currentMs.value - waveSettings.value.bpmOffsetMs) / beatMs)
  if (index === lastBeatIndex) return
  lastBeatIndex = index
  try {
    if (!metronomeCtx) metronomeCtx = new AudioContext()
    metronomeClick(isDownbeat(index, waveSettings.value.timeSignature))
  } catch { /* 音频上下文不可用时静默 */ }
}

/* ---------------- 打点 ---------------- */
function togglePoint(lineIndex: number, charIndex: number) {
  const line = track.value.lines[lineIndex]
  if (!line) return
  currentLine.value = lineIndex
  currentWord.value = charIndex
  const key = `${line.id}:${charIndex}`
  const next = new Set(punched.value)
  if (next.has(key)) {
    track.value = evenLine(track.value, line.id)
    next.delete(key)
  } else {
    track.value = punchChar(track.value, line.id, charIndex, Math.round(currentMs.value) + globalOffset.value)
    next.add(key)
    playKeySound()
  }
  punched.value = next
}

/* ---------------- 检查点 / 句尾 / 连词 / 待补导唱 ---------------- */
function withCurrentChar(fn: (char: KChar, line: KLine) => void): void {
  const lineIndex = currentLine.value
  const charIndex = currentWord.value
  mutateTrack(next => {
    const line = next.lines[lineIndex]
    const char = line?.chars[charIndex]
    if (line && char) fn(char, line)
  })
}

function addCheckpoint(): void {
  const time = Math.round(currentMs.value)
  const char = track.value.lines[currentLine.value]?.chars[currentWord.value]
  if (!char) return
  if (!char.start) {
    karaokeStore.log('请先给当前字打轴，再添加检查点', 'error')
    return
  }
  if (time <= char.start || time >= char.end) {
    karaokeStore.log('检查点必须落在当前字的起止时间之间', 'error')
    return
  }
  withCurrentChar(target => {
    target.checkpoints = [...new Set([...(target.checkpoints || []), time])].sort((a, b) => a - b)
  })
  karaokeStore.log(`已在 ${formatDecimal(time)}s 添加检查点`, 'ok')
}

function removeCheckpoint(): void {
  const time = Math.round(currentMs.value)
  const char = track.value.lines[currentLine.value]?.chars[currentWord.value]
  const points = char?.checkpoints || []
  if (!points.length) {
    karaokeStore.log('当前字没有检查点')
    return
  }
  let nearest = points[0]
  for (const point of points) if (Math.abs(point - time) < Math.abs(nearest - time)) nearest = point
  withCurrentChar(target => {
    target.checkpoints = (target.checkpoints || []).filter(point => point !== nearest)
  })
  karaokeStore.log(`已删除 ${formatDecimal(nearest)}s 的检查点`, 'ok')
}

function clearAllCheckpoints(): void {
  let count = 0
  mutateTrack(next => {
    next.lines.forEach(line => line.chars.forEach(char => {
      if (!char.checkpoints?.length) return
      count += char.checkpoints.length
      delete char.checkpoints
    }))
  })
  karaokeStore.log(count ? `已清除 ${count} 个检查点` : '没有可清除的检查点', count ? 'ok' : 'info')
}
function cycleCheckpoint(direction: number): void {
  const char = track.value.lines[currentLine.value]?.chars[currentWord.value]
  if (!char) return
  const points = [char.start, ...(char.checkpoints || []), char.end].filter(point => point > 0)
  if (!points.length) return
  const time = currentMs.value
  const sorted = [...new Set(points)].sort((a, b) => a - b)
  const next = direction > 0
    ? sorted.find(point => point > time + 1) ?? sorted[sorted.length - 1]
    : [...sorted].reverse().find(point => point < time - 1) ?? sorted[0]
  seekTo(next)
}

function toggleSentenceEnd(): void {
  withCurrentChar(char => { char.sentenceEnd = !char.sentenceEnd })
}
function toggleWordJoin(): void {
  withCurrentChar(char => { char.wordJoin = !char.wordJoin })
}
function toggleNeedsGuide(): void {
  withCurrentChar(char => { char.needsGuide = !char.needsGuide })
}

function markCurrent() {
  const line = track.value.lines[currentLine.value]
  const index = currentWord.value
  if (!line?.chars[index]) return
  const key = `${line.id}:${index}`
  const next = new Set(punched.value)
  if (next.has(key)) {
    next.delete(key)
    punched.value = next
    track.value = evenLine(track.value, line.id)
    return
  }
  track.value = punchChar(track.value, line.id, index, Math.round(currentMs.value) + globalOffset.value)
  next.add(key)
  punched.value = next
  playKeySound()
  if (index < line.chars.length - 1) currentWord.value = index + 1
  else if (currentLine.value < track.value.lines.length - 1) {
    currentLine.value++
    currentWord.value = 0
  }
}

function moveWord(delta: number) {
  const line = track.value.lines[currentLine.value]
  if (!line) return
  const target = currentWord.value + delta
  if (target >= 0 && target < line.chars.length) currentWord.value = target
  else if (delta > 0 && currentLine.value < track.value.lines.length - 1) {
    currentLine.value++
    currentWord.value = 0
  } else if (delta < 0 && currentLine.value > 0) {
    currentLine.value--
    currentWord.value = Math.max(0, track.value.lines[currentLine.value].chars.length - 1)
  }
}
function moveLine(delta: number) {
  const next = currentLine.value + delta
  if (next >= 0 && next < track.value.lines.length) {
    currentLine.value = next
    currentWord.value = 0
  }
}
function moveBoundaryBy(delta: number) {
  const line = track.value.lines[currentLine.value]
  if (!line) return
  track.value = moveBoundary(track.value, line.id, currentWord.value, delta)
}
function deleteLineTime() {
  const line = track.value.lines[currentLine.value]
  if (!line) return
  track.value = evenLine(track.value, line.id)
  const next = new Set(punched.value)
  line.chars.forEach((_, index) => next.delete(`${line.id}:${index}`))
  punched.value = next
  karaokeStore.log(`已清除第 ${currentLine.value + 1} 行的时间戳`)
}
function clearAllTime() {
  mutateTrack(next => next.lines.forEach(line => line.chars.forEach(char => {
    char.start = line.start
    char.end = line.end
  })))
  punched.value = new Set()
  karaokeStore.log('已清除全轨字级时间戳')
}
function evenCurrentLine() {
  const line = track.value.lines[currentLine.value]
  if (!line) return
  track.value = evenLine(track.value, line.id)
  const next = new Set(punched.value)
  track.value.lines[currentLine.value]?.chars.forEach((_, index) => next.add(`${line.id}:${index}`))
  punched.value = next
  karaokeStore.log(`第 ${currentLine.value + 1} 行时间已均摊`, 'ok')
}
/* ---------------- 行/字编辑（参考项目 line_interface 动作） ---------------- */
function runInsertSpace(before: boolean): void {
  const line = track.value.lines[currentLine.value]
  if (!line) return
  track.value = insertSpace(track.value, line.id, currentWord.value, before)
  karaokeStore.log(before ? '已在当前字前插入空格' : '已在当前字后插入空格', 'ok')
}
function runInsertBlankLine(before: boolean): void {
  const index = currentLine.value + (before ? 0 : 1)
  track.value = insertBlankLine(track.value, index, before)
  currentLine.value = Math.min(Math.max(0, index), track.value.lines.length - 1)
  currentWord.value = 0
  karaokeStore.log(before ? '已在当前行前插入空行' : '已在当前行后插入空行', 'ok')
}
function runMergeLineUp(): void {
  const line = track.value.lines[currentLine.value]
  if (!line || currentLine.value === 0) return
  track.value = mergeLineUp(track.value, line.id)
  currentLine.value -= 1
  currentWord.value = 0
  punched.value = allPunchedKeys(track.value)
  karaokeStore.log('已与上一行合并', 'ok')
}
function runDeleteLine(): void {
  const line = track.value.lines[currentLine.value]
  if (!line) return
  track.value = removeLine(track.value, line.id)
  currentLine.value = Math.min(currentLine.value, Math.max(0, track.value.lines.length - 1))
  currentWord.value = 0
  punched.value = allPunchedKeys(track.value)
  karaokeStore.log('已删除当前行', 'ok')
}

function applyGlobalOffset() {
  const delta = globalOffset.value
  if (!delta) return
  track.value = shiftTrack(track.value, delta)
  globalOffset.value = 0
  karaokeStore.log(`全轨已平移 ${delta}ms`, 'ok')
}

/* ---------------- 注音 ---------------- */
function runAutoRuby() {
  track.value = autoRuby(track.value)
  karaokeStore.log('已按内置词典生成注音', 'ok')
  karaokeStore.notify('注音分析完成', '已重新分析注音')
}
function runRuby(kind: RubyKind, scope: TrackScope, withBeat: boolean) {
  const result = applyRuby(track.value, kind, scope, {
    withBeat,
    lineIndex: currentLine.value,
    charIndex: currentWord.value,
  })
  if (!result.added) {
    karaokeStore.log('没有可新增的注音（已有注音不会被覆盖）')
    return
  }
  track.value = result.track
  const label = scope === 'all' ? '全部' : scope === 'line' ? `第 ${currentLine.value + 1} 行` : '所选字符'
  karaokeStore.log(`已为${label}添加 ${result.added} 个注音${withBeat ? '（含节奏点）' : '（仅注音）'}，跳过 ${result.skipped} 个`, 'ok')
  karaokeStore.notify('注音分析完成', `已添加 ${result.added} 个注音`)
}
function runRomaji(scope: 'line' | 'all') {
  if (!track.value.lines.length) {
    karaokeStore.log('尚未生成歌词行，无法注音', 'error')
    return
  }
  const result = applyRomajiRuby(track.value, scope === 'line' ? { lineIndex: currentLine.value } : {})
  if (!result.added) {
    karaokeStore.log('没有可新增的罗马音注音（已有注音不会被覆盖）')
    return
  }
  romajiHistory.value.push(cloneTrack(track.value))
  if (romajiHistory.value.length > 20) romajiHistory.value.shift()
  track.value = result.track
  karaokeStore.log(`已为${scope === 'line' ? `第 ${currentLine.value + 1} 行` : '全曲'}添加 ${result.added} 个罗马音注音`, 'ok')
  karaokeStore.notify('注音分析完成', `已添加 ${result.added} 个罗马音注音`)
}
function undoRomaji() {
  const previous = romajiHistory.value.pop()
  if (!previous) {
    karaokeStore.log('没有可撤销的注音')
    return
  }
  track.value = cloneTrack(previous)
  karaokeStore.log('已撤销上一步注音')
}
function runConvertRomaji() {
  const result = convertRubyToRomaji(track.value)
  if (!result.converted) {
    karaokeStore.log('没有可转写的注音')
    return
  }
  track.value = result.track
  karaokeStore.log(`已把 ${result.converted} 个注音转写为罗马字`, 'ok')
}
function runDeleteRuby(mode: 'kind' | 'line' | 'char', kind: RubyKind | 'any') {
  const result = deleteRuby(track.value, mode, kind, currentLine.value, currentWord.value)
  if (!result.removed) {
    karaokeStore.log('没有匹配的注音可删除')
    return
  }
  track.value = result.track
  karaokeStore.log(`已删除 ${result.removed} 个注音`, 'ok')
}
function clearRuby() {
  mutateTrack(next => next.lines.forEach(line => line.chars.forEach(char => { delete char.ruby })))
  karaokeStore.log('已清除全部注音', 'ok')
}

/* ---------------- 时间戳工具 ---------------- */
function runFillTimestamps() {
  const result = fillMissingTimestamps(track.value)
  track.value = result.track
  punched.value = allPunchedKeys(result.track)
  karaokeStore.log(result.filled ? `已补全 ${result.filled} 个字的时间戳` : '没有缺失的时间戳', result.filled ? 'ok' : 'info')
}
const COMPLETE_TYPE_LABELS: Array<{ key: string; label: string }> = [
  { key: 'kanji', label: '汉字' },
  { key: 'hiragana', label: '平假名' },
  { key: 'katakana', label: '片假名' },
  { key: 'sokuon', label: '促音' },
  { key: 'long_vowel', label: '长音' },
  { key: 'alphabet', label: '字母' },
  { key: 'hangul', label: '韩文' },
  { key: 'number', label: '数字' },
  { key: 'symbol', label: '符号' },
  { key: 'chisai_kana', label: '小假名' },
  { key: 'chon', label: '拨音' },
]
function openCompleteDialog(): void {
  completeOptions.value = {
    ...DEFAULT_COMPLETE_OPTIONS,
    scopeTypes: [...DEFAULT_COMPLETE_OPTIONS.scopeTypes],
  }
  dialog.value = 'complete'
}
function toggleCompleteType(key: string): void {
  const next = new Set(completeOptions.value.scopeTypes)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  completeOptions.value = { ...completeOptions.value, scopeTypes: [...next] }
}
function runCompleteTimestamps(): void {
  const result = completeTimestamps(track.value, completeOptions.value)
  track.value = result.track
  punched.value = allPunchedKeys(result.track)
  dialog.value = null
  karaokeStore.log(result.filled ? `已补全 ${result.filled} 个字的时间戳` : '按所选类型没有需要补全的字', result.filled ? 'ok' : 'info')
}
function runSeparateSymbols() {
  const result = separateSymbolTimestamps(track.value)
  track.value = result.track
  karaokeStore.log(result.moved ? `已把 ${result.moved} 个符号剥离成零长度点` : '没有需要剥离的符号', result.moved ? 'ok' : 'info')
}
function openSeparateDialog(): void {
  separateOptions.value = { ...DEFAULT_SEPARATE_OPTIONS }
  dialog.value = 'separate'
}
function runSeparateWithOptions(): void {
  const result = separateSymbolTimestamps(track.value, separateOptions.value)
  track.value = result.track
  punched.value = allPunchedKeys(result.track)
  dialog.value = null
  karaokeStore.log(result.moved ? `已把 ${result.moved} 个符号剥离成零长度点` : '没有需要剥离的符号', result.moved ? 'ok' : 'info')
}
function runAdjustRaw(delta: number, scope: TrackScope) {
  if (!delta) {
    karaokeStore.log('偏移量为 0，未做改动')
    return
  }
  track.value = adjustRawTimestamps(track.value, delta, scope, currentLine.value, currentWord.value)
  karaokeStore.log(`已${scope === 'all' ? '全轨' : scope === 'line' ? `第 ${currentLine.value + 1} 行` : '所选字符起'}调整 ${delta}ms`, 'ok')
}
function runDeleteTimestamps(mode: 'all' | 'keepFirst' | 'range') {
  const range = mode === 'range' ? { fromMs: dialogFrom.value, toMs: dialogTo.value } : undefined
  track.value = deleteTimestamps(track.value, mode, range)
  punched.value = new Set()
  const label = mode === 'all' ? '全部时间戳' : mode === 'keepFirst' ? '除行首外的时间戳' : `${dialogFrom.value}-${dialogTo.value}ms 范围的时间戳`
  karaokeStore.log(`已删除${label}`, 'ok')
}
function runInterludeGuides() {
  const result = insertInterludeGuides(track.value)
  if (!result.inserted) {
    karaokeStore.log('没有 ≥4 秒的间奏间隙')
    return
  }
  track.value = result.track
  karaokeStore.log(`已生成 ${result.inserted} 段间奏指引`, 'ok')
}
function runInsertGuide(auto: boolean) {
  const result = auto
    ? autoInsertGuideChars(track.value)
    : insertGuideChars(track.value, 'line', currentLine.value)
  if (!result.inserted) {
    karaokeStore.log('没有需要插入导唱符的行（已有导唱符不会覆盖）')
    return
  }
  track.value = result.track
  karaokeStore.log(`已插入 ${result.inserted} 个导唱符`, 'ok')
}

/* ---------------- 编辑管理 ---------------- */
function openDialog(kind: Exclude<DialogKind, null>) {
  if (kind === 'guide') {
    openGuideDialog()
    return
  }
  dialog.value = kind
  dialogText.value = ''
  dialogText2.value = ''
  dialogRuby.value = ''
  dialogScope.value = 'line'
  if (kind === 'char') {
    const char = track.value.lines[currentLine.value]?.chars[currentWord.value]
    dialogText.value = char?.char || ''
    dialogRuby.value = char?.ruby || ''
  }
  if (kind === 'batch') {
    batchRuby.value = ''
    batchCheckpoints.value = ''
    batchLinked.value = false
  }
  if (kind === 'line') dialogText.value = track.value.lines[currentLine.value]?.chars.map(char => char.char).join('') || ''
  if (kind === 'range') {
    dialogFrom.value = 0
    dialogTo.value = Math.round(totalMs.value || 0)
  }
  if (kind === 'text') dialogText.value = track.value.lines.map(line => line.chars.map(char => char.char).join('')).join('\n')
  if (kind === 'singers') lineRoles.value = track.value.lines.map(line => line.chars[0]?.role || 'T1')
  openMenu.value = null
}
function closeDialog() { dialog.value = null }

function applyDialog() {
  const kind = dialog.value
  if (!kind) return
  if (kind === 'char') {
    const result = replaceChar(track.value, currentLine.value, currentWord.value, dialogText.value)
    const char = result.track.lines[currentLine.value]?.chars[currentWord.value]
    if (char) {
      const ruby = dialogRuby.value.trim()
      if (ruby) char.ruby = ruby
      else delete char.ruby
    }
    track.value = result.track
    karaokeStore.log(result.changed || dialogRuby.value ? '已修改所选字符' : '字符未变化')
  } else if (kind === 'line') {
    const result = replaceLineText(track.value, currentLine.value, dialogText.value)
    track.value = result.track
    karaokeStore.log(result.changed ? `已修改第 ${currentLine.value + 1} 行` : '行内容未变化')
  } else if (kind === 'batch') {
    const units = Array.from(dialogText2.value || dialogText.value)
    const rubies = batchRuby.value.split(',').map(value => value.trim())
    const points = batchCheckpoints.value.split(/[,，]/).map(value => Number(value.trim())).filter(value => Number.isFinite(value) && value > 0)
    const hasRuby = batchRuby.value.trim().length > 0
    const hasPoints = points.length > 0
    const edits: BatchCharEdit[] = units.map((_, index) => ({
      ...(hasRuby ? { ruby: rubies[index] ?? '' } : {}),
      ...(hasPoints ? { checkpoints: points } : {}),
      ...(batchLinked.value ? { wordJoin: index < units.length - 1 } : {}),
    }))
    const result = batchReplace(track.value, dialogText.value, dialogText2.value, dialogScope.value, currentLine.value, edits)
    track.value = result.track
    punched.value = allPunchedKeys(track.value)
    karaokeStore.log(result.replaced ? `已替换 ${result.replaced} 处` : '没有匹配的字符')
  } else if (kind === 'range') {
    runDeleteTimestamps('range')
  } else if (kind === 'timestamp') {
    runAdjustRaw(timestampDelta.value, timestampScope.value)
  } else if (kind === 'guide') {
    applyGuideDialog()
    return
  } else if (kind === 'complete') {
    runCompleteTimestamps()
    return
  } else if (kind === 'separate') {
    runSeparateWithOptions()
    return
  } else if (kind === 'text' || kind === 'find') {
    applyFullText(dialogText.value)
  } else if (kind === 'singers') {
    track.value = assignSingersByLine(track.value, lineRoles.value)
    karaokeStore.log('已按行应用演唱者', 'ok')
  }
  dialog.value = null
}

/* ---------------- 查找 / 替换 ---------------- */
function openTimestampDialog(scope: TrackScope): void {
  timestampScope.value = scope
  timestampDelta.value = 100
  dialog.value = 'timestamp'
}

function openFindDialog(): void {
  dialogText.value = track.value.lines.map(line => line.chars.map(char => char.char).join('')).join('\n')
  findQuery.value = ''
  replaceText.value = ''
  findPos = 0
  dialog.value = 'find'
}

function openGuideDialog(): void {
  guideParams.value = {
    ...DEFAULT_GUIDE_PARAMS,
    durationMs: Math.max(100, Math.round(60000 / Math.max(30, waveSettings.value.bpm))),
    bpm: waveSettings.value.bpm || null,
  }
  guideCandidates.value = scanGuideCandidates(track.value, guideParams.value.minGapMs)
  selectedGuideCandidates.value = new Set(guideCandidates.value.map(candidate => candidate.key))
  dialog.value = 'guide'
}
function toggleGuideCandidate(key: string): void {
  const next = new Set(selectedGuideCandidates.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  selectedGuideCandidates.value = next
}
function applyGuideDialog(): void {
  const items = guideCandidates.value
    .filter(candidate => selectedGuideCandidates.value.has(candidate.key))
    .map(candidate => ({ candidate, params: guideParams.value }))
  if (!items.length) {
    karaokeStore.log('请先选择至少一个导唱候选', 'error')
    return
  }
  const result = applyGuideCandidates(track.value, items)
  track.value = result.track
  punched.value = allPunchedKeys(track.value)
  dialog.value = null
  karaokeStore.log(
    `导唱插入完成：${result.inserted} 处 / ${result.insertedChars} 字，替换 ${result.replaced}，清除待补 ${result.clearedTodos}，跳过 ${result.skipped}`,
    'ok',
  )
}
function guideCandidateStatus(candidate: GuideCandidate): string {
  const check = preflightCandidate(candidate, guideParams.value)
  if (!check.executable) return check.reason || '不可执行'
  const line = track.value.lines[candidate.lineIndex]
  const text = line?.chars[candidate.charIndex]?.char ?? '?'
  return `${text} @ ${formatDecimal(candidate.targetMs || 0)}s${candidate.forcedByTodo ? ' · 待补' : ''}${check.overrunMs ? ` · 越界 ${check.overrunMs}ms` : ''}`
}

function selectTextRange(start: number, end: number): void {
  void nextTick(() => {
    const el = textAreaEl.value
    if (!el) return
    el.focus()
    el.setSelectionRange(start, end)
    el.scrollTop = Math.max(0, (start / Math.max(1, dialogText.value.length)) * el.scrollHeight - el.clientHeight / 2)
  })
}

function findNext(): void {
  const query = findQuery.value
  if (!query) return
  let index = dialogText.value.indexOf(query, findPos)
  if (index < 0) index = dialogText.value.indexOf(query, 0)
  if (index < 0) {
    karaokeStore.log('没有找到匹配文本')
    return
  }
  findPos = index + query.length
  selectTextRange(index, index + query.length)
}

function replaceCurrent(): void {
  const query = findQuery.value
  const el = textAreaEl.value
  if (!query || !el) return
  const start = el.selectionStart
  const end = el.selectionEnd
  if (dialogText.value.slice(start, end) !== query) {
    findNext()
    return
  }
  dialogText.value = dialogText.value.slice(0, start) + replaceText.value + dialogText.value.slice(end)
  findPos = start + replaceText.value.length
  selectTextRange(start, start + replaceText.value.length)
}

function replaceAll(): void {
  const query = findQuery.value
  if (!query) return
  const count = dialogText.value.split(query).length - 1
  dialogText.value = dialogText.value.split(query).join(replaceText.value)
  findPos = 0
  karaokeStore.log(`已替换 ${count} 处`, 'ok')
}

/** 全文本编辑：行数一致时逐行替换并保留行时间；新增行接在末尾。 */
function applyFullText(text: string) {
  const rows = text.split(/\r?\n/).map(row => row.trim()).filter(Boolean)
  if (!rows.length) {
    karaokeStore.log('文本为空，未做改动', 'error')
    return
  }
  let next = cloneTrack(track.value)
  const common = Math.min(rows.length, next.lines.length)
  for (let index = 0; index < common; index += 1) {
    next = replaceLineText(next, index, rows[index]).track
  }
  if (rows.length > next.lines.length) {
    const lastEnd = next.lines.reduce((max, line) => Math.max(max, line.end), 0)
    const step = Math.max(2000, Math.round((totalMs.value ? (totalMs.value - lastEnd) / (rows.length - next.lines.length) : 3000)))
    for (let index = next.lines.length; index < rows.length; index += 1) {
      const start = lastEnd + step * (index - next.lines.length)
      const units = Array.from(rows[index]).filter(char => !/\s/u.test(char))
      const span = Math.max(step, units.length)
      next.lines.push({
        id: `L${index + 1}`,
        chars: units.map((char, charIndex) => ({
          char,
          start: start + Math.round(charIndex * span / units.length),
          end: start + Math.round((charIndex + 1) * span / units.length),
        })),
        start,
        end: start + span,
        page: 1,
        row: 0,
      })
    }
  } else if (rows.length < next.lines.length) {
    next.lines = next.lines.slice(0, rows.length)
  }
  track.value = next
  punched.value = allPunchedKeys(next)
  karaokeStore.log(`全文本已更新：${rows.length} 行`, 'ok')
}

/* ---------------- 演唱者 ---------------- */
function assignRoles() {
  track.value = assignRoleByParentheses(track.value, 'T2')
  karaokeStore.log('已按括号标记分配演唱者角色', 'ok')
}
function applySingerToLine() {
  const result = applySinger(track.value, selectedRoleId.value, 'line', currentLine.value)
  track.value = result.track
  karaokeStore.log(`第 ${currentLine.value + 1} 行已应用演唱者 ${selectedRoleId.value}`, 'ok')
}
function addRole() {
  mutateTrack(next => {
    const id = `T${next.roles.length + 1}`
    next.roles.push({ id, name: `角色${next.roles.length + 1}`, color: '#9ecbff' })
  })
}
function removeRole(id: string) {
  if (track.value.roles.length <= 1) {
    karaokeStore.log('至少保留一个演唱者角色', 'error')
    return
  }
  mutateTrack(next => { next.roles = next.roles.filter(role => role.id !== id) })
}
function updateRole(id: string, patch: Partial<KRole>) {
  mutateTrack(next => {
    const role = next.roles.find(item => item.id === id)
    if (role) Object.assign(role, patch)
  })
}

/** 演唱者管理页整表写回，保持与撤销栈一致。 */
function setRoles(roles: KRole[]) {
  mutateTrack(next => { next.roles = roles })
}

/* ---------------- 文件管理 ---------------- */
async function readTextFile(path: string): Promise<string> {
  let task: KaraokeTask | null = null
  const text = await new Promise<string>((resolve, reject) => {
    void startKaraokeTask('read_text_file', { path }, (ev) => {
      if (ev.type === 'task_done') {
        resolve(String(ev.payload?.text ?? ''))
        task?.stop()
      } else if (ev.type === 'error') {
        reject(new Error(eventMessage(ev) || '读取失败'))
        task?.stop()
      }
    }).then(handle => {
      task = handle
    })
  })
  return text
}

function newProject() {
  track.value = makeEmptyTrack()
  punched.value = new Set()
  currentLine.value = 0
  currentWord.value = 0
  karaokeStore.log('已新建空项目', 'ok')
}

async function loadProjectFile() {
  const selected = await openFileDialog({
    multiple: false,
    filters: [{ name: '歌词/工程文件', extensions: ['yurika', 'sug', 'lrc', 'n3proj', 'json', 'txt', 'krc', 'yrc'] }],
  }).catch(() => null)
  if (typeof selected !== 'string') return
  try {
    const text = await readTextFile(selected)
    const parsed = parseProjectFile(selected, text)
    if (parsed.project) {
      track.value = parsed.project.track
      punched.value = allPunchedKeys(track.value)
      pushRecentProject(parsed.project.name)
      karaokeStore.log(`已载入工程：${parsed.project.name}（${parsed.format}）`, 'ok')
      for (const warning of parsed.warnings) karaokeStore.log(warning)
    }
  } catch (error) {
    karaokeStore.log(`载入工程失败：${String(error)}`, 'error')
  }
}

async function loadRecent(name: string) {
  openMenu.value = null
  try {
    const project = await loadKaraokeProject(name)
    track.value = project.track
    punched.value = allPunchedKeys(track.value)
    karaokeStore.log(`已载入最近工程：${project.name}`, 'ok')
  } catch (error) {
    karaokeStore.log(`载入失败：${String(error)}`, 'error')
  }
}

async function saveProject(asNew: boolean) {
  if (!track.value.lines.length) {
    karaokeStore.log('尚未生成歌词行，无法保存工程', 'error')
    return
  }
  const name = asNew || !track.value.name ? (window.prompt('工程名称', songName.value) || songName.value) : track.value.name
  try {
    const payload = buildProjectPayload(track.value, karaokeStore.style, karaokeStore.background, name)
    const saved = await saveKaraokeProject(payload)
    track.value = { ...track.value, name: payload.name }
    pushRecentProject(payload.name)
    karaokeStore.log(`工程已保存：${saved.path || payload.name}`, 'ok')
  } catch (error) {
    karaokeStore.log(`保存工程失败：${String(error)}`, 'error')
  }
}

async function loadLyricsFile() {
  const selected = await openFileDialog({
    multiple: false,
    filters: [{ name: '歌词文件', extensions: ['lrc', 'txt', 'krc', 'yrc', 'kra', 'krl', 'srt', 'ass', 'ttml'] }],
  }).catch(() => null)
  if (typeof selected !== 'string') return
  try {
    const text = await readTextFile(selected)
    const ext = selected.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || ''
    const structured: Record<string, (value: string) => ReturnType<typeof parseLrc>> = {
      kra: fromKra,
      krl: fromKirakara,
      srt: fromSrt,
      ass: fromTxt2Ass,
      ttml: fromTtml,
    }
    const bracketWordLrc = text.split(/\r?\n/).some(line =>
      (line.match(/\[\d{1,3}:\d{1,2}(?:\.\d{1,3})?\]/g) || []).length >= 2,
    )
    const nicokara = /<\d{1,3}:\d{1,2}/.test(text) || /\[(?:T[12]|v[12])\]/i.test(text)
    const parsed = structured[ext]
      ? structured[ext](text)
      : bracketWordLrc ? parseBracketWordLrc(text)
        : nicokara ? parseNicokara(text) : parseLrc(text)
    const result = parsed.lines.length ? parsed : parsePlainTrack(text)
    result.name = selected.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || result.name
    setTrack(result, bracketWordLrc || nicokara || Boolean(ext && ext !== 'txt' && ext !== 'lrc'))
    karaokeStore.log(`歌曲已加载 已加载 ${result.lines.length} 行歌词`, 'ok')
    const progressId = pushToast('正在分析注音 0/0', 'info', true)
    track.value = autoRuby(track.value, pinyinDictionary(), (done, total) => {
      updateToast(progressId, `正在分析注音 ${done}/${total}`)
    })
    dismissToast(progressId)
    karaokeStore.log('注音分析完成 已重新分析注音', 'ok')
  } catch (error) {
    karaokeStore.log(`加载歌词失败：${String(error)}`, 'error')
  }
}

async function loadAudio() {
  // 与「音视频处理」的原唱音源一致：音频和视频都可作为音源。
  const path = await pickMediaFile()
  if (!path) return
  karaokeStore.handoff('audio', { path, name: path.split(/[\\/]/).pop() || path })
  peaks.value = []
  spectrogram.value = null
  spectrogramCanvas.value = null
  karaokeStore.log(`已加载音源：${path.split(/[\\/]/).pop()}`, 'ok')
}

async function appendProject() {
  const selected = await openFileDialog({
    multiple: true,
    filters: [{ name: '歌词/工程文件', extensions: ['yurika', 'sug', 'lrc', 'n3proj', 'json', 'txt'] }],
  }).catch(() => null)
  const paths = Array.isArray(selected)
    ? selected.map(String)
    : typeof selected === 'string' ? [selected] : []
  if (!paths.length || concatBusy.value) return
  concatBusy.value = true
  let merged = 0
  try {
    for (let index = 0; index < paths.length; index += 1) {
      const path = paths[index]
      karaokeStore.log(`正在拼接 ${index + 1}/${paths.length}：${path.split(/[\\/]/).pop()}`)
      const text = await readTextFile(path)
      const parsed = parseProjectFile(path, text)
      if (!parsed.project?.track.lines.length) continue
      track.value = appendTrack(track.value, parsed.project.track, 1000)
      merged += 1
    }
    karaokeStore.log(`已拼接 ${merged}/${paths.length} 个项目`, 'ok')
  } catch (error) {
    karaokeStore.log(`拼接失败：${String(error)}`, 'error')
  } finally {
    concatBusy.value = false
  }
}

/* ---------------- AI 打轴 ---------------- */
function openAiDialog() {
  openMenu.value = null
  aiOpen.value = true
}

/** 跳到歌词模块的模型管理页下载对齐模型（对齐模型两处共用）。 */
function gotoLyricsModels() {
  aiOpen.value = false
  sessionStorage.setItem('lyrics.openModels', '1')
  void router.push('/lyrics')
}
async function runAutoTiming(choice: AiAlignChoice) {
  if (aiRunning.value) return
  const text = karaokeStore.lyrics?.text || track.value.lines.map(line => line.chars.map(char => char.char).join('')).join('\n')
  if (!text.trim()) {
    karaokeStore.log('请先从「歌词检索」导入歌词', 'error')
    return
  }
  if (!audioPath.value) {
    karaokeStore.log('请先加载音频（第 1 步下载或第 2 步对齐产物）', 'error')
    return
  }
  aiOpen.value = false
  aiRunning.value = true
  aiPercent.value = 0
  aiMessage.value = 'AI 对齐中…'
  const model = modelForChoice(choice)
  try {
    const result = await runAiTiming({
      audio: audioPath.value,
      text,
      model,
      modelDir: settings.modelDir || undefined,
      onProgress: (percent, message) => {
        aiPercent.value = percent
        aiMessage.value = message
      },
    })
    if (result.lines.length) {
      const previous = cloneTrack(track.value)
      setTrack(result, true)
      romajiHistory.value.push(previous)
      aiMessage.value = `AI 对齐完成，共 ${result.lines.length} 行`
      karaokeStore.log(`AI 打轴完成：${result.lines.length} 行（可 Ctrl+Z 撤销一次）`, 'ok')
    } else {
      aiMessage.value = 'AI 未返回可用时间轴'
      karaokeStore.log('AI 打轴未返回可用时间轴', 'error')
    }
  } catch (error) {
    aiMessage.value = String(error)
    karaokeStore.log(`AI 打轴失败：${String(error)}`, 'error')
  } finally {
    aiRunning.value = false
  }
}

/* ---------------- 菜单 ---------------- */
interface MenuItem {
  label: string
  run?: () => void
  sep?: boolean
  active?: boolean
}
interface MenuGroup {
  key: string
  label: string
  items: MenuItem[]
}

const menus = computed<MenuGroup[]>(() => [
  {
    key: 'file',
    label: '文件管理',
    items: [
      { label: '新建项目', run: newProject },
      { label: '加载项目…', run: () => { openMenu.value = null; void loadProjectFile() } },
      ...recentProjects.value.map(name => ({ label: `　最近：${name}`, run: () => { void loadRecent(name) } })),
      ...(recentProjects.value.length ? [{ label: '　清除最近打开记录', run: clearRecentProjects }] : []),
      { label: '保存项目', run: () => { openMenu.value = null; void saveProject(false) } },
      { label: '项目另存为…', run: () => { openMenu.value = null; void saveProject(true) } },
      { label: '', sep: true },
      { label: '加载歌词…', run: () => { openMenu.value = null; void loadLyricsFile() } },
      { label: '加载音频…', run: () => { openMenu.value = null; void loadAudio() } },
      { label: '从歌词检索导入', run: () => { openMenu.value = null; importStoreLyrics() } },
      { label: concatBusy.value ? '多项目拼接中…' : '多项目拼接…', run: () => { openMenu.value = null; void appendProject() } },
    ],
  },
  {
    key: 'edit',
    label: '编辑管理',
    items: [
      { label: '撤销 (Ctrl+Z)', run: undo },
      { label: '重做 (Ctrl+Y)', run: redo },
      { label: '', sep: true },
      { label: '修改所选字符…', run: () => openDialog('char') },
      { label: '批量变更…', run: () => openDialog('batch') },
      { label: '修改选中行…', run: () => openDialog('line') },
      { label: '在当前字前插入空格', run: () => runInsertSpace(true) },
      { label: '在当前字后插入空格', run: () => runInsertSpace(false) },
      { label: '在当前行前插入空行', run: () => runInsertBlankLine(true) },
      { label: '在当前行后插入空行', run: () => runInsertBlankLine(false) },
      { label: '与上一行合并', run: runMergeLineUp },
      { label: '删除当前行', run: runDeleteLine },
      { label: '查找替换…', run: openFindDialog },
      { label: '', sep: true },
      { label: '插入导唱符', run: () => runInsertGuide(false) },
      { label: '自动插入导唱符', run: () => runInsertGuide(true) },
      { label: '导唱候选批量插入…', run: openGuideDialog },
      { label: '', sep: true },
      { label: '添加检查点 (C)', run: addCheckpoint },
      { label: '删除最近检查点 (Shift+C)', run: removeCheckpoint },
      { label: '清除全部检查点', run: clearAllCheckpoints },
      { label: '上一检查点 (;)', run: () => cycleCheckpoint(-1) },
      { label: '下一检查点 (\')', run: () => cycleCheckpoint(1) },
      { label: '', sep: true },
      { label: '切换句尾标记 (E)', run: toggleSentenceEnd },
      { label: '切换连词 (J)', run: toggleWordJoin },
      { label: '切换待补导唱 (G)', run: toggleNeedsGuide },
    ],
  },
  {
    key: 'ruby',
    label: '自动注音管理',
    items: [
      { label: '全部 · 含节奏点', run: () => runRuby('kana', 'all', true) },
      { label: '按行 · 含节奏点', run: () => runRuby('kana', 'line', true) },
      { label: '所选 · 含节奏点', run: () => runRuby('kana', 'selected', true) },
      { label: '', sep: true },
      { label: '全部 · 仅注音', run: () => runRuby('kana', 'all', false) },
      { label: '按行 · 仅注音', run: () => runRuby('kana', 'line', false) },
      { label: '所选 · 仅注音', run: () => runRuby('kana', 'selected', false) },
      { label: '', sep: true },
      { label: '全部转为罗马字', run: runConvertRomaji },
      { label: '', sep: true },
      { label: '按类型删除注音', run: () => runDeleteRuby('kind', 'kana') },
      { label: '删除选中行注音', run: () => runDeleteRuby('line', 'any') },
      { label: '删除所选字符注音', run: () => runDeleteRuby('char', 'any') },
      { label: '按类型删除节奏点', run: () => runDeleteRuby('kind', 'romaji') },
      { label: '', sep: true },
      { label: '中文拼音注音', run: () => runRuby('pinyin', 'all', false) },
      { label: '中文片假名注音', run: () => runRuby('katakana', 'all', false) },
      { label: '韩文注音', run: () => runRuby('korean', 'all', false) },
      { label: '', sep: true },
      { label: '罗马音注音（当前行）', run: () => runRomaji('line') },
      { label: '罗马音注音（全曲）', run: () => runRomaji('all') },
      { label: '按内置词典自动注音', run: runAutoRuby },
      { label: showRuby.value ? '隐藏注音' : '显示注音', run: () => { showRuby.value = !showRuby.value } },
      { label: '清除全部注音', run: clearRuby },
      ...(romajiHistory.value.length ? [{ label: '撤销上一步注音 (Ctrl+Z)', run: undoRomaji }] : []),
    ],
  },
  {
    key: 'singer',
    label: '演唱者相关',
    items: [
      { label: '演唱者管理…', run: () => openDialog('roles') },
      { label: '应用演唱者（当前行）', run: applySingerToLine },
      ...roleOptions.value.map(role => ({
        label: `　应用 ${role.id} · ${role.name} 到当前行`,
        run: () => {
          selectedRoleId.value = role.id
          applySingerToLine()
        },
      })),
      { label: '按行设置演唱者…', run: () => openDialog('singers') },
      { label: '', sep: true },
      { label: '按括号标记自动分配', run: assignRoles },
    ],
  },
  {
    key: 'text',
    label: '全文本编辑',
    items: [{ label: '打开全文本编辑器…', run: () => openDialog('text') }],
  },
  {
    key: 'stamp',
    label: '时间戳工具',
    items: [
      { label: '补全时间戳…', run: openCompleteDialog },
      { label: '分离符号时间戳…', run: openSeparateDialog },
      { label: '', sep: true },
      { label: '调整原始时间戳…', run: () => openTimestampDialog('all') },
      { label: '按行调整原始时间戳…', run: () => openTimestampDialog('line') },
      { label: '调整所选字符原始时间戳…', run: () => openTimestampDialog('selected') },
      { label: '', sep: true },
      { label: '删除所有时间戳', run: () => runDeleteTimestamps('all') },
      { label: '删除所有时间戳（保留行首）', run: () => runDeleteTimestamps('keepFirst') },
      { label: '删除所选范围时间戳…', run: () => openDialog('range') },
      { label: '', sep: true },
      { label: '自动生成间奏指引', run: runInterludeGuides },
    ],
  },
])

function closeMenus() {
  openMenu.value = null
}

function toggleMenu(key: string) {
  openMenu.value = openMenu.value === key ? null : key
}
function runMenuItem(item: MenuItem) {
  if (item.sep || !item.run) return
  item.run()
  openMenu.value = null
}

/* ---------------- 快捷键 / 拖放 ---------------- */
function onKeydown(event: KeyboardEvent) {
  const target = event.target as HTMLElement | null
  if (target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) return
  const key = event.key.toLowerCase()
  if (dialog.value || waveSettingsOpen.value || aiOpen.value || exportDialogOpen.value) {
    if (event.key === 'Escape') {
      dialog.value = null
      waveSettingsOpen.value = false
      aiOpen.value = false
      exportDialogOpen.value = false
      event.preventDefault()
    }
    return
  }
  if ((event.ctrlKey || event.metaKey) && key === 'z') {
    event.preventDefault()
    if (event.shiftKey) redo()
    else undo()
    return
  }
  if ((event.ctrlKey || event.metaKey) && key === 'y') {
    event.preventDefault()
    redo()
    return
  }
  if (event.altKey && event.key === 'ArrowRight') {
    event.preventDefault()
    moveWord(1)
    return
  }
  if (key === 'a') {
    event.preventDefault()
    if (!playing.value) togglePlay()
  } else if (key === 's') {
    event.preventDefault()
    stopPlayback()
  } else if (key === 'q') {
    event.preventDefault()
    speed.value = Math.max(0.5, Math.round((speed.value - 0.05) * 100) / 100)
    applySpeed()
  } else if (key === 'w') {
    event.preventDefault()
    speed.value = Math.min(2, Math.round((speed.value + 0.05) * 100) / 100)
    applySpeed()
  } else if (event.key === ' ') {
    event.preventDefault()
    markCurrent()
  } else if (event.key === 'Backspace') {
    event.preventDefault()
    deleteLineTime()
  } else if (key === 'v') {
    event.preventDefault()
    markCurrent()
  } else if (key === 'c') {
    event.preventDefault()
    if (event.shiftKey) removeCheckpoint()
    else addCheckpoint()
  } else if (key === 'e') {
    event.preventDefault()
    toggleSentenceEnd()
  } else if (key === 'j') {
    event.preventDefault()
    toggleWordJoin()
  } else if (key === 'g') {
    event.preventDefault()
    toggleNeedsGuide()
  } else if (event.key === ';') {
    event.preventDefault()
    cycleCheckpoint(-1)
  } else if (event.key === "'") {
    event.preventDefault()
    cycleCheckpoint(1)
  } else if (key === 'f2') {
    event.preventDefault()
    openDialog('char')
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault()
    moveWord(-1)
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    moveWord(1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveLine(-1)
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveLine(1)
  } else if (event.key === '[') {
    event.preventDefault()
    moveBoundaryBy(-50)
  } else if (event.key === ']') {
    event.preventDefault()
    moveBoundaryBy(50)
  }
}

let unlistenDrop: (() => void) | null = null
const dropActive = ref(false)
const AUDIO_EXT = /\.(flac|wav|mp3|m4a|aac|ape|alac|ogg|opus|aiff|wma)$/i
const LYRICS_EXT = /\.(lrc|txt|krc|yrc|kra|krl|srt|ass|ttml|sug|yurika|n3proj|json)$/i

async function registerDrop() {
  try {
    unlistenDrop = await getCurrentWebview().onDragDropEvent(async (event) => {
      const type = event.payload.type
      if (type === 'over' || type === 'enter') { dropActive.value = true; return }
      dropActive.value = false
      if (type !== 'drop') return
      const paths = (event.payload as { paths?: string[] }).paths || []
      const audio = paths.find(path => AUDIO_EXT.test(path))
      const file = paths.find(path => LYRICS_EXT.test(path))
      if (audio) {
        karaokeStore.handoff('audio', { path: audio, name: audio.split(/[\\/]/).pop() || audio })
        peaks.value = []
        spectrogram.value = null
        spectrogramCanvas.value = null
        karaokeStore.log(`已拖入音频：${audio.split(/[\\/]/).pop()}`, 'ok')
      }
      if (file) {
        try {
          const text = await readTextFile(file)
          const parsed = parseProjectFile(file, text)
          if (parsed.project) {
            setTrack(parsed.project.track, true)
            pushRecentProject(parsed.project.name)
            karaokeStore.log(`已拖入并载入：${parsed.project.name}`, 'ok')
          }
        } catch (error) {
          karaokeStore.log(`拖入文件解析失败：${String(error)}`, 'error')
        }
      }
      if (!audio && !file && paths.length) karaokeStore.log('拖入的文件不是音频或歌词/工程文件', 'error')
    })
  } catch { /* 非 Tauri 环境静默降级 */ }
}

/* ---------------- 导出 ---------------- */
function onTimingExported(format: TimingExportFormat, filename: string) {
  karaokeStore.log(`已下载 ${format} 导出文件：${filename}`, 'ok')
}
function goNext() {
  if (!track.value.lines.length) {
    karaokeStore.log('尚未生成歌词行，请先导入歌词', 'error')
    return
  }
  const asset: KAsset = {
    path: `karaoke://timing/${Date.now()}`,
    name: `${songName.value}.json`,
    durationMs: totalMs.value,
  }
  karaokeStore.handoff('track', track.value)
  karaokeStore.handoff('timing', asset)
  karaokeStore.log(`打轴结果已交接：${track.value.lines.length} 行 / 已打轴 ${stats.value.percent}%`, 'ok')
  karaokeStore.setStep(4)
}

/* ---------------- 撤销 / 重做 ---------------- */
// flush:'sync' 保证 undo/redo 设置 restoringHistory 后能立即拦住这次写入。
watch(track, (next, prev) => {
  if (restoringHistory || !prev) return
  undoStack.push(cloneTrack(prev))
  if (undoStack.length > 200) undoStack.shift()
  redoStack.length = 0
}, { flush: 'sync' })

function undo(): void {
  const previous = undoStack.pop()
  if (!previous) {
    karaokeStore.log('没有可撤销的操作')
    return
  }
  redoStack.push(cloneTrack(track.value))
  restoringHistory = true
  track.value = previous
  punched.value = allPunchedKeys(previous)
  restoringHistory = false
  void nextTick(drawWave)
  karaokeStore.log('已撤销')
}

function redo(): void {
  const next = redoStack.pop()
  if (!next) {
    karaokeStore.log('没有可重做的操作')
    return
  }
  undoStack.push(cloneTrack(track.value))
  restoringHistory = true
  track.value = next
  punched.value = allPunchedKeys(next)
  restoringHistory = false
  void nextTick(drawWave)
  karaokeStore.log('已重做')
}

/* ---------------- 播放区间 A/B ---------------- */
function toggleRangeStart(): void {
  rangeStartMs.value = rangeStartMs.value === null ? Math.round(currentMs.value) : null
}
function toggleRangeEnd(): void {
  rangeEndMs.value = rangeEndMs.value === null ? Math.round(currentMs.value) : null
}
function clearRange(): void {
  rangeStartMs.value = null
  rangeEndMs.value = null
}
const rangeValid = computed(() => (
  rangeStartMs.value !== null
  && rangeEndMs.value !== null
  && rangeEndMs.value > rangeStartMs.value
))
const rangeStartPercent = computed(() => totalMs.value ? (rangeStartMs.value || 0) / totalMs.value * 100 : 0)
const rangeEndPercent = computed(() => totalMs.value ? (rangeEndMs.value || 0) / totalMs.value * 100 : 0)

/** 播放头越过 B 点回到 A 点（参考项目 _apply_playback_range）。 */
function applyRangeLoop(): void {
  if (!playing.value || !rangeValid.value) return
  if (currentMs.value < (rangeEndMs.value as number)) return
  playbackState.value = 'range_finished'
  seekTo(rangeStartMs.value as number)
}

/* ---------------- 生命周期 ---------------- */
watch(track, value => karaokeStore.handoff('track', value))

function scrollToLine(index: number, smooth = false): void {
  void nextTick(() => {
    const container = lyricsScroll.value
    const node = container?.querySelectorAll('.tm-line')[index] as HTMLElement | null
    if (!container || !node) return
    const top = Math.max(0, node.offsetTop - container.clientHeight / 2 + node.clientHeight / 2)
    if (smooth) container.scrollTo({ top, behavior: 'smooth' })
    else container.scrollTop = top
  })
}

function scrollToCurrentLine(): void {
  const index = currentLine.value
  scrollToLine(index)
}

/** 播放时滚动跟随「当前时间所在行」，不改动编辑光标 currentLine。 */
let lastPlaybackScrollLine = -1
function syncPlaybackScroll(): void {
  if (!playing.value || !autoScroll.value) return
  const index = playbackLineIndex.value
  if (index < 0 || index === lastPlaybackScrollLine) return
  lastPlaybackScrollLine = index
  // 跟唱用即时定位；平滑滚动在快歌里会追不上播放头。
  scrollToLine(index, false)
}

watch(activeLine, () => {
  if (autoScroll.value && !playing.value) scrollToCurrentLine()
})
watch(waveSettings, value => {
  writeWaveSettings(value)
  void nextTick(drawWave)
}, { deep: true })
watch([
  () => waveSettings.value.tagChar,
  () => waveSettings.value.tagRuby,
  () => waveSettings.value.doubleWave,
], drawWave)

watch(() => karaokeStore.logs[karaokeStore.logs.length - 1]?.text, text => {
  const last = karaokeStore.logs[karaokeStore.logs.length - 1]
  if (text && last) pushToast(text, last.level)
})

watch(() => [
  waveSettings.value.fftSize,
  waveSettings.value.overlap,
  waveSettings.value.scale,
  waveSettings.value.colormap,
  waveSettings.value.dynamicRange,
  waveSettings.value.freqMin,
  waveSettings.value.freqMax,
], () => {
  if (!audioPath.value) return
  spectrogram.value = null
  spectrogramCanvas.value = null
  void requestSpectrogram()
})

watch(() => waveSettings.value.displayMode, mode => {
  if ((mode === 'spectrum' || mode === 'both') && !spectrogram.value) void requestSpectrogram()
})
watch(audioSrc, () => {
  if (audioEl.value) audioEl.value.load()
  peaks.value = []
  spectrogram.value = null
  spectrogramCanvas.value = null
  void requestPeaks()
  if (waveSettings.value.displayMode !== 'waveform') void requestSpectrogram()
})

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('click', closeMenus)
  if (audioEl.value) {
    audioEl.value.volume = volume.value / 100
    applyPlaybackSettings()
  }
  if (karaokeStore.track?.lines?.length) setTrack(cloneTrack(karaokeStore.track), true)
  else if (karaokeStore.lyrics?.text?.trim()) importStoreLyrics()
  void nextTick(drawWave)
  if (audioPath.value) {
    void requestPeaks()
    if (waveSettings.value.displayMode !== 'waveform') void requestSpectrogram()
  }
  void registerDrop()
  if (typeof ResizeObserver !== 'undefined' && waveCanvas.value) {
    resizeObserver = new ResizeObserver(() => drawWave())
    resizeObserver.observe(waveCanvas.value)
  }
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('click', closeMenus)
  resizeObserver?.disconnect()
  unlistenDrop?.()
  stopPlaybackFrame()
  audioEl.value?.pause()
  void metronomeCtx?.close()
})
</script>

<template>
  <div class="tm-wrap k-card">
    <audio ref="audioEl" :src="audioSrc" style="display:none"
           @timeupdate="onTimeUpdate" @loadedmetadata="onLoadedMeta" @ended="onEnded"
           @play="onPlay" @pause="onPause" />

    <aside class="tm-rail">
      <button class="tm-rail__btn" :class="{ 'tm-rail__btn--active': timingView === 'timing' }" title="打轴" @click="timingView = 'timing'"><span class="tm-rail__ico">▮</span><span>打轴</span></button>
      <button class="tm-rail__btn" :class="{ 'tm-rail__btn--active': timingView === 'export' }" title="导出时间轴" @click="timingView = 'export'"><span class="tm-rail__ico">⇩</span><span>导出</span></button>
      <button class="tm-rail__btn" :class="{ 'tm-rail__btn--active': timingView === 'singers' }" title="演唱者" @click="timingView = 'singers'"><span class="tm-rail__ico">◍</span><span>演唱者</span></button>
      <span class="tm-rail__fill" />
      <button class="tm-rail__btn tm-rail__btn--small" title="波形高级设置" @click="waveSettingsOpen = true">⚙<span>设置</span></button>
    </aside>

    <div v-if="timingView === 'timing'" class="tm-main">
      <div class="tm-menu">
        <div v-for="group in menus" :key="group.key" class="tm-menu__wrap">
          <button class="tm-menu__btn" :class="{ 'tm-menu__btn--open': openMenu === group.key }" @click.stop="toggleMenu(group.key)">
            {{ group.label }} ▾
          </button>
          <div v-if="openMenu === group.key" class="tm-menu__pop" @click.stop>
            <template v-for="(item, index) in group.items" :key="`${group.key}-${index}`">
              <div v-if="item.sep" class="tm-menu__sep" />
              <button v-else class="tm-menu__item" @click="runMenuItem(item)">{{ item.label }}</button>
            </template>
          </div>
        </div>
        <button class="k-btn k-btn--ghost tm-menu__ai" :disabled="aiRunning" @click="openAiDialog">✦ AI 打轴</button>
        <label class="tm-menu__offset">全局偏移:
          <input v-model.number="globalOffset" class="k-input" type="number" step="10" @change="applyGlobalOffset" />
        </label>
      </div>

      <KaraokeTaskBar v-if="aiRunning" :running="aiRunning" :percent="aiPercent" :message="aiMessage" />

      <div class="tm-transport">
        <button class="tm-icon" title="回到开头" @click="seekTo(0)">↺</button>
        <button class="tm-play" :title="playing ? '暂停 (S)' : '播放 (A)'" @click="togglePlay">{{ playing ? '❚❚' : '▶' }}</button>
        <span class="tm-time k-mono">{{ formatClock(currentMs) }} / {{ formatClock(totalMs) }}</span>
        <span class="tm-seek-wrap">
          <input class="tm-seek" type="range" min="0" :max="totalMs || 1000" step="1"
                 :value="currentMs" @input="seekTo(Number(($event.target as HTMLInputElement).value))" />
          <i v-if="rangeStartMs !== null" class="tm-seek__mark tm-seek__mark--a" :style="{ left: `${rangeStartPercent}%` }" title="A 点" />
          <i v-if="rangeEndMs !== null" class="tm-seek__mark tm-seek__mark--b" :style="{ left: `${rangeEndPercent}%` }" title="B 点" />
        </span>
        <button class="tm-icon tm-icon--range" :class="{ 'tm-icon--on': rangeStartMs !== null }" title="设置/清除 A 点（循环起点）" @click="toggleRangeStart">A</button>
        <button class="tm-icon tm-icon--range" :class="{ 'tm-icon--on': rangeEndMs !== null }" title="设置/清除 B 点（循环终点）" @click="toggleRangeEnd">B</button>
        <button v-if="rangeStartMs !== null || rangeEndMs !== null" class="tm-icon" title="清除播放区间" @click="clearRange">×</button>
        <span class="tm-transport__label" title="变速时保持音高，不变调">速度</span>
        <input class="tm-range" type="range" min="0.5" max="2" step="0.05" v-model.number="speed" @input="applySpeed" />
        <span class="tm-transport__val">{{ speed.toFixed(2) }}x</span>
        <span class="tm-transport__label">音量</span>
        <input class="tm-range tm-range--pink" type="range" min="0" max="100" step="1" v-model.number="volume" @input="applyVolume" />
      </div>

      <div v-show="waveformVisible" class="tm-wave" :style="{ height: `${waveHeight}px` }">
        <canvas
          ref="waveCanvas"
          @pointerdown="onWavePointerDown"
          @pointermove="onWavePointerMove"
          @pointerup="onWavePointerUp"
          @pointercancel="onWavePointerUp"
        />
      </div>

      <div class="tm-amp">
        <template v-if="waveformVisible">
          <input class="tm-amp__zoom" type="range" min="1" max="100" step="1" v-model.number="zoomX" @input="drawWave" />
          <span class="tm-amp__val">{{ (zoomX / 50).toFixed(2) }}x</span>
          <span class="tm-amp__bar"><i :style="{ width: `${Math.max(4, playheadPercent)}%` }" /></span>
        </template>
        <button class="tm-amp__gear" title="根据波形自动估算 BPM" @click="detectBpm">BPM</button>
        <span class="tm-amp__name">{{ audioName || '未加载音频' }}</span>
        <button class="tm-amp__gear" title="波形高级设置" @click="waveSettingsOpen = true">⚙</button>
        <button
          class="tm-amp__toggle"
          :title="waveformVisible ? '隐藏波形' : '显示波形'"
          :aria-pressed="waveformVisible"
          @click="toggleWaveform"
        >
          <i :class="{ on: waveformVisible }" />{{ waveformVisible ? '开' : '关' }}
        </button>
      </div>

      <div class="tm-lyrics" ref="lyricsScroll">
        <div v-for="(line, index) in lines" :key="line.id + '-' + index"
             class="tm-line" :class="{ 'tm-line--active': index === currentLine }"
             @click="currentLine = index; currentWord = 0">
          <span class="tm-line__num">{{ index + 1 }}</span>
          <div class="tm-line__body">
            <div class="tm-line__text" :class="lineTextClass(index)">
              <span v-for="(char, ci) in line.chars" :key="ci" class="tm-char-wrap"
                    :class="{ 'tm-char-wrap--active': index === currentLine && ci === currentWord }">
                <span v-if="showRuby && char.ruby" class="tm-ruby" :style="charWipeStyle(index, ci)">{{ char.ruby }}</span>
                <span class="tm-char" :class="{
                  'tm-char--sentence-end': char.sentenceEnd,
                  'tm-char--word-join': char.wordJoin,
                  'tm-char--needs-guide': char.needsGuide,
                  'tm-char--checkpoint': (char.checkpoints?.length || 0) > 0,
                }" :style="charWipeStyle(index, ci)" @click.stop="togglePoint(index, ci)"
                      :title="isPunched(line.id, ci) ? `${formatDecimal(char.start)}s` : '点击打点'">{{ char.char }}</span>
                <span class="tm-beat" :class="{ 'tm-beat--on': isPunched(line.id, ci) }"
                      @click.stop="togglePoint(index, ci)">▸</span>
                <span v-if="char.checkpoints?.length" class="tm-mark tm-mark--cp" :title="`${char.checkpoints.length} 个检查点`">×{{ char.checkpoints.length }}</span>
                <span v-if="char.sentenceEnd" class="tm-mark tm-mark--end" title="句尾">⏎</span>
                <span v-if="char.wordJoin" class="tm-mark tm-mark--join" title="与下一字连词">⌒</span>
                <span v-if="char.needsGuide" class="tm-mark tm-mark--guide" title="待补导唱符">♪?</span>
              </span>
            </div>
          </div>
        </div>
        <div v-if="!lines.length" class="tm-empty">请拖入 sug 项目或者歌词文件，或 Ctrl+V 粘贴剪贴板上的歌词文件</div>
      </div>

      <div class="tm-status">
        <span class="tm-status__mode" :class="{ 'tm-status__mode--timing': playing }">模式: {{ playing ? '打轴' : '编辑' }}</span>
        <span class="tm-status__metric">{{ PLAYBACK_STATE_TEXT[playbackState] }}</span>
        <button class="tm-btn-pink" @click="markCurrent">✂ 打轴 (D)</button>
        <button class="tm-btn-dark" @click="deleteLineTime">🗑 清除当前行时间戳</button>
        <button class="tm-btn-blue" :class="{ 'tm-btn-blue--on': scrollMode !== 'never' }" @click="cycleScrollMode">↻ {{ scrollModeLabel }}</button>
        <button class="tm-btn-blue" :class="{ 'tm-btn-blue--on': keysound }" @click="toggleKeysound">♪ 按键音</button>
        <button v-if="selectedChars.size" class="tm-btn-dark" @click="deleteSelectedTimestamps">删所选时间戳 ({{ selectedChars.size }})</button>
        <span class="tm-status__keys">[A] 播放 [S] 停止 [Q] 减速 [W] 加速 [Space] 加节奏点 [BACKSPACE] 减节奏点 | 停顿点 Alt+→ 切换到下字节</span>
        <span class="tm-status__spacer" />
        <span class="tm-status__metric">当前时间 {{ formatDecimal(currentMs) }}s</span>
        <span class="tm-status__metric">{{ statusLineDetail }}</span>
        <span class="tm-status__metric">行: {{ lines.length }} | 已打轴: {{ stats.marked }}/{{ stats.total }} ({{ stats.percent }}%)</span>
        <span v-if="needsGuideCount" class="tm-status__needs">待添加导唱符：{{ needsGuideCount }}</span>
        <button class="tm-btn-next" :disabled="!lines.length" @click="goNext">下一步: 字幕生成 →</button>
      </div>
    </div>

    <TimingExportPanel
      v-else-if="timingView === 'export'"
      :track="track"
      :song-name="songName"
      @exported="(format, file) => karaokeStore.log(`已导出 ${format}：${file}`, 'ok')"
      @next="goNext"
    />

    <TimingSingersPanel
      v-else
      :roles="track.roles"
      @update:roles="setRoles"
      @notify="text => karaokeStore.log(text, 'ok')"
    />
  </div>

  <div class="tm-toasts">
    <div v-for="toast in toasts" :key="toast.id" class="tm-toast" :class="`tm-toast--${toast.level}`">
      <span class="tm-toast__icon">{{ toast.level === 'ok' ? '✓' : toast.level === 'error' ? '!' : 'ⓘ' }}</span>
      <span class="tm-toast__text">{{ toast.text }}</span>
      <button class="tm-toast__x" @click="dismissToast(toast.id)">×</button>
    </div>
  </div>

  <TimingWaveSettings
    :open="waveSettingsOpen"
    :settings="waveSettings"
    @close="waveSettingsOpen = false"
    @patch="waveSettings = { ...waveSettings, ...$event }"
    @reset="waveSettings = { ...DEFAULT_WAVE_SETTINGS }"
  />

  <TimingAiDialog
    :open="aiOpen"
    :audio-name="audioName"
    :audio-duration="fmtDuration(totalMs)"
    :has-lyrics="Boolean(track.lines.length)"
    :has-vocals="Boolean(karaokeStore.vocals)"
    :vocals-name="karaokeStore.vocals?.name"
    :model-dir="settings.modelDir || ''"
    @close="aiOpen = false"
    @run="runAutoTiming"
    @goto="karaokeStore.setStep($event)"
    @goto-models="gotoLyricsModels"
    @log="karaokeStore.log($event)"
  />

  <div v-if="dialog" class="tm-mask" @click.self="closeDialog">
    <div class="tm-dialog">
      <header class="tm-dialog__head">
        <b>{{ dialog === 'char' ? '修改所选字符' : dialog === 'line' ? '修改选中行' : dialog === 'batch' ? '批量变更' : dialog === 'range' ? '删除所选范围时间戳' : dialog === 'roles' ? '演唱者管理' : dialog === 'singers' ? '按行设置演唱者' : dialog === 'find' ? '查找替换' : dialog === 'timestamp' ? '调整原始时间戳' : dialog === 'guide' ? '导唱候选批量插入' : dialog === 'complete' ? '补全时间戳' : dialog === 'separate' ? '分离符号时间戳' : '全文本编辑' }}</b>
        <button class="tm-dialog__x" @click="closeDialog">×</button>
      </header>

      <template v-if="dialog === 'char' || dialog === 'line'">
        <p class="k-hint">{{ dialog === 'char' ? `第 ${currentLine + 1} 行第 ${currentWord + 1} 字` : `第 ${currentLine + 1} 行（时间按字数重新均摊）` }}</p>
        <input v-model="dialogText" class="k-input" :placeholder="dialog === 'char' ? '新字符' : '新的整行文本'" />
        <input v-if="dialog === 'char'" v-model="dialogRuby" class="k-input" placeholder="注音（留空删除）" />
      </template>

      <template v-else-if="dialog === 'batch'">
        <p class="k-hint">批量替换词；等长替换保留时间戳，不等长则重排该词区间。</p>
        <div class="tm-dialog__row">
          <input v-model="dialogText" class="k-input" placeholder="查找词" />
          <span>→</span>
          <input v-model="dialogText2" class="k-input" placeholder="替换为（默认同查找词）" />
        </div>
        <div class="tm-dialog__row">
          <span class="k-hint">注音（逗号分隔）</span>
          <input v-model="batchRuby" class="k-input" placeholder="例：あ,い" />
          <span class="k-hint">节奏点</span>
          <input v-model="batchCheckpoints" class="k-input" placeholder="例：1200,1500" />
        </div>
        <div class="tm-dialog__row">
          <span class="k-hint">范围</span>
          <select v-model="dialogScope" class="k-select">
            <option value="all">全轨</option>
            <option value="line">当前行</option>
          </select>
          <label><input v-model="batchLinked" type="checkbox" /> 快速连词（末字除外）</label>
          <button class="k-btn" @click="batchRuby = rubyCandidates(dialogText2 || dialogText)">查读音候补</button>
        </div>
      </template>

      <template v-else-if="dialog === 'range'">
        <p class="k-hint">删除该时间范围内所有字的时间戳（保留行结构）。</p>
        <div class="tm-dialog__row">
          <span class="k-hint">起</span>
          <input v-model.number="dialogFrom" class="k-input" type="number" step="100" /> ms
          <span class="k-hint">止</span>
          <input v-model.number="dialogTo" class="k-input" type="number" step="100" /> ms
        </div>
      </template>

      <template v-else-if="dialog === 'roles'">
        <p class="k-hint">角色 id 决定渲染行位：T1 主行、T2 副行。颜色用于字幕预览。</p>
        <div class="tm-role-list">
          <div v-for="role in track.roles" :key="role.id" class="tm-role-row">
            <span class="k-mono">{{ role.id }}</span>
            <input class="k-input" :value="role.name" @change="updateRole(role.id, { name: ($event.target as HTMLInputElement).value })" />
            <input class="tm-color" type="color" :value="role.color" @input="updateRole(role.id, { color: ($event.target as HTMLInputElement).value })" />
            <button class="k-btn k-btn--ghost" title="删除角色" @click="removeRole(role.id)">✕</button>
          </div>
        </div>
        <button class="k-btn" @click="addRole">＋ 新增角色</button>
      </template>

      <template v-else-if="dialog === 'singers'">
        <p class="k-hint">逐行指派演唱者，应用后整行字符都会换成该角色。</p>
        <div class="tm-singer-list">
          <div v-for="(line, index) in lines" :key="line.id" class="tm-singer-row">
            <span class="k-mono tm-singer-row__num">{{ index + 1 }}</span>
            <span class="tm-singer-row__text">{{ line.text || '（空行）' }}</span>
            <select v-model="lineRoles[index]" class="k-select tm-singer-row__select">
              <option v-for="role in roleOptions" :key="role.id" :value="role.id">{{ role.id }} · {{ role.name }}</option>
            </select>
          </div>
        </div>
      </template>

      <template v-else-if="dialog === 'separate'">
        <p class="k-hint">按参考项目的普通/强制复制两种模式，把符号时间戳从相邻字里剥离。</p>
        <div class="tm-dialog__row">
          <span class="k-hint">符号集合</span>
          <input v-model="separateOptions.symbols" class="k-input" placeholder="留空用内置标点集" />
        </div>
        <div class="tm-dialog__row">
          <span class="k-hint">前补偿</span>
          <input v-model.number="separateOptions.preCompMs" class="k-input" type="number" min="0" step="50" /> ms
          <span class="k-hint">后补偿</span>
          <input v-model.number="separateOptions.postCompMs" class="k-input" type="number" min="0" step="50" /> ms
          <label><input v-model="separateOptions.forceCopy" type="checkbox" /> 强制复制前字时间</label>
        </div>
      </template>

      <template v-else-if="dialog === 'complete'">
        <p class="k-hint">按参考项目补全未打轴的字；只处理勾选的字符类型。</p>
        <div class="tm-complete-grid">
          <label v-for="type in COMPLETE_TYPE_LABELS" :key="type.key">
            <input type="checkbox" :checked="completeOptions.scopeTypes.includes(type.key)" @change="toggleCompleteType(type.key)" />
            {{ type.label }}
          </label>
        </div>
        <div class="tm-dialog__row">
          <label><input v-model="completeOptions.excludeLinked" type="checkbox" /> 排除连词</label>
          <span class="k-hint">行首补偿</span>
          <input v-model.number="completeOptions.headOffsetMs" class="k-input" type="number" min="0" step="50" /> ms
          <span class="k-hint">行尾补偿</span>
          <input v-model.number="completeOptions.tailOffsetMs" class="k-input" type="number" min="0" step="50" /> ms
        </div>
      </template>

      <template v-else-if="dialog === 'guide'">
        <p class="k-hint">按参考项目扫描演唱入口与待补导唱标记，勾选后批量插入。</p>
        <div class="tm-dialog__row">
          <span class="k-hint">符号</span>
          <input v-model="guideParams.symbol" class="k-input" />
          <span class="k-hint">数量</span>
          <input v-model.number="guideParams.count" class="k-input" type="number" min="1" max="20" />
          <span class="k-hint">间隔</span>
          <input v-model.number="guideParams.durationMs" class="k-input" type="number" min="100" step="50" /> ms
        </div>
        <div class="tm-dialog__row">
          <span class="k-hint">最小空隙</span>
          <input v-model.number="guideParams.minGapMs" class="k-input" type="number" min="0" step="100" /> ms
          <label><input v-model="guideParams.fillGap" type="checkbox" /> 填满空隙</label>
          <label><input v-model="guideParams.reverse" type="checkbox" /> 反向</label>
          <label><input v-model="guideParams.newLine" type="checkbox" /> 单独成行</label>
        </div>
        <div class="tm-dialog__row">
          <span class="k-hint">已有导唱</span>
          <select v-model="guideParams.existingAction" class="k-select">
            <option value="replace">替换</option>
            <option value="append">追加</option>
          </select>
          <span class="k-hint">BPM</span>
          <input v-model.number="guideParams.bpm" class="k-input" type="number" min="10" max="600" step="0.5" />
          <button class="k-btn" @click="detectBpm(); guideParams.bpm = waveSettings.bpm || null">检测</button>
          <button class="k-btn" @click="guideParams.bpm = Math.max(10, (guideParams.bpm || 120) / 2)">半速</button>
          <button class="k-btn" @click="guideParams.bpm = Math.min(600, (guideParams.bpm || 120) * 2)">倍速</button>
        </div>
        <div class="tm-guide-list">
          <label v-for="candidate in guideCandidates" :key="candidate.key" class="tm-guide-item">
            <input type="checkbox" :checked="selectedGuideCandidates.has(candidate.key)" @change="toggleGuideCandidate(candidate.key)" />
            <span>{{ guideCandidateStatus(candidate) }}</span>
          </label>
          <p v-if="!guideCandidates.length" class="k-hint">没有扫描到候选：请先给歌词打轴，或给字加「待补导唱」标记。</p>
        </div>
      </template>

      <template v-else-if="dialog === 'timestamp'">
        <p class="k-hint">正数延后、负数提前。范围与参考项目一致：全轨 / 当前行 / 所选字符。</p>
        <div class="tm-dialog__row">
          <span class="k-hint">偏移</span>
          <input v-model.number="timestampDelta" class="k-input" type="number" step="10" /> ms
          <select v-model="timestampScope" class="k-select">
            <option value="all">全轨</option>
            <option value="line">当前行</option>
            <option value="selected">所选字符</option>
          </select>
        </div>
      </template>

      <template v-else-if="dialog === 'find'">
        <div class="tm-dialog__row">
          <input v-model="findQuery" class="k-input" placeholder="查找" @keydown.enter.prevent="findNext" />
          <input v-model="replaceText" class="k-input" placeholder="替换为" />
        </div>
        <div class="tm-dialog__row">
          <button class="k-btn" @click="findNext">查找下一个</button>
          <button class="k-btn" @click="replaceCurrent">替换</button>
          <button class="k-btn" @click="replaceAll">全部替换</button>
        </div>
        <textarea ref="textAreaEl" v-model="dialogText" class="k-textarea tm-dialog__text k-mono" spellcheck="false" />
      </template>

      <template v-else-if="dialog === 'text'">
        <p class="k-hint">每行一句歌词；行数一致时保留各行原有时间，新增行接在末尾。</p>
        <textarea ref="textAreaEl" v-model="dialogText" class="k-textarea tm-dialog__text k-mono" spellcheck="false" />
      </template>

      <footer class="tm-dialog__foot">
        <span class="k-hint" v-if="dialog === 'char'">当前字：{{ track.lines[currentLine]?.chars[currentWord]?.char || '—' }}</span>
        <span class="tm-status__spacer" />
        <button class="k-btn" @click="closeDialog">取消</button>
        <button class="k-btn k-btn--primary" @click="applyDialog">{{ dialog === 'roles' ? '完成' : '应用' }}</button>
      </footer>
    </div>
  </div>

  <TimingExportDialog
    :open="exportDialogOpen"
    :track="track"
    :song-name="songName"
    @close="exportDialogOpen = false"
    @exported="onTimingExported"
  />
</template>

<style scoped>
.tm-wrap { display: flex; gap: 8px; min-height: 0; height: 100%; background: var(--k-card); border: 1px solid var(--k-border); border-radius: 10px; padding: 8px; color: var(--k-text); }
.tm-rail { flex: 0 0 56px; display: flex; flex-direction: column; gap: 6px; background: var(--k-card-2); border: 1px solid var(--k-border); border-radius: 8px; padding: 6px 4px; }
.tm-rail__btn { display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 8px 0; border: 0; border-radius: 6px; background: transparent; color: var(--k-muted); cursor: pointer; font-size: 10px; }
.tm-rail__btn:hover { background: var(--k-accent-soft); color: var(--k-accent); }
.tm-rail__btn--active { background: var(--k-accent-soft); color: var(--k-accent); box-shadow: inset 2px 0 0 var(--k-accent); }
.tm-rail__btn--small { padding: 5px 0; font-size: 9px; }
.tm-rail__ico { font-size: 16px; line-height: 1; }
.tm-rail__fill { flex: 1; }
.tm-main { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; gap: 8px; }
.tm-menu { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.tm-menu__wrap { position: relative; }
.tm-menu__btn { background: var(--k-card-3); border: 1px solid var(--k-border); border-radius: 5px; color: var(--k-text); font-size: 11px; padding: 5px 9px; cursor: pointer; white-space: nowrap; }
.tm-menu__btn--open, .tm-menu__btn:hover { border-color: var(--k-accent); color: var(--k-accent); }
.tm-menu__pop { position: absolute; left: 0; top: calc(100% + 3px); z-index: 30; min-width: 210px; max-height: 60vh; overflow: auto; background: var(--k-card-3); border: 1px solid var(--k-border); border-radius: 6px; padding: 4px; box-shadow: var(--k-shadow-soft); }
.tm-menu__item { display: block; width: 100%; text-align: left; border: 0; background: transparent; color: var(--k-text); font-size: 11px; padding: 6px 8px; border-radius: 4px; cursor: pointer; white-space: nowrap; }
.tm-menu__item:hover { background: var(--k-accent-soft); color: var(--k-accent); }
.tm-menu__sep { height: 1px; margin: 4px 2px; background: var(--k-border); }
.tm-menu__ai { font-size: 11px; }
.tm-menu__offset { margin-left: auto; display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--k-muted); white-space: nowrap; }
.tm-menu__offset .k-input { width: 86px; }
.tm-transport { display: flex; align-items: center; gap: 8px; background: var(--k-card-2); border: 1px solid var(--k-border); border-radius: 6px; padding: 6px 10px; }
.tm-icon { width: 26px; height: 26px; border-radius: 5px; border: 1px solid var(--k-border); background: var(--k-card); color: var(--k-text); cursor: pointer; font-size: 12px; }
.tm-play { width: 30px; height: 28px; border-radius: 5px; border: 0; background: var(--k-accent); color: var(--surface-1); cursor: pointer; font-size: 12px; }
.tm-time { font-size: 12px; white-space: nowrap; }
.tm-seek-wrap { position: relative; display: flex; align-items: center; flex: 1; min-width: 100px; }
.tm-seek { width: 100%; accent-color: var(--k-accent); }
.tm-seek__mark { position: absolute; top: 50%; width: 2px; height: 16px; transform: translate(-1px, -50%); pointer-events: none; }
.tm-seek__mark--a { background: var(--k-green); }
.tm-seek__mark--b { background: var(--k-warning); }
.tm-icon--range { width: 22px; font-size: 10px; font-weight: 700; }
.tm-icon--on { border-color: var(--k-accent); background: var(--k-accent-soft); color: var(--k-accent); }
.tm-transport__label { color: var(--k-muted); font-size: 11px; }
.tm-transport__val { color: var(--k-text); font-size: 11px; min-width: 44px; }
.tm-range { width: 76px; accent-color: var(--k-blue); }
.tm-range--pink { accent-color: var(--k-accent); width: 64px; }
.tm-wave { position: relative; background: var(--k-card-2); border: 1px solid var(--k-border); border-radius: 6px; overflow: hidden; }
.tm-wave canvas { width: 100%; height: 100%; display: block; cursor: crosshair; touch-action: none; }
.tm-wave__empty { position: absolute; inset: 0; display: grid; place-items: center; color: var(--k-muted); font-size: 12px; pointer-events: none; }
.tm-amp { display: flex; align-items: center; gap: 8px; font-size: 10px; color: var(--k-muted); }
.tm-amp__zoom { width: 120px; accent-color: var(--k-accent); }
.tm-amp__val { color: var(--k-accent); min-width: 44px; }
.tm-amp__bar { flex: 1; height: 5px; border-radius: 99px; background: var(--k-border-strong); overflow: hidden; }
.tm-amp__bar i { display: block; height: 100%; background: var(--k-accent); }
.tm-amp__name { margin-left: auto; }
.tm-amp__gear { border: 0; background: transparent; color: var(--k-muted); cursor: pointer; }
.tm-amp__toggle { display: flex; align-items: center; gap: 4px; border: 0; background: transparent; color: var(--k-muted); cursor: pointer; font-size: 10px; }
.tm-amp__toggle i { display: inline-block; width: 26px; height: 14px; border-radius: 99px; background: var(--k-border-strong); position: relative; }
.tm-amp__toggle i::after { content: ''; position: absolute; left: 2px; top: 2px; width: 10px; height: 10px; border-radius: 50%; background: var(--k-muted); }
.tm-amp__toggle i.on { background: var(--k-accent); }
.tm-amp__toggle i.on::after { left: 14px; background: var(--surface-1); }
.tm-lyrics { position: relative; flex: 1 1 0; min-height: 120px; overflow-y: scroll; background: var(--k-card); border: 1px solid var(--k-border); border-radius: 6px; padding: 10px 0; scrollbar-width: thin; scrollbar-color: var(--k-muted) var(--k-card-2); }
.tm-lyrics::-webkit-scrollbar { width: 10px; }
.tm-lyrics::-webkit-scrollbar-track { background: var(--k-card-2); border-radius: 99px; }
.tm-lyrics::-webkit-scrollbar-thumb { border-radius: 99px; background: var(--k-muted); border: 2px solid var(--k-card-2); }
.tm-lyrics::-webkit-scrollbar-thumb:hover { background: var(--k-text); }
.tm-line { display: flex; gap: 12px; padding: 9px 14px; cursor: pointer; border-left: 2px solid transparent; }
.tm-line:hover { background: var(--k-accent-softer); }
.tm-line--active { background: var(--k-accent-softer); border-left-color: var(--k-accent); }
.tm-line__num { flex: 0 0 24px; color: var(--k-muted); font-size: 10px; padding-top: 8px; text-align: right; }
.tm-line__body { flex: 1; min-width: 0; }
.tm-line__text { font-size: 24px; font-weight: 700; line-height: 1.5; word-break: break-all; color: var(--k-lyric-future); transition: color 160ms ease, opacity 160ms ease; }
.tm-line__text--current { color: var(--k-lyric-current); opacity: 1; }
.tm-line__text--past { color: var(--k-lyric-past); opacity: 1; }
.tm-line__text--future { color: var(--k-lyric-future); opacity: 1; }
.tm-char-wrap { position: relative; display: inline-flex; flex-direction: column; align-items: center; margin: 0 1px; min-width: 14px; vertical-align: bottom; }
.tm-char-wrap--active .tm-char { outline: 1px solid var(--k-accent); border-radius: 3px; }
.tm-char { cursor: pointer; line-height: 1.2; }
.tm-char--sentence-end { border-right: 2px solid var(--k-warning); padding-right: 1px; }
.tm-char--word-join { text-decoration: underline dotted var(--k-blue); text-underline-offset: 3px; }
.tm-char--needs-guide::after { content: '▽'; color: var(--k-accent); font-size: 8px; vertical-align: super; }
.tm-char--checkpoint::before { content: '·'; color: var(--k-green); font-size: 14px; vertical-align: sub; line-height: 0; }
.tm-char:hover { filter: brightness(1.3); }
.tm-ruby { font-size: 9px; color: var(--k-muted); font-weight: 400; line-height: 1.2; height: 11px; }
.tm-beat { display: inline-block; font-size: 9px; color: var(--k-muted); cursor: pointer; line-height: 1; }
.tm-mark { display: inline-block; margin-left: 1px; font-size: 8px; line-height: 1; vertical-align: top; }
.tm-mark--cp { color: var(--k-blue); }
.tm-mark--end { color: var(--k-green); }
.tm-mark--join { color: var(--k-warning); }
.tm-mark--guide { color: var(--k-accent); }
.tm-beat:hover, .tm-beat--on { color: var(--k-accent); }
.tm-empty { padding: 48px 20px; text-align: center; color: var(--k-muted); font-size: 12px; }
.tm-status { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; background: var(--k-card-2); border: 1px solid var(--k-border); border-radius: 6px; padding: 6px 10px; font-size: 10px; color: var(--k-muted); }
.tm-status__mode { color: var(--k-text); padding: 1px 6px; border-radius: 4px; }
.tm-status__mode--timing { background: var(--k-warning); color: #333; font-weight: 600; }
.tm-status__keys { color: var(--k-muted); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tm-status__spacer { flex: 1; }
.tm-status__metric { color: var(--k-text); white-space: nowrap; }
.tm-status__needs { color: var(--k-warning); white-space: nowrap; }
.tm-btn-pink, .tm-btn-dark, .tm-btn-blue, .tm-btn-next { border: 0; border-radius: 5px; padding: 5px 9px; cursor: pointer; font-size: 10px; white-space: nowrap; }
.tm-btn-pink { background: var(--k-accent); color: var(--surface-1); font-weight: 600; }
.tm-btn-dark { background: var(--k-card); color: var(--k-text); }
.tm-btn-blue { background: var(--k-accent-soft); color: var(--k-blue); }
.tm-btn-blue--on { background: var(--k-blue); color: var(--surface-1); }
.tm-btn-next { background: var(--k-green); color: var(--surface-1); font-weight: 600; }
.tm-btn-next:disabled { opacity: 0.45; cursor: not-allowed; }
.tm-mask { position: fixed; inset: 0; z-index: 95; display: grid; place-items: center; background: rgba(0, 0, 0, 0.42); }
.tm-dialog { width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 64px); overflow: auto; display: flex; flex-direction: column; gap: 10px; padding: 16px; border: 1px solid var(--k-border); border-radius: 12px; background: var(--k-card); color: var(--k-text); box-shadow: 0 18px 48px rgba(0, 0, 0, 0.3); }
.tm-dialog__head { display: flex; align-items: center; justify-content: space-between; }
.tm-dialog__head b { font-size: 14px; }
.tm-dialog__x { border: 0; background: transparent; color: var(--k-muted); font-size: 18px; cursor: pointer; }
.tm-dialog__row { display: flex; align-items: center; gap: 8px; }
.tm-toasts { position: fixed; top: 172px; right: 24px; z-index: 120; display: flex; flex-direction: column; gap: 8px; pointer-events: none; }
.tm-toast { display: flex; align-items: center; gap: 8px; min-width: 220px; max-width: 360px; padding: 9px 12px; border-radius: 7px; font-size: 11px; color: #fff; box-shadow: 0 8px 24px rgba(0,0,0,.18); pointer-events: auto; }
.tm-toast--ok { background: #2bb673; }
.tm-toast--info { background: #2f80ed; }
.tm-toast--error { background: #e5484d; }
.tm-toast__icon { font-weight: 700; }
.tm-toast__text { flex: 1; }
.tm-toast__x { border: 0; background: transparent; color: #fff; cursor: pointer; font-size: 14px; line-height: 1; }
.tm-dialog__text { min-height: 260px; }
.tm-complete-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px 10px; margin: 8px 0; }
.tm-complete-grid label { display: flex; align-items: center; gap: 5px; font-size: 11px; color: var(--k-text); }
.tm-guide-list { display: flex; flex-direction: column; gap: 3px; max-height: 220px; overflow-y: auto; border: 1px solid var(--k-border); border-radius: 6px; padding: 6px 8px; }
.tm-guide-item { display: flex; align-items: center; gap: 7px; font-size: 11px; color: var(--k-text); cursor: pointer; }
.tm-dialog__foot { display: flex; align-items: center; gap: 8px; }
.tm-role-list, .tm-singer-list { display: flex; flex-direction: column; gap: 6px; max-height: 320px; overflow: auto; }
.tm-role-row { display: grid; grid-template-columns: 32px 1fr 40px 32px; gap: 6px; align-items: center; }
.tm-color { width: 32px; height: 26px; padding: 0; border: 1px solid var(--k-border); border-radius: 5px; background: transparent; }
.tm-singer-row { display: grid; grid-template-columns: 28px 1fr 130px; gap: 8px; align-items: center; font-size: 11px; }
.tm-singer-row__num { color: var(--k-muted); text-align: right; }
.tm-singer-row__text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tm-singer-row__select { padding: 4px 6px; }
</style>
