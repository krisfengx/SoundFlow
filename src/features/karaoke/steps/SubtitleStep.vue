<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { convertFileSrc } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { open as openFileDialog } from '@tauri-apps/plugin-dialog'
import { assetFromPath, karaokeStore, type KAsset } from '@/features/karaoke/store'
import {
  eventMessage,
  eventResults,
  pickAudioFile,
  pickMediaFiles,
  pickOutputFolder,
  revealDirectory,
  startKaraokeTask,
  type KaraokeEvent,
} from '@/features/karaoke/api'
import {
  STYLE_PRESETS_KEY,
  applyStylePreset,
  buildProjectPayload,
  cloneDefaultPresets,
  createProjectAutosaver,
  deleteStylePreset,
  duplicateStylePreset,
  ffmpegEncoderFor,
  findStylePreset,
  loadKaraokeProject,
  parseProjectFile,
  parseStylePresets,
  preserveAssignedRoles,
  renameStylePreset,
  saveKaraokeProject,
  saveStylePreset,
  serializeStylePresets,
  type KaraokeCodec,
  type ParsedProjectImport,
  type StylePreset,
} from '@/features/karaoke/engine/project'
import KaraokeCard from '@/features/karaoke/components/KaraokeCard.vue'
import KaraokeTaskBar from '@/features/karaoke/components/KaraokeTaskBar.vue'
import KaraokeLog from '@/features/karaoke/components/KaraokeLog.vue'
import ProjectImportDialog from '@/features/karaoke/components/ProjectImportDialog.vue'
import {
  buildExportPayload,
  formatEta,
  normalizeCodec,
  type ExportBackend,
  type ExportEncoder,
  type ExportPanelOptions,
  type ExportRange,
  type ExportWorkers,
} from '@/features/karaoke/engine/exportOptions'
import {
  detectRenderBackend,
  disposeRenderBackend,
  renderFrameWithBackend,
  type BackendInfo,
  type RenderBackend,
} from '@/features/karaoke/engine/gpuRenderer'
import {
  DEFAULT_STYLE,
  type KBackground,
  type KChar,
  type KFrame,
  type KLine,
  type KStyle,
  type KTrack,
} from '@/features/karaoke/engine/types.ts'
import { collectFrameTimes } from '@/features/karaoke/engine/render.ts'
import { exportWithGpu, type GpuExportDone, type GpuExportProgress } from '@/features/karaoke/engine/gpuExport'
import { buildNativeExportPayload, NATIVE_EXPORT_ACTION } from '@/features/karaoke/engine/nativeExport'
import {
  DEFAULT_OUTPUT_NAME_TEMPLATE,
  RESOLUTION_OPTIONS,
  buildOutputFileName,
  presetForSize,
  resolutionFor,
  type ResolutionPreset,
} from '@/features/karaoke/engine/exportNaming'

type Mode = 'edit' | 'export'
type PanelTab = 'role' | 'layout' | 'time' | 'effect' | 'title'
type PreviewBackendChoice = 'auto' | RenderBackend
type CodecKey = KaraokeCodec

interface LyricRow {
  id: number
  group: string
  track: 'T1' | 'T2'
  role: string
  effect: string
  text: string
  layout: string
  time: number
  end: number
}

const mode = ref<Mode>('edit')
const panelTab = ref<PanelTab>('role')
const previewVisible = ref(true)
const previewMin = ref(false)
const fileMenu = ref(false)
const assetMenu = ref(false)
const pickedBackground = ref<KAsset | null>(null)
const background = computed(() => pickedBackground.value ?? karaokeStore.video)
const projectName = computed(() => karaokeStore.lyrics?.name || karaokeStore.track?.name || '未命名工程')

const rows = ref<LyricRow[]>([])
const selectedIndex = ref(0)
const selected = computed(() => rows.value[selectedIndex.value] ?? rows.value[0] ?? null)
const previewChars = computed(() => (selected.value ? Array.from(selected.value.text) : []))

function parseLyrics() {
  const raw = karaokeStore.lyrics?.text?.trim() || ''
  // 没有真实歌词时留空，显示空状态；绝不用内置假歌词伪装成已加载。
  const lines = raw ? raw.split(/\r?\n/).filter(line => line.trim()) : []
  const parsed: LyricRow[] = []
  for (let i = 0; i < lines.length; i += 2) {
    const group = `§ S${Math.floor(i / 4) + 1}·P${Math.floor(i / 2) % 2 + 1}`
    for (let t = 0; t < 2; t++) {
      const line = lines[i + t]
      if (!line) continue
      const match = line.match(/\[(\d+):(\d+(?:\.\d+)?)\]/)
      const time = match ? Number(match[1]) * 60 + Number(match[2]) : i * 2 + t * 2
      const text = line.replace(/\[\d+:\d+(?:\.\d+)?\]/g, '').trim()
      parsed.push({
        id: parsed.length,
        group,
        track: t === 0 ? 'T1' : 'T2',
        role: '(默认)',
        effect: '全词 · 淡入 / 淡出',
        text,
        layout: '2 行布局 (默认)',
        time,
        end: time + 3.6,
      })
    }
  }
  rows.value = parsed
  selectedIndex.value = 0
}
watch(() => karaokeStore.lyrics?.text, parseLyrics, { immediate: true })

const groups = computed(() => {
  const map = new Map<string, LyricRow[]>()
  rows.value.forEach(row => {
    const list = map.get(row.group) || []
    list.push(row)
    map.set(row.group, list)
  })
  return Array.from(map, ([name, items]) => ({ name, items }))
})
const totalSeconds = computed(() => {
  const last = rows.value.reduce((max, row) => Math.max(max, row.end), 0)
  return Math.max(15, Math.ceil((last + 2) / 5) * 5)
})
const rulerMarks = computed(() => Array.from({ length: totalSeconds.value / 5 + 1 }, (_, i) => i * 5))
function formatTime(seconds: number) {
  return `0:${String(Math.floor(seconds)).padStart(2, '0')}`
}

// 右侧属性面板
function loadStylePresets(): StylePreset[] {
  try {
    return parseStylePresets(localStorage.getItem(STYLE_PRESETS_KEY))
  } catch {
    return cloneDefaultPresets()
  }
}
const stylePresets = ref<StylePreset[]>(loadStylePresets())
const globalPreset = ref(stylePresets.value[0]?.name || '全局默认')
watch(stylePresets, presets => {
  try {
    localStorage.setItem(STYLE_PRESETS_KEY, serializeStylePresets(presets))
  } catch (error) {
    karaokeStore.log(`样式预设保存失败：${String(error)}`, 'error')
  }
}, { deep: true })

const colors = ref({
  role: '#ff5c8a',
  before: '#ffffff',
  main: '#ffffff',
  ruby: '#ffd1e0',
  stroke1: '#3a1020',
  stroke2: '#ffffff',
  decor: '#ff5c8a',
})
const colorLabels: Array<{ key: keyof typeof colors.value; label: string }> = [
  { key: 'role', label: '角色' },
  { key: 'before', label: '走字前' },
  { key: 'main', label: '主文字' },
  { key: 'ruby', label: '注音' },
  { key: 'stroke1', label: '描边1' },
  { key: 'stroke2', label: '描边2' },
  { key: 'decor', label: '装饰' },
]
const fontFamily = ref('UD デジタル 教育字体 N-B')
const fontSize = ref(100)
const fontWeight = ref('700')
const strokeDensity = ref(2)
const rubySize = ref(48)
const lineGap = ref(15)
const panelTabs: Array<{ key: PanelTab; label: string }> = [
  { key: 'role', label: '角色' },
  { key: 'layout', label: '布局' },
  { key: 'time', label: '时间' },
  { key: 'effect', label: '特效' },
  { key: 'title', label: '标题' },
]

interface AdvancedStyleState {
  gradientOn: boolean
  gradientFrom: string
  gradientTo: string
  fillImage: string
  doubleOutline: boolean
  outlineInner: string
  glow: number
  vertical: boolean
  rtl: boolean
  wipe: KStyle['wipe']
  nextPreview: boolean
  pagination: boolean
  pageBackground: boolean
  pageBackgroundValue: string
  particles: boolean
  titleEffect: NonNullable<KStyle['titleEffect']>
  guideSvg: string
  guideKey: string
}

const advanced = ref<AdvancedStyleState>({
  gradientOn: false,
  gradientFrom: '#ffffff',
  gradientTo: '#ff5c8a',
  fillImage: '',
  doubleOutline: true,
  outlineInner: '',
  glow: 0,
  vertical: false,
  rtl: false,
  wipe: 'sweep',
  nextPreview: true,
  pagination: true,
  pageBackground: false,
  pageBackgroundValue: '#3a1020',
  particles: false,
  titleEffect: 'none',
  guideSvg: '',
  guideKey: 'note',
})

function syncAdvancedFromStyle(style: KStyle): void {
  const merged = { ...DEFAULT_STYLE, ...style }
  advanced.value = {
    gradientOn: Array.isArray(merged.gradient) && merged.gradient.length === 2,
    gradientFrom: merged.gradient?.[0] || '#ffffff',
    gradientTo: merged.gradient?.[1] || '#ff5c8a',
    fillImage: merged.fillImage || '',
    doubleOutline: merged.doubleOutline !== false,
    outlineInner: merged.outlineInner || '',
    glow: Math.max(0, Math.min(3, Math.round(merged.glow))),
    vertical: Boolean(merged.vertical),
    rtl: Boolean(merged.rtl),
    wipe: merged.wipe === 'instant' || merged.wipe === 'none' ? merged.wipe : 'sweep',
    nextPreview: Boolean(merged.nextPreview),
    pagination: merged.pagination !== false,
    pageBackground: Boolean(merged.background),
    pageBackgroundValue: merged.background || '#3a1020',
    particles: Boolean(merged.particles),
    titleEffect: merged.titleEffect || 'none',
    guideSvg: merged.guideSvg || '',
    guideKey: advanced.value.guideKey,
  }
}
syncAdvancedFromStyle(karaokeStore.style)

// ---- 逐字渲染内核接线：预览使用真正的 Canvas 渲染引擎 ----
const renderTrack = computed<KTrack>(() => {
  if (karaokeStore.track?.lines?.length) return karaokeStore.track
  const roles = [
    { id: 'T1', name: '主唱', color: colors.value.main, beforeColor: colors.value.before, outline: colors.value.stroke1 },
    { id: 'T2', name: '和声', color: colors.value.role, beforeColor: colors.value.before, outline: colors.value.stroke1 },
  ]
  const lines: KLine[] = rows.value.map((row, index) => {
    const chars: KChar[] = Array.from(row.text).map((char, i, all) => {
      const span = (row.end - row.time) / Math.max(1, all.length)
      return {
        char,
        start: Math.round((row.time + span * i) * 1000),
        end: Math.round((row.time + span * (i + 1)) * 1000),
        role: row.track === 'T2' ? 'T2' : 'T1',
      }
    })
    return {
      id: `L${index}`, chars,
      start: Math.round(row.time * 1000), end: Math.round(row.end * 1000),
      page: Math.floor(index / 2) + 1, row: row.track === 'T2' ? 1 : 0,
    }
  })
  return { id: 'subtitle-preview', name: projectName.value, lines, roles }
})

const renderStyle = computed<KStyle>(() => {
  const state = advanced.value
  // 只读本地控件状态，不读 karaokeStore.style：下方 watcher 会把结果写回 store，
  // 若这里同时读取 store.style 会构成「computed 读 store → watch 写 store」的响应式死循环
  // （表现为 Maximum recursive updates exceeded / 页面白屏）。KStyle 的每个字段都由本地 ref 覆盖，
  // 外部载入工程时由 syncStyleRefs() 单向把 store.style 同步到这些 ref，无需在此反向读取。
  return {
    ...DEFAULT_STYLE,
    fontFamily: fontFamily.value,
    fontSize: fontSize.value,
    fontWeight: Number(fontWeight.value),
    primary: colors.value.main,
    secondary: colors.value.before,
    outline: colors.value.stroke1,
    rubyColor: colors.value.ruby,
    outlineWidth: strokeDensity.value,
    rubyFontSize: rubySize.value,
    glow: state.glow,
    gradient: state.gradientOn ? [state.gradientFrom, state.gradientTo] : undefined,
    fillImage: state.fillImage,
    doubleOutline: state.doubleOutline,
    outlineInner: state.outlineInner,
    vertical: state.vertical,
    rtl: state.rtl,
    wipe: state.wipe,
    nextPreview: state.nextPreview,
    pagination: state.pagination,
    background: state.pageBackground ? state.pageBackgroundValue : null,
    particles: state.particles,
    titleEffect: state.titleEffect,
    guideSvg: state.guideSvg,
  }
})
watch(renderStyle, style => { karaokeStore.style = { ...style } }, { immediate: true, deep: true })

function syncStyleRefs(style: KStyle): void {
  const merged = { ...DEFAULT_STYLE, ...style }
  fontFamily.value = merged.fontFamily
  fontSize.value = merged.fontSize
  fontWeight.value = String(merged.fontWeight)
  strokeDensity.value = merged.outlineWidth
  rubySize.value = merged.rubyFontSize
  colors.value.main = merged.primary
  colors.value.before = merged.secondary
  colors.value.stroke1 = merged.outline
  colors.value.ruby = merged.rubyColor || colors.value.ruby
  syncAdvancedFromStyle(merged)
}

const previewTime = ref(0)
const playingPreview = ref(true)
let previewRaf = 0
let lastFrameTs = 0
function previewTick(ts: number) {
  if (lastFrameTs) {
    const delta = ts - lastFrameTs
    if (playingPreview.value && delta < 1000) {
      previewTime.value += delta
      const lines = renderTrack.value.lines
      const end = lines.reduce((max, line) => Math.max(max, line.end), 0)
      if (lines.length && previewTime.value > end + 1200) previewTime.value = lines[0].start
    }
  }
  lastFrameTs = ts
  previewRaf = requestAnimationFrame(previewTick)
}
onMounted(() => {
  backendProbe.value = detectRenderBackend()
  previewRaf = requestAnimationFrame(previewTick)
  requestBackendPreview(true)
  void registerDrop()
})
onBeforeUnmount(() => {
  cancelAnimationFrame(previewRaf)
  disposeRenderBackend()
  unlistenDrop?.()
})

const previewSrc = computed(() => {
  const path = background.value?.path
  if (!path) return ''
  return `file:///${path.replace(/\\/g, '/').replace(/^\/+/, '')}`
})
const previewName = computed(() => background.value?.name || '未选择背景素材')
/** 静态图片 / 图片序列背景用 <img>，纯色用色块；其余仍用 <video>。 */
const previewImage = computed(() => {
  const bg = karaokeStore.background
  if (bg.type === 'image' || bg.type === 'sequence') return convertFileSrc(bg.value)
  return ''
})
const previewColor = computed(() => (karaokeStore.background.type === 'color' ? karaokeStore.background.value : ''))

// 预览渲染后端：自动模式用探测结果，用户可手动切 CPU / GPU 并立刻重绘当前帧。
const backendProbe = ref<BackendInfo>({ backend: 'cpu', reason: '尚未探测渲染后端', offscreen: false })
const previewBackend = ref<PreviewBackendChoice>('auto')
const backendCanvas = ref<HTMLCanvasElement | null>(null)
const activeRenderBackend = computed<RenderBackend>(() =>
  previewBackend.value === 'auto' ? backendProbe.value.backend : previewBackend.value,
)
const backendLabel = computed(() => activeRenderBackend.value === 'gpu' ? 'GPU 离屏' : 'CPU 软件')
let previewPaintSeq = 0
let lastPreviewPaint = 0

async function paintBackendPreview(): Promise<void> {
  const canvas = backendCanvas.value
  if (!canvas) return
  const seq = ++previewPaintSeq
  const frame: KFrame = {
    timeMs: previewTime.value,
    track: renderTrack.value,
    style: renderStyle.value,
    background: { type: 'none', value: '' },
    width: 1280,
    height: 720,
  }
  canvas.width = frame.width
  canvas.height = frame.height
  try {
    const result = await renderFrameWithBackend(canvas, frame, activeRenderBackend.value)
    if (seq !== previewPaintSeq) return
    if (result.blob && typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(result.blob)
      if (seq !== previewPaintSeq) {
        bitmap.close?.()
        return
      }
      const ctx = canvas.getContext('2d')
      ctx?.clearRect(0, 0, canvas.width, canvas.height)
      ctx?.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      bitmap.close?.()
    }
  } catch (error) {
    if (seq !== previewPaintSeq) return
    karaokeStore.log(`预览渲染失败（${backendLabel.value}）：${String(error)}`, 'error')
    if (activeRenderBackend.value === 'gpu') {
      previewBackend.value = 'cpu'
      void paintBackendPreview()
    }
  }
}

function requestBackendPreview(force = false): void {
  const now = performance.now()
  if (!force && now - lastPreviewPaint < 120) return
  lastPreviewPaint = now
  void paintBackendPreview()
}

watch(
  () => [previewTime.value, renderTrack.value, renderStyle.value, activeRenderBackend.value] as const,
  () => requestBackendPreview(),
  { deep: true, flush: 'post' },
)

async function onBackendChoiceChange(): Promise<void> {
  playingPreview.value = false
  karaokeStore.log(`预览渲染后端已切换为：${backendLabel.value}`)
  await paintBackendPreview()
}

function dirOf(path: string) {
  return path.replace(/[\\/][^\\/]+$/, '')
}
function toggleFileMenu() {
  assetMenu.value = false
  fileMenu.value = !fileMenu.value
}
function toggleAssetMenu() {
  fileMenu.value = false
  assetMenu.value = !assetMenu.value
}
/* ---------------- 文件管理与素材菜单 ---------------- */
const RECENT_KEY = 'soundflow:karaoke:recentSubtitleProjects'
const recentProjects = ref<string[]>(readRecentProjects())
const backupOnSave = ref(localStorage.getItem('soundflow:karaoke:backupOnSave') !== '0')
const leadInMs = ref(Number(localStorage.getItem('soundflow:karaoke:leadInMs') || 0) || 0)
const leadOutMs = ref(Number(localStorage.getItem('soundflow:karaoke:leadOutMs') || 0) || 0)
const settingsOpen = ref(false)
const assetsOpen = ref(false)
const dropActive = ref(false)
const pendingImage = ref('')

function readRecentProjects(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]')
    return Array.isArray(raw) ? raw.map(String).filter(Boolean).slice(0, 6) : []
  } catch {
    return []
  }
}
function pushRecentProject(name: string) {
  const next = [name, ...recentProjects.value.filter(item => item !== name)].slice(0, 6)
  recentProjects.value = next
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)) } catch { /* 忽略配额错误 */ }
}

function newProject() {
  fileMenu.value = false
  karaokeStore.track = null
  karaokeStore.lyrics = null
  karaokeStore.background = { type: 'none', value: '' }
  pickedBackground.value = null
  karaokeStore.log('已新建字幕工程', 'ok')
}

async function saveProjectAs() {
  fileMenu.value = false
  const name = window.prompt('另存为工程名称', projectName.value)?.trim()
  if (!name) return
  try {
    const project = buildProjectPayload(renderTrack.value, renderStyle.value, currentProjectBackground(), name, {
      leadInMs: leadInMs.value,
      leadOutMs: leadOutMs.value,
    })
    const result = await saveKaraokeProject(project)
    pushRecentProject(project.name)
    karaokeStore.log(`工程已另存为「${project.name}」：${result.path}`, 'ok')
  } catch (error) {
    karaokeStore.log(`另存为失败：${String(error)}`, 'error')
  }
}

async function loadRecentProject(name: string) {
  fileMenu.value = false
  try {
    const project = await loadKaraokeProject(name)
    karaokeStore.track = project.track
    karaokeStore.style = { ...project.style }
    karaokeStore.background = { ...project.background }
    syncStyleRefs(project.style)
    pushRecentProject(project.name)
    karaokeStore.log(`已载入最近工程「${project.name}」`, 'ok')
  } catch (error) {
    karaokeStore.log(`载入最近工程失败：${String(error)}`, 'error')
  }
}

function openSettingsDialog() {
  fileMenu.value = false
  settingsOpen.value = true
}

function applySettings() {
  try {
    localStorage.setItem('soundflow:karaoke:backupOnSave', backupOnSave.value ? '1' : '0')
    localStorage.setItem('soundflow:karaoke:leadInMs', String(Math.max(0, Math.round(leadInMs.value))))
    localStorage.setItem('soundflow:karaoke:leadOutMs', String(Math.max(0, Math.round(leadOutMs.value))))
  } catch { /* 忽略配额错误 */ }
  settingsOpen.value = false
  karaokeStore.log(`保存与备份设置已更新：备份${backupOnSave.value ? '开启' : '关闭'}，前黑 ${leadInMs.value}ms / 后黑 ${leadOutMs.value}ms`, 'ok')
}

async function openBackupDir() {
  fileMenu.value = false
  const path = outDir.value || background.value?.path
  if (!path) {
    karaokeStore.log('尚未选择输出目录或素材，无法定位备份目录')
    return
  }
  try {
    await revealDirectory(outDir.value || dirOf(path))
  } catch (error) {
    karaokeStore.log(`打开目录失败：${String(error)}`, 'error')
  }
}

function refreshAssets() {
  fileMenu.value = false
  syncStyleRefs(karaokeStore.style)
  parseLyrics()
  karaokeStore.log(`素材状态已刷新：${rows.value.length} 行字幕 / 背景 ${background.value?.name || '未设置'}`, 'ok')
}

function resetPreferences() {
  fileMenu.value = false
  syncStyleRefs(DEFAULT_STYLE)
  advanced.value = { ...advanced.value, gradientOn: false, glow: 0, vertical: false, rtl: false, particles: false, titleEffect: 'none' }
  karaokeStore.log('已恢复默认偏好（样式与高级开关）', 'ok')
}

async function chooseImageBackground(kind: 'image' | 'sequence') {
  assetMenu.value = false
  const selected = await openFileDialog({
    multiple: false,
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
  }).catch(() => null)
  if (typeof selected !== 'string') return
  karaokeStore.background = { type: kind, value: selected }
  pickedBackground.value = null
  karaokeStore.log(`已设置${kind === 'image' ? '静态图片' : '图片序列首帧'}背景：${selected.split(/[\\/]/).pop()}`, 'ok')
}

function chooseColorBackground() {
  assetMenu.value = false
  const color = window.prompt('纯色背景颜色（#RRGGBB）', '#000000')?.trim()
  if (!color) return
  karaokeStore.background = { type: 'color', value: color }
  pickedBackground.value = null
  karaokeStore.log(`已设置纯色背景：${color}`, 'ok')
}

async function chooseBackgroundAudio() {
  assetMenu.value = false
  const path = await pickAudioFile()
  if (!path) return
  karaokeStore.handoff('audio', assetFromPath(path))
  karaokeStore.log(`已设置独立音频：${path.split(/[\\/]/).pop()}`, 'ok')
}

/* ---------------- 拖放导入 ---------------- */
const VIDEO_EXT = /\.(mp4|mkv|mov|avi|webm)$/i
const IMAGE_EXT = /\.(png|jpg|jpeg|webp|bmp)$/i
const AUDIO_EXT = /\.(mp3|wav|flac|m4a|aac|ape|alac|ogg)$/i
const PROJECT_EXT = /\.(yurika|sug|lrc|n3proj|krc|yrc|txt|json)$/i
let unlistenDrop: (() => void) | null = null

async function registerDrop() {
  try {
    unlistenDrop = await getCurrentWebview().onDragDropEvent(async (event) => {
      const type = event.payload.type
      if (type === 'over' || type === 'enter') { dropActive.value = true; return }
      dropActive.value = false
      if (type !== 'drop') return
      const paths = (event.payload as { paths?: string[] }).paths || []
      const video = paths.find(path => VIDEO_EXT.test(path))
      const image = paths.find(path => IMAGE_EXT.test(path))
      const audio = paths.find(path => AUDIO_EXT.test(path))
      const project = paths.find(path => PROJECT_EXT.test(path))
      if (video) {
        pickedBackground.value = assetFromPath(video)
        karaokeStore.background = { type: 'video', value: video }
        karaokeStore.log(`已拖入背景视频：${assetFromPath(video).name}`, 'ok')
      }
      if (image && !video) {
        karaokeStore.background = { type: 'image', value: image }
        pickedBackground.value = null
        karaokeStore.log(`已拖入背景图片：${image.split(/[\\/]/).pop()}`, 'ok')
      }
      if (audio) {
        karaokeStore.handoff('audio', assetFromPath(audio))
        karaokeStore.log(`已拖入独立音频：${assetFromPath(audio).name}`, 'ok')
      }
      if (project) {
        try {
          const text = await readTextFile(project)
          handleProjectImport(parseProjectFile(project.split(/[\\/]/).pop() || 'project', text))
        } catch (error) {
          karaokeStore.log(`拖入文件解析失败：${String(error)}`, 'error')
        }
      }
      if (!video && !image && !audio && !project && paths.length) {
        karaokeStore.log('拖入的文件不是视频/图片/音频/字幕文件', 'error')
      }
    })
  } catch { /* 非 Tauri 环境静默降级 */ }
}

/** 借 worker 读文本文件（桌面端没有通用前端读取通道）。 */
async function readTextFile(path: string): Promise<string> {
  let task: { stop: () => void } | null = null
  return await new Promise<string>((resolve, reject) => {
    void startKaraokeTask('read_text_file', { path }, (ev) => {
      if (ev.type === 'task_done') {
        resolve(String(ev.payload?.text ?? ''))
        task?.stop()
      } else if (ev.type === 'error') {
        reject(new Error(eventMessage(ev) || '读取失败'))
        task?.stop()
      }
    }).then(handle => { task = handle })
  })
}

async function chooseBackground() {
  assetMenu.value = false
  try {
    const paths = await pickMediaFiles()
    if (paths[0]) {
      pickedBackground.value = assetFromPath(paths[0])
      karaokeStore.log(`已设置背景素材：${pickedBackground.value.name}`, 'ok')
    }
  } catch (error) {
    karaokeStore.log(`选择背景素材失败：${String(error)}`, 'error')
  }
}
function useCurrentVideo() {
  assetMenu.value = false
  pickedBackground.value = null
  if (!karaokeStore.video) karaokeStore.log('当前工程尚无视频素材', 'error')
}
async function openProjectDir() {
  fileMenu.value = false
  const path = background.value?.path || karaokeStore.timing?.path
  if (!path) {
    karaokeStore.log('尚未选择工程素材目录')
    return
  }
  try {
    await revealDirectory(dirOf(path))
  } catch (error) {
    karaokeStore.log(`打开目录失败：${String(error)}`, 'error')
  }
}
function currentProjectBackground(): KBackground {
  if (karaokeStore.background.type !== 'none') return { ...karaokeStore.background }
  return background.value?.path
    ? { type: 'video', value: background.value.path }
    : { type: 'none', value: '' }
}
function currentProject() {
  return buildProjectPayload(
    renderTrack.value,
    renderStyle.value,
    currentProjectBackground(),
    projectName.value,
  )
}

// 关键编辑后防抖保存，另有 30s 定时兜底；失败只记日志，不打断编辑。
const projectAutosaver = createProjectAutosaver({
  getProject: () => currentProject(),
  save: project => saveKaraokeProject(project, { backup: false }),
  onError: error => karaokeStore.log(`工程自动保存失败：${String(error)}`, 'error'),
  debounceMs: 1500,
  intervalMs: 30000,
})
watch(
  () => [karaokeStore.track, renderStyle.value, karaokeStore.background] as const,
  () => projectAutosaver.schedule(),
  { deep: true },
)
onBeforeUnmount(() => projectAutosaver.stop())

async function saveProject() {
  fileMenu.value = false
  const project = currentProject()
  try {
    const result = await saveKaraokeProject(project, { backup: backupOnSave.value })
    pushRecentProject(project.name)
    karaokeStore.log(`工程「${project.name}」已保存：${result.path}`, 'ok')
  } catch (error) {
    karaokeStore.log(`工程保存失败：${String(error)}`, 'error')
  }
}

async function openSavedProject() {
  fileMenu.value = false
  try {
    const project = await loadKaraokeProject(projectName.value)
    karaokeStore.track = project.track
    karaokeStore.style = { ...project.style }
    karaokeStore.background = { ...project.background }
    syncStyleRefs(project.style)
    karaokeStore.log(`工程「${project.name}」已载入`, 'ok')
  } catch (error) {
    karaokeStore.log(`工程载入失败：${String(error)}`, 'error')
  }
}

// 「打开工程…」统一走导入对话框，四种格式先解析预览，再 handoff 到共享 store。
const importDialogOpen = ref(false)
function openProject(): void {
  fileMenu.value = false
  importDialogOpen.value = true
}
function handleProjectImport(result: ParsedProjectImport): void {
  const project = result.project
  karaokeStore.track = preserveAssignedRoles(karaokeStore.track, project.track)
  karaokeStore.style = { ...project.style }
  karaokeStore.background = { ...project.background }
  syncStyleRefs(project.style)
  result.warnings.forEach(warning => karaokeStore.log(warning))
  karaokeStore.log(`工程「${project.name}」已导入（${result.format}）`, 'ok')
}

// ---- 样式预设管理：只改样式，不触碰任何已分配的逐字角色 ----
function onPresetChange(): void {
  const preset = findStylePreset(stylePresets.value, globalPreset.value)
  if (!preset) return
  syncStyleRefs(preset.style)
  karaokeStore.log(`已切换样式预设「${preset.name}」`)
}
function createPreset(): void {
  const name = window.prompt('新样式预设名称', `自定义样式 ${stylePresets.value.length + 1}`)?.trim()
  if (!name) return
  stylePresets.value = saveStylePreset(stylePresets.value, renderStyle.value, name)
  globalPreset.value = name
  karaokeStore.log(`已保存样式预设「${name}」`, 'ok')
}
function renamePreset(): void {
  const current = findStylePreset(stylePresets.value, globalPreset.value)
  if (!current) return
  const name = window.prompt('重命名样式预设', current.name)?.trim()
  if (!name) return
  stylePresets.value = renameStylePreset(stylePresets.value, current.id, name)
  globalPreset.value = name
  karaokeStore.log(`样式预设已重命名为「${name}」`, 'ok')
}
function copyPreset(): void {
  const current = findStylePreset(stylePresets.value, globalPreset.value)
  if (!current) return
  const result = duplicateStylePreset(stylePresets.value, current.id)
  stylePresets.value = result.presets
  if (result.copy) {
    globalPreset.value = result.copy.name
    karaokeStore.log(`已复制样式预设「${result.copy.name}」`, 'ok')
  }
}
function removePreset(): void {
  const current = findStylePreset(stylePresets.value, globalPreset.value)
  if (!current) return
  const next = deleteStylePreset(stylePresets.value, current.id)
  if (next.length === stylePresets.value.length) {
    karaokeStore.log('内置样式预设不能删除')
    return
  }
  stylePresets.value = next
  globalPreset.value = next[0]?.name || '全局默认'
  onPresetChange()
  karaokeStore.log(`已删除样式预设「${current.name}」（逐字角色未改动）`, 'ok')
}
function restoreDefaultPreset(): void {
  const current = findStylePreset(stylePresets.value, globalPreset.value)
  const builtin = current?.builtin
    ? cloneDefaultPresets().find(item => item.id === current.id)
    : undefined
  syncStyleRefs(builtin?.style ?? DEFAULT_STYLE)
  karaokeStore.log('已恢复默认样式（逐字角色未改动）', 'ok')
}

// ---- 高级渲染控件：所有开关都直接写入 renderStyle，禁止假入口 ----
function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}
async function onFillImagePick(event: Event): Promise<void> {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  try {
    advanced.value.fillImage = await readAsDataUrl(file)
    karaokeStore.log(`已设置图片填充：${file.name}`, 'ok')
  } catch (error) {
    karaokeStore.log(`图片填充读取失败：${String(error)}`, 'error')
  }
}
async function onGuideSvgPick(event: Event): Promise<void> {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  try {
    advanced.value.guideSvg = await readAsDataUrl(file)
    applyGuideToCurrentLine()
    karaokeStore.log(`已设置自定义导唱符：${file.name}`, 'ok')
  } catch (error) {
    karaokeStore.log(`导唱符 SVG 读取失败：${String(error)}`, 'error')
  }
}
function currentLineIndex(): number {
  const track = karaokeStore.track
  if (!track?.lines.length) return -1
  const id = selected.value?.id
  const found = track.lines.findIndex(line => line.id === `L${Number(id) + 1}` || line.id === String(id))
  return found >= 0 ? found : Math.min(selectedIndex.value, track.lines.length - 1)
}
function mutateCurrentLine(mutator: (line: KLine) => KLine): void {
  const track = karaokeStore.track
  const index = currentLineIndex()
  if (!track || index < 0) {
    karaokeStore.log('当前没有可修改的字幕行')
    return
  }
  const lines = track.lines.map((line, i) => i === index ? mutator(line) : line)
  karaokeStore.track = { ...track, lines }
}
function toggleCurrentLineTitle(): void {
  mutateCurrentLine(line => {
    const next = { ...line }
    if (next.effect === 'title') delete next.effect
    else next.effect = 'title'
    return next
  })
}
function applyGuideToCurrentLine(): void {
  const key = advanced.value.guideKey.trim() || 'note'
  mutateCurrentLine(line => ({
    ...line,
    chars: line.chars.map(char => ({ ...char, guide: key })),
  }))
}

// 导出：默认走 subtitle_export_v2，旧 subtitle_export 通过兼容开关保留。
const outDir = ref('')
const exportEncoder = ref<ExportEncoder>('cpu')
const codec = ref<CodecKey>('h264')
const crf = ref(18)
const preset = ref('medium')
const fps = ref<30 | 60 | 120>(60)
const workers = ref<ExportWorkers>(8)
const exportBackend = ref<'auto' | ExportBackend>('auto')
const rangeStart = ref<number | null>(null)
const rangeEnd = ref<number | null>(null)
const keepIntermediates = ref(false)
const legacyExport = ref(false)
const running = ref(false)
const percent = ref(0)
const message = ref('')
const stage = ref('prepare')
const renderedFrames = ref(0)
const totalFrames = ref(0)
const renderFps = ref(0)
const etaSeconds = ref<number | null>(null)
const currentChunk = ref(0)
const totalChunks = ref(1)
const exportWidth = ref(1920)
const exportHeight = ref(1080)
/** 输出格式：当前只有 MP4 走完整导出链，其余档位保留占位并明确提示。 */
const outputFormat = ref<'mp4' | 'pngAlpha' | 'pngBg' | 'prores' | 'quicktime'>('mp4')
const OUTPUT_FORMATS: Array<{ value: typeof outputFormat.value; label: string; supported: boolean; hint?: string }> = [
  { value: 'mp4', label: 'MP4 视频', supported: true },
  { value: 'pngAlpha', label: 'PNG 序列（透明字幕）', supported: false, hint: '需要透明通道逐帧输出，当前导出链只合成 MP4' },
  { value: 'pngBg', label: 'PNG 序列（含背景）', supported: false, hint: '需要透明通道逐帧输出，当前导出链只合成 MP4' },
  { value: 'prores', label: '透明视频 ProRes 4444', supported: false, hint: '需要 alpha 通道编码，尚未接入 ffmpeg 参数' },
  { value: 'quicktime', label: '透明视频 QuickTime 动画', supported: false, hint: '需要 qtrle 编码，尚未接入 ffmpeg 参数' },
]
const resolutionPreset = ref<ResolutionPreset>('1080p')
const fpsCustom = ref<number | null>(null)
const useCustomFps = ref(false)
const OUTPUT_NAME_KEY = 'soundflow:karaoke:outputNameTemplate'
const outputNameTemplate = ref(localStorage.getItem(OUTPUT_NAME_KEY) || DEFAULT_OUTPUT_NAME_TEMPLATE)
const exportLocation = ref<'same' | 'custom'>('same')
const namingOpen = ref(false)
const segmentOpen = ref(false)
const segmentStart = ref<number | null>(null)
const segmentEnd = ref<number | null>(null)
const gpuPreview = ref(true)
let taskHandle: { stop: () => void } | null = null
let gpuAbort: AbortController | null = null
const gpuDetected = computed(() => detectRenderBackend().backend === 'gpu')
const exportUsesNative = computed(() => !legacyExport.value && exportBackend.value === 'native')
const exportUsesGpu = computed(() =>
  !legacyExport.value &&
  !exportUsesNative.value &&
  (exportBackend.value === 'gpu' || (exportBackend.value === 'auto' && gpuDetected.value)),
)
const exportRenderLabel = computed(() =>
  exportUsesNative.value ? '原生 Skia（CPU Raster）' : exportUsesGpu.value ? 'GPU 渲染' : 'libass 渲染')
const sourceAssetName = computed(() =>
  pickedBackground.value?.name || karaokeStore.video?.name || karaokeStore.audio?.name || '')
const outputName = ref('')
const resolvedOutputName = computed(() => outputName.value.trim()
  || buildOutputFileName(outputNameTemplate.value, {
    sourceName: sourceAssetName.value,
    videoName: karaokeStore.video?.name,
    audioName: karaokeStore.audio?.name,
    trackName: projectName.value,
  }))

// 只列出 ffmpeg 侧真正有实现的编码器；骁龙/Termux 等变体由 ffmpeg 在 Android 上自动选择，
// 这里不列出来，避免选了却静默回退到 CPU。
const encoders: Array<{ value: ExportEncoder; label: string }> = [
  { value: 'cpu', label: 'CPU 软编' },
  { value: 'auto', label: '自动硬编' },
  { value: 'videotoolbox', label: 'Apple VideoToolbox' },
  { value: 'nvenc', label: 'NVIDIA NVENC' },
  { value: 'qsv', label: 'Intel QSV' },
  { value: 'amf', label: 'AMD AMF' },
]
const presets = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow']
const workerOptions: Array<{ value: ExportWorkers; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 4, label: '4 进程' },
  { value: 8, label: '8 进程' },
  { value: 12, label: '12 进程' },
  { value: 16, label: '16 进程' },
]
const backendOptions: Array<{ value: 'auto' | ExportBackend; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'gpu', label: 'GPU' },
  { value: 'native', label: '原生 Skia（支持中文）' },
  { value: 'cpu', label: 'CPU' },
  { value: 'ass', label: 'ASS' },
]
// 兼容旧 action 时仍需 ffmpeg 的具体编码器名，映射统一由 engine/project.ts 提供。

const resolvedExportBackend = computed<ExportBackend>(() =>
  exportBackend.value === 'auto'
    ? (activeRenderBackend.value === 'gpu' ? 'gpu' : 'ass')
    : exportBackend.value,
)
const estimatedTotalFrames = computed(() => {
  const lastMs = renderTrack.value.lines.reduce((max, line) => Math.max(max, line.end), 0)
  const startMs = rangeStart.value === null ? 0 : Math.max(0, Number(rangeStart.value)) * 1000
  const rawEnd = rangeEnd.value === null ? lastMs : Math.max(0, Number(rangeEnd.value)) * 1000
  return Math.max(1, Math.ceil(Math.max(0, rawEnd - startMs) / 1000 * fps.value))
})
const displayTotalFrames = computed(() => totalFrames.value || estimatedTotalFrames.value)
const segmentTotal = computed(() => Math.max(1, totalChunks.value))
const progressSummary = computed(() =>
  `第 ${currentChunk.value || 1}/${segmentTotal.value} 段 · ${renderedFrames.value}/${displayTotalFrames.value} 帧 · ` +
  `${renderFps.value ? renderFps.value.toFixed(1) : '--'} fps · 预计剩余 ${formatEta(etaSeconds.value)}`,
)

async function chooseOutDir() {
  try {
    const path = await pickOutputFolder()
    if (path) outDir.value = path
  } catch (error) {
    karaokeStore.log(`选择输出目录失败：${String(error)}`, 'error')
  }
}

function buildRange(): ExportRange | null {
  const start = Number(rangeStart.value)
  const end = Number(rangeEnd.value)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  return { startMs: Math.round(start * 1000), endMs: Math.round(end * 1000) }
}

/* ---------------- 输出格式 / 分辨率 / 命名 / 片段 ---------------- */

/** 原视频尺寸：优先取已加载背景视频，未知时用 1920×1080。 */
const sourceSize = computed(() => {
  const known = (karaokeStore.video as (KAsset & { width?: number; height?: number }) | null)
  if (known?.width && known?.height) return { width: known.width, height: known.height }
  return { width: 1920, height: 1080 }
})

function applyResolutionPreset(preset: ResolutionPreset) {
  resolutionPreset.value = preset
  if (preset === 'custom') return
  const size = resolutionFor(preset, sourceSize.value.width, sourceSize.value.height)
  exportWidth.value = size.width
  exportHeight.value = size.height
}

function syncResolutionPreset() {
  const preset = presetForSize(exportWidth.value, exportHeight.value)
  resolutionPreset.value = preset === 'custom' ? 'custom' : preset
}

function applyFpsChoice(custom: boolean) {
  useCustomFps.value = custom
  if (!custom) return
  const value = Number(fpsCustom.value)
  if (!Number.isFinite(value) || value < 1 || value > 240) {
    karaokeStore.log('自定义帧率需在 1-240 之间', 'error')
    fpsCustom.value = fps.value
    return
  }
  fps.value = Math.round(value) as 30 | 60 | 120
}

function persistNameTemplate() {
  try { localStorage.setItem(OUTPUT_NAME_KEY, outputNameTemplate.value) } catch { /* 忽略配额错误 */ }
}

/** 打开「导出位置与命名」：默认同素材目录，可切到指定目录。 */
function openNaming() {
  namingOpen.value = true
  if (!outDir.value) exportLocation.value = 'same'
}

async function chooseNamingDir() {
  const path = await pickOutputFolder().catch(() => null)
  if (!path) return
  outDir.value = path
  exportLocation.value = 'custom'
}

function applyNaming() {
  if (exportLocation.value === 'custom' && !outDir.value) {
    karaokeStore.log('请先选择指定目录，或改回「保存在字幕视频所在目录」', 'error')
    return
  }
  if (exportLocation.value === 'same') outDir.value = ''
  persistNameTemplate()
  outputName.value = resolvedOutputName.value
  namingOpen.value = false
  karaokeStore.log(`导出位置：${outDir.value || '字幕视频所在目录'}；文件名：${outputName.value}`, 'ok')
}

function openSegment() {
  segmentStart.value = rangeStart.value ?? 0
  segmentEnd.value = rangeEnd.value ?? Math.round(estimatedTotalFrames.value / Math.max(1, fps.value))
  segmentOpen.value = true
}

function exportSegment() {
  const start = Number(segmentStart.value)
  const end = Number(segmentEnd.value)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    karaokeStore.log('片段范围无效：结束秒必须大于起始秒', 'error')
    return
  }
  rangeStart.value = start
  rangeEnd.value = end
  segmentOpen.value = false
  karaokeStore.log(`导出片段 ${start}s - ${end}s`, 'ok')
  void startExport()
}

function buildLegacyPayload(base: ExportPanelOptions): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    background: base.background,
    template: base.template,
    outDir: base.outDir,
    encoder: ffmpegEncoderFor(codec.value, exportEncoder.value),
    codec: codec.value,
    crf: base.crf,
    fps: base.fps,
    processes: typeof workers.value === 'number' ? workers.value : 8,
  }
  if (karaokeStore.track) payload.trackJson = JSON.stringify(karaokeStore.track)
  payload.styleJson = JSON.stringify(renderStyle.value)
  if (base.lyricsJson) payload.lyricsJson = base.lyricsJson
  else payload.lrcText = base.lrcText
  return payload
}

function numberOr(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function resetProgress(): void {
  percent.value = 0
  renderedFrames.value = 0
  totalFrames.value = 0
  renderFps.value = 0
  etaSeconds.value = null
  currentChunk.value = 0
  totalChunks.value = Math.max(1, typeof workers.value === 'number' ? workers.value : 1)
  stage.value = 'prepare'
  message.value = '准备导出…'
}

function handleEvent(ev: KaraokeEvent) {
  const text = eventMessage(ev)
  if (ev.type === 'task_stage') {
    stage.value = String(ev.payload?.stage || 'render')
    message.value = text || '正在处理…'
    if (text) karaokeStore.log(text)
  } else if (ev.type === 'task_progress') {
    const data = ev.payload ?? {}
    if (data.stage) stage.value = String(data.stage)
    if (text) message.value = text
    percent.value = Math.max(0, Math.min(100, numberOr(data.percent, percent.value)))
    renderedFrames.value = Math.max(0, Math.round(numberOr(data.frame)))
    renderFps.value = Math.max(0, numberOr(data.fps))
    etaSeconds.value = data.etaSeconds === null || data.etaSeconds === undefined
      ? null
      : numberOr(data.etaSeconds, NaN)
    currentChunk.value = Math.max(0, Math.round(numberOr(data.chunk)))
    const chunks = Math.round(numberOr(data.chunks))
    if (chunks > 0) totalChunks.value = chunks
  } else if (ev.type === 'task_done') {
    const path = String(ev.payload?.path ?? eventResults<{ path: string }>(ev)[0]?.path ?? '')
    totalFrames.value = Math.max(0, Math.round(numberOr(ev.payload?.frames, renderedFrames.value)))
    const doneChunks = Math.round(numberOr(ev.payload?.chunks))
    if (doneChunks > 0) totalChunks.value = doneChunks
    currentChunk.value = totalChunks.value
    if (path) {
      const asset = assetFromPath(path)
      karaokeStore.handoff('subtitleVideo', asset)
      const detail = [
        `编码器 ${String(ev.payload?.encoder || exportEncoder.value)}`,
        `编码 ${String(ev.payload?.codec || normalizeCodec(codec.value))}`,
        `后端 ${String(ev.payload?.backend || resolvedExportBackend.value)}`,
        `${totalFrames.value} 帧`,
        `${Math.round(numberOr(ev.payload?.durationMs))} ms`,
        `${totalChunks.value} 段`,
      ].join(' / ')
      karaokeStore.log(`字幕视频生成完成：${asset.name}（${detail}）`, 'ok')
      karaokeStore.setStep(5)
    } else {
      karaokeStore.log('字幕视频生成完成，但未返回文件路径', 'ok')
    }
    percent.value = 100
    etaSeconds.value = 0
    stage.value = 'done'
    message.value = '导出完成'
    running.value = false
    taskHandle?.stop()
    taskHandle = null
  } else if (ev.type === 'error') {
    karaokeStore.log(text || '字幕视频导出失败', 'error')
    message.value = text || '导出失败'
    running.value = false
  }
}

function applyGpuProgress(progress: GpuExportProgress): void {
  if (progress.message) message.value = progress.message
  stage.value = progress.stage === 'save' ? 'render' : progress.stage
  percent.value = Math.max(0, Math.min(100, progress.percent))
  if (typeof progress.frame === 'number') renderedFrames.value = progress.frame
  if (typeof progress.frames === 'number' && progress.frames > 0) totalFrames.value = progress.frames
  if (typeof progress.fps === 'number') renderFps.value = progress.fps
  if ('etaSeconds' in progress) etaSeconds.value = progress.etaSeconds ?? null
  if (typeof progress.chunk === 'number') currentChunk.value = progress.chunk
  if (typeof progress.chunks === 'number' && progress.chunks > 0) totalChunks.value = progress.chunks
}

async function startExport() {
  if (running.value) return
  const raw = karaokeStore.lyrics?.text || ''
  let lyricsJson = ''
  try {
    if (raw.trim()) lyricsJson = JSON.stringify(JSON.parse(raw))
  } catch {
    lyricsJson = ''
  }
  const base: ExportPanelOptions = {
    lrcText: raw,
    lyricsJson,
    background: background.value?.path || '',
    template: globalPreset.value,
    outDir: outDir.value,
    encoder: exportEncoder.value,
    codec: codec.value,
    crf: crf.value,
    preset: preset.value,
    fps: fps.value,
    workers: workers.value,
    backend: resolvedExportBackend.value,
    range: buildRange(),
    keepIntermediates: keepIntermediates.value,
  }
  const action = legacyExport.value ? 'subtitle_export' : 'subtitle_export_v2'
  const payload = legacyExport.value ? buildLegacyPayload(base) : buildExportPayload(base)
  payload.fileName = resolvedOutputName.value
  running.value = true
  resetProgress()
  const processText = typeof workers.value === 'number' ? `${workers.value} 进程` : '自动进程'
  karaokeStore.log(
    `开始导出字幕视频（${legacyExport.value ? '兼容旧版' : exportUsesNative.value ? '原生 Skia' : exportUsesGpu.value ? 'GPU 渲染' : 'v2'} · ` +
    `${exportEncoder.value} / ${codec.value} / ${fps.value} fps / ${processText} / ${exportRenderLabel.value}）`,
  )

  if (exportUsesNative.value) {
    try {
      const range = buildRange()
      const allTimes = collectFrameTimes(renderTrack.value, fps.value)
      const times = range
        ? allTimes.filter(time => time >= range.startMs && time <= range.endMs)
        : allTimes
      if (!times.length) throw new Error('当前范围内没有可导出的帧，请检查时间轴或导出范围')
      const nativePayload = buildNativeExportPayload({
        track: renderTrack.value,
        style: renderStyle.value,
        times,
        width: exportWidth.value,
        height: exportHeight.value,
        fps: fps.value,
        outDir: outDir.value,
        fileName: resolvedOutputName.value,
        encoder: exportEncoder.value,
        codec: codec.value,
        crf: crf.value,
        preset: preset.value,
        audioPath: karaokeStore.audio?.path || karaokeStore.instrumental[0]?.path,
        keepFrames: keepIntermediates.value,
        framesTaskId: `native_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      })
      taskHandle = await startKaraokeTask(NATIVE_EXPORT_ACTION, nativePayload, handleEvent)
    } catch (error) {
      running.value = false
      const text = String(error)
      message.value = '原生 Skia 导出失败，可重试'
      karaokeStore.log(`原生 Skia 导出失败：${text}`, 'error')
    }
    return
  }

  if (exportUsesGpu.value) {
    gpuAbort = new AbortController()
    try {
      const range = buildRange()
      const allTimes = collectFrameTimes(renderTrack.value, fps.value)
      const times = range
        ? allTimes.filter(time => time >= range.startMs && time <= range.endMs)
        : allTimes
      if (!times.length) throw new Error('当前范围内没有可导出的帧，请检查时间轴或导出范围')
      const exportBackground: KBackground = karaokeStore.background.type !== 'none'
        ? karaokeStore.background
        : background.value?.path
          ? { type: 'video', value: background.value.path }
          : { type: 'none', value: '' }
      const frameTaskId = `gpu_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      const result: GpuExportDone = await exportWithGpu({
        track: renderTrack.value,
        style: renderStyle.value,
        background: exportBackground,
        times,
        width: exportWidth.value,
        height: exportHeight.value,
        fps: fps.value,
        taskId: frameTaskId,
        outDir: outDir.value,
        fileName: resolvedOutputName.value,
        encoder: exportEncoder.value,
        codec: codec.value,
        crf: crf.value,
        preset: preset.value,
        audioPath: karaokeStore.audio?.path || karaokeStore.instrumental[0]?.path,
        keepFrames: keepIntermediates.value,
        signal: gpuAbort.signal,
        onTask: task => { taskHandle = task },
      }, applyGpuProgress)
      handleEvent({ type: 'task_done', payload: result })
    } catch (error) {
      running.value = false
      const text = String(error)
      if (text.includes('已停止')) {
        message.value = '已停止导出'
      } else {
        message.value = 'GPU 导出失败，可重试'
        karaokeStore.log(`GPU 导出失败：${text}`, 'error')
      }
    } finally {
      gpuAbort = null
      taskHandle?.stop()
      taskHandle = null
    }
    return
  }

  try {
    taskHandle = await startKaraokeTask(action, payload, handleEvent)
  } catch (error) {
    running.value = false
    message.value = '导出启动失败'
    karaokeStore.log(`导出启动失败：${String(error)}`, 'error')
  }
}
function stopExport() {
  gpuAbort?.abort()
  taskHandle?.stop()
  taskHandle = null
  running.value = false
  message.value = '已停止导出'
  karaokeStore.log('已停止字幕视频导出')
}
onBeforeUnmount(() => {
  gpuAbort?.abort()
  taskHandle?.stop()
  taskHandle = null
})
</script>

<template>
  <div class="sub-step">
    <section class="k-card sub-toolbar">
      <div class="sub-toolbar__left">
        <div class="sub-menu-wrap">
          <button class="k-btn" @click="toggleFileMenu">▤ 文件管理 ▾</button>
          <div v-if="fileMenu" class="sub-menu">
            <button @click="newProject">新建</button>
            <button @click="openProject">打开…（.yurika/.sug/.lrc/.n3proj）</button>
            <button @click="openSavedProject">打开（同名工程）</button>
            <div v-if="recentProjects.length" class="sub-menu__group">
              <span class="sub-menu__label">最近打开的项目</span>
              <button v-for="name in recentProjects" :key="name" @click="loadRecentProject(name)">　{{ name }}</button>
            </div>
            <button @click="saveProject">保存</button>
            <button @click="saveProjectAs">另存为…</button>
            <button @click="openSettingsDialog">保存与备份设置…</button>
            <button @click="openSettingsDialog">前黑 / 后黑默认值…</button>
            <button @click="openBackupDir">打开备份目录</button>
            <button @click="refreshAssets">刷新素材状态</button>
            <button @click="openProject">导入 N3 项目…</button>
            <button @click="resetPreferences">恢复默认偏好…</button>
            <button @click="fileMenu = false; mode = 'export'">切换到导出</button>
          </div>
        </div>
        <div class="sub-menu-wrap">
          <button class="k-btn" @click="toggleAssetMenu">＋ 添加背景素材 ▾</button>
          <div v-if="assetMenu" class="sub-menu">
            <button @click="chooseBackground">背景视频…</button>
            <button @click="chooseImageBackground('image')">静态图片…</button>
            <button @click="chooseImageBackground('sequence')">图片序列首帧…</button>
            <button @click="chooseColorBackground">纯色背景…</button>
            <button @click="chooseBackgroundAudio">独立音频…</button>
            <button @click="useCurrentVideo">使用当前视频</button>
            <button @click="pickedBackground = null; karaokeStore.background = { type: 'none', value: '' }; assetMenu = false">清除背景素材</button>
          </div>
        </div>
        <span class="sub-project">{{ projectName }}</span>
      </div>
      <div class="k-tabs sub-mode">
        <button class="k-tab" :class="{ 'k-tab--active': mode === 'edit' }" @click="mode = 'edit'">✎ 编辑</button>
        <button class="k-tab" :class="{ 'k-tab--active': mode === 'export' }" @click="mode = 'export'">⇧ 导出</button>
      </div>
      <div class="sub-toolbar__right">
        <span class="k-tag k-tag--run">字幕视频生成</span>
      </div>
    </section>

    <template v-if="mode === 'edit'">
      <section class="k-card sub-assets" :class="{ 'sub-assets--drop': dropActive }">
        <div class="sub-panel-title">
          <span class="k-card__title">素材导入</span>
          <span class="k-card__sub">拖拽文件到窗口任意位置即可导入；也可以点击下面的区域选择文件。</span>
        </div>
        <div class="sub-assets__grid">
          <button class="sub-drop" type="button" @click="openProject">
            <span class="sub-drop__icon">✎</span>
            <b>拖入字幕文件</b>
            <span class="k-hint">拖入 SUG、LRC 等字幕文件，或 Yurika 工程（.yurika）与 N3 项目（.n3proj）</span>
            <span v-if="rows.length" class="sub-drop__meta">{{ rows.length }} 行 · {{ projectName }}</span>
          </button>
          <button class="sub-drop" type="button" @click="toggleAssetMenu">
            <span class="sub-drop__icon">🎬</span>
            <b>拖入背景素材</b>
            <span class="k-hint">拖入视频、静态图片、Yurika 工程或 N3 项目；图片序列与纯色请用下方按钮，也可在「背景/音频」卡片中选择</span>
            <span class="sub-drop__meta">{{ background?.name || '未设置背景' }}</span>
          </button>
        </div>
        <div class="sub-assets__actions">
          <button class="k-btn" @click="chooseBackground">视频</button>
          <button class="k-btn" @click="chooseImageBackground('image')">静态图</button>
          <button class="k-btn" @click="chooseImageBackground('sequence')">图片序列</button>
          <button class="k-btn" @click="chooseColorBackground">纯色</button>
          <button class="k-btn" @click="chooseBackgroundAudio">独立音频</button>
        </div>
      </section>

      <section class="k-card sub-tabs-card">
        <div class="k-tabs">
          <button
            v-for="tab in panelTabs"
            :key="tab.key"
            class="k-tab"
            :class="{ 'k-tab--active': panelTab === tab.key }"
            @click="panelTab = tab.key"
          >{{ tab.label }}</button>
        </div>
        <button class="k-btn k-btn--ghost" @click="previewVisible = !previewVisible">
          {{ previewVisible ? '隐藏预览窗口' : '预览窗口' }}
        </button>
      </section>

      <div class="sub-main">
        <section class="k-card lyric-panel">
          <div class="sub-panel-title">
            <span class="k-card__title">字幕文本</span>
            <span class="k-card__sub">共 {{ rows.length }} 行 · 点击行预览</span>
          </div>
          <div v-if="!rows.length" class="k-empty lyric-empty">
            <div class="k-empty__title">尚未加载歌词</div>
            <div class="k-empty__hint">请先到「歌词检索」拉取歌词，或在「歌词打轴」导入逐字时间轴；这里会显示真实数据，不会用示例内容占位。</div>
          </div>
          <div v-else class="lyric-scroll">
            <table class="k-table lyric-table">
              <thead>
                <tr><th>轨</th><th>角色</th><th>特效</th><th>内容</th><th>布局</th></tr>
              </thead>
              <tbody v-for="group in groups" :key="group.name">
                <tr class="lyric-group"><td colspan="5">{{ group.name }}</td></tr>
                <tr
                  v-for="row in group.items"
                  :key="row.id"
                  :class="{ 'lyric-row--active': selectedIndex === row.id }"
                  @click="selectedIndex = row.id"
                >
                  <td class="k-mono">{{ row.track }}</td>
                  <td>● {{ row.role }}</td>
                  <td class="k-hint">{{ row.effect }}</td>
                  <td class="lyric-content">{{ row.text }}</td>
                  <td class="k-hint">{{ row.layout }}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <div v-if="rows.length" class="timeline">
            <div class="timeline-label k-mono">T1 字幕</div>
            <div class="timeline-body">
              <div class="timeline-ruler">
                <span v-for="mark in rulerMarks" :key="mark" class="k-mono" :style="{ left: `${mark / totalSeconds * 100}%` }">
                  {{ formatTime(mark) }}
                </span>
              </div>
              <div class="timeline-track">
                <i
                  v-for="(char, index) in previewChars"
                  :key="index"
                  class="timeline-block"
                  :style="{ animationDelay: `${index * 0.18}s` }"
                >{{ char === ' ' ? '·' : char }}</i>
                <div class="timeline-playhead" :style="{ animationDuration: `${totalSeconds}s` }" />
              </div>
              <div class="timeline-zoom">
                <span class="k-mono">00:00</span>
                <input type="range" min="20" max="100" value="42" />
                <span class="k-mono">{{ formatTime(totalSeconds) }}</span>
              </div>
            </div>
          </div>
        </section>

        <section class="k-card props-panel">
          <div class="props-head">
            <select v-model="globalPreset" class="k-select props-preset" title="样式预设" @change="onPresetChange">
              <option v-for="preset in stylePresets" :key="preset.id" :value="preset.name">{{ preset.name }}</option>
            </select>
            <div class="props-tools">
              <button class="k-btn k-btn--ghost" title="保存当前样式为新预设" @click="createPreset">＋</button>
              <button class="k-btn k-btn--ghost" title="重命名当前预设" @click="renamePreset">✎</button>
              <button class="k-btn k-btn--ghost" title="复制当前预设" @click="copyPreset">⧉</button>
              <button class="k-btn k-btn--ghost" title="删除当前预设（内置不可删）" @click="removePreset">⌫</button>
              <button class="k-btn k-btn--ghost" title="恢复默认样式" @click="restoreDefaultPreset">↺</button>
              <button class="k-btn k-btn--ghost" title="显示/隐藏预览" @click="previewVisible = !previewVisible">◉</button>
            </div>
          </div>

          <div class="props-section-title">字体</div>
          <div v-if="panelTab === 'role'" class="props-role">
            <div class="color-list">
              <div v-for="item in colorLabels" :key="item.key" class="color-row">
                <span class="color-label">{{ item.label }}</span>
                <input v-model="colors[item.key]" type="color" class="color-swatch" />
                <input v-model="colors[item.key]" class="k-input k-mono color-hex" />
              </div>
            </div>
            <div class="props-fields">
              <label class="field">
                <span class="k-label">字体</span>
                <select v-model="fontFamily" class="k-select">
                  <option>UD デジタル 教育字体 N-B</option>
                  <option>微软雅黑</option>
                  <option>思源黑体</option>
                </select>
              </label>
              <label class="field field--half">
                <span class="k-label">字号</span>
                <input v-model.number="fontSize" type="number" class="k-input" />
              </label>
              <label class="field field--half">
                <span class="k-label">字重</span>
                <select v-model="fontWeight" class="k-select">
                  <option value="400">常规 400</option>
                  <option value="700">粗体 700</option>
                  <option value="900">特粗 900</option>
                </select>
              </label>
              <label class="field field--half">
                <span class="k-label">描边浓度</span>
                <input v-model.number="strokeDensity" type="number" class="k-input" />
              </label>
              <label class="field field--half">
                <span class="k-label">注音字号</span>
                <input v-model.number="rubySize" type="number" class="k-input" />
              </label>
              <label class="field">
                <span class="k-label">行距（px）</span>
                <input v-model.number="lineGap" type="number" class="k-input" />
              </label>
              <label class="field field--half">
                <span class="k-label">二重描边</span>
                <select v-model="advanced.doubleOutline" class="k-select">
                  <option :value="true">开启（外粗内细）</option>
                  <option :value="false">关闭（仅外描边）</option>
                </select>
              </label>
              <label class="field field--half">
                <span class="k-label">内描边色</span>
                <input v-model="advanced.outlineInner" type="color" class="color-swatch" :disabled="!advanced.doubleOutline" />
              </label>
              <label class="field">
                <span class="k-label">发光档位（0–3）</span>
                <select v-model.number="advanced.glow" class="k-select">
                  <option :value="0">0 · 关闭</option>
                  <option :value="1">1 · 微光</option>
                  <option :value="2">2 · 标准</option>
                  <option :value="3">3 · 强光</option>
                </select>
              </label>
            </div>
          </div>
          <div v-else class="props-other">
            <template v-if="panelTab === 'layout'">
              <label class="field">
                <span class="k-label">竖排布局</span>
                <select v-model="advanced.vertical" class="k-select">
                  <option :value="false">横排</option>
                  <option :value="true">竖排</option>
                </select>
              </label>
              <label class="field">
                <span class="k-label">从右到左（RTL）</span>
                <select v-model="advanced.rtl" class="k-select">
                  <option :value="false">从左到右</option>
                  <option :value="true">从右到左</option>
                </select>
              </label>
              <label class="field">
                <span class="k-label">分页布局（按 line.page 分屏）</span>
                <select v-model="advanced.pagination" class="k-select">
                  <option :value="true">启用分页</option>
                  <option :value="false">全部合并为单页</option>
                </select>
              </label>
              <label class="field">
                <span class="k-label">下句预显</span>
                <select v-model="advanced.nextPreview" class="k-select">
                  <option :value="true">显示下一句</option>
                  <option :value="false">不显示</option>
                </select>
              </label>
              <label class="field">
                <span class="k-label">分页底色</span>
                <span class="props-inline">
                  <input v-model="advanced.pageBackground" type="checkbox" />
                  <input v-model="advanced.pageBackgroundValue" type="color" class="color-swatch" :disabled="!advanced.pageBackground" />
                  <span class="k-hint">透明时不绘制底色</span>
                </span>
              </label>
            </template>

            <template v-else-if="panelTab === 'time'">
              <label class="field">
                <span class="k-label">走字方式</span>
                <select v-model="advanced.wipe" class="k-select">
                  <option value="sweep">逐字扫描（sweep）</option>
                  <option value="instant">到点即亮（instant）</option>
                  <option value="none">行尾整体变亮（none）</option>
                </select>
              </label>
              <p class="k-hint">时间由逐字时间轴决定，请在「打轴」页调整；此处的走字方式直接作用于渲染引擎。</p>
            </template>

            <template v-else-if="panelTab === 'effect'">
              <label class="field">
                <span class="k-label">渐变填充</span>
                <span class="props-inline">
                  <input v-model="advanced.gradientOn" type="checkbox" />
                  <input v-model="advanced.gradientFrom" type="color" class="color-swatch" :disabled="!advanced.gradientOn" />
                  <input v-model="advanced.gradientTo" type="color" class="color-swatch" :disabled="!advanced.gradientOn" />
                  <span class="k-hint">起色 → 止色，优先于主文字色</span>
                </span>
              </label>
              <label class="field">
                <span class="k-label">图片填充</span>
                <input class="k-input" type="file" accept="image/*" @change="onFillImagePick" />
                <span class="props-inline">
                  <span class="k-hint">{{ advanced.fillImage ? '已设置图片填充' : '未设置' }}</span>
                  <button class="k-btn k-btn--ghost" :disabled="!advanced.fillImage" @click="advanced.fillImage = ''">清除</button>
                </span>
              </label>
              <label class="field">
                <span class="k-label">粒子特效</span>
                <select v-model="advanced.particles" class="k-select">
                  <option :value="false">关闭</option>
                  <option :value="true">开启</option>
                </select>
              </label>
            </template>

            <template v-else>
              <label class="field">
                <span class="k-label">标题特效</span>
                <select v-model="advanced.titleEffect" class="k-select">
                  <option value="none">无</option>
                  <option value="rise">上升</option>
                  <option value="fade">淡入</option>
                  <option value="sparkle">闪光</option>
                </select>
              </label>
              <label class="field">
                <span class="k-label">当前行（{{ selected?.text || '无' }}）</span>
                <button class="k-btn k-btn--ghost" @click="toggleCurrentLineTitle">标记/取消标题行</button>
              </label>
              <label class="field">
                <span class="k-label">导唱符 SVG（可上传）</span>
                <input class="k-input" type="file" accept=".svg,image/svg+xml" @change="onGuideSvgPick" />
                <span class="k-hint">{{ advanced.guideSvg ? '已设置自定义 SVG' : '未设置时使用内置字形（♪ ↗ ↘ ○ ‖）' }}</span>
              </label>
              <label class="field">
                <span class="k-label">当前行导唱符</span>
                <span class="props-inline">
                  <select v-model="advanced.guideKey" class="k-select">
                    <option value="note">♪ 音符</option>
                    <option value="rise">↗ 升</option>
                    <option value="fall">↘ 降</option>
                    <option value="breath">○ 换气</option>
                    <option value="pause">‖ 停顿</option>
                    <option value="custom">自定义 SVG</option>
                  </select>
                  <button class="k-btn k-btn--ghost" @click="applyGuideToCurrentLine">应用到当前行</button>
                </span>
              </label>
              <label class="field">
                <span class="k-label">N3 字体模板</span>
                <select class="k-select" disabled>
                  <option>导入时仅保留基础结构</option>
                </select>
                <span class="k-hint">渲染引擎暂未支持 N3 字体模板，导入对话框会逐条提示未覆盖项。</span>
              </label>
            </template>
            <p class="k-hint">高级开关实时作用于预览与导出；切换预设不会覆盖已分配的逐字角色。</p>
          </div>

          <div v-if="previewVisible" class="preview-float" :class="{ 'preview-float--min': previewMin }">
            <div class="preview-title">
              <span class="k-mono">{{ previewName }}</span>
              <span class="preview-title__tools">
                <select
                  v-model="previewBackend"
                  class="k-select preview-backend__select"
                  title="预览渲染后端"
                  @change="onBackendChoiceChange"
                >
                  <option value="auto">自动</option>
                  <option value="gpu">GPU</option>
                  <option value="cpu">CPU</option>
                </select>
                <span class="k-hint" :title="backendProbe.reason">当前：{{ backendLabel }}</span>
                <button class="preview-btn" title="最小化" @click="previewMin = !previewMin">−</button>
                <button class="preview-btn" title="最大化">□</button>
                <button class="preview-btn" title="关闭" @click="previewVisible = false">×</button>
              </span>
            </div>
            <template v-if="!previewMin">
              <div class="preview-stage">
                <video v-if="previewSrc && !previewImage && !previewColor" :src="previewSrc" class="preview-video" muted autoplay loop playsinline />
                <img v-else-if="previewImage" :src="previewImage" class="preview-video" alt="背景图片" />
                <div v-else-if="previewColor" class="preview-video" :style="{ background: previewColor }" />
                <div class="preview-top">
                  <span>{{ projectName }}</span>
                  <span>{{ previewName }}</span>
                </div>
                <div class="preview-lyrics">
                  <canvas ref="backendCanvas" class="preview-backend-canvas" :width="1280" :height="720" />
                  <div v-if="!renderTrack.lines.length" class="preview-empty">尚无歌词可预览</div>
                  <button v-else class="preview-play" @click="playingPreview = !playingPreview">
                    {{ playingPreview ? '暂停' : '播放' }}
                  </button>
                </div>
              </div>
              <div class="preview-foot">
                <span>渲染后端：{{ backendLabel }}</span>
                <span class="k-hint" :title="backendProbe.reason">{{ backendProbe.reason }}</span>
              </div>
            </template>
          </div>
        </section>
      </div>
    </template>

    <template v-else>
      <div class="export-workbench">
        <div class="export-grid">
          <div class="export-left">
            <section class="k-card export-card">
              <div class="k-card__head">
                <span class="k-card__title">输出文件</span>
                <button class="k-btn k-btn--ghost" title="导出位置与命名" @click="openNaming">⚙</button>
              </div>
              <div class="export-folder">
                <input :value="outDir || '与字幕视频同目录'" class="k-input k-mono" placeholder="与字幕视频同目录" readonly />
                <button class="k-btn" @click="chooseNamingDir">浏览</button>
              </div>
              <div class="export-folder">
                <input v-model="outputName" class="k-input" :placeholder="resolvedOutputName" />
                <span class="k-tag">.mp4</span>
              </div>
              <label class="field">
                <span class="k-label">输出格式</span>
                <select v-model="outputFormat" class="k-select">
                  <option v-for="item in OUTPUT_FORMATS" :key="item.value" :value="item.value" :disabled="!item.supported">
                    {{ item.label }}{{ item.supported ? '' : '（未支持）' }}
                  </option>
                </select>
                <span class="k-hint">{{ OUTPUT_FORMATS.find(f => f.value === outputFormat)?.hint || 'MP4 视频：H.264 / H.265，支持硬编与音轨合成。' }}</span>
              </label>
            </section>

            <section class="k-card export-card">
              <div class="k-card__head">
                <span class="k-card__title">画面与编码</span>
                <span class="k-card__sub">MP4 · {{ codec === 'h265' ? 'H.265' : 'H.264' }}</span>
              </div>
              <p class="k-hint">宽度 / 高度 / 帧率与预览页的「画面」设置双向联动。</p>
              <div class="export-fields">
                <label class="field field--third">
                  <span class="k-label">分辨率</span>
                  <select :value="resolutionPreset" class="k-select" @change="applyResolutionPreset(($event.target as HTMLSelectElement).value as ResolutionPreset)">
                    <option v-for="item in RESOLUTION_OPTIONS" :key="item.value" :value="item.value">{{ item.label }}</option>
                  </select>
                </label>
                <label class="field field--third"><span class="k-label">宽度</span><input v-model.number="exportWidth" class="k-input" type="number" @change="syncResolutionPreset" /></label>
                <label class="field field--third"><span class="k-label">高度</span><input v-model.number="exportHeight" class="k-input" type="number" @change="syncResolutionPreset" /></label>
                <label class="field field--half">
                  <span class="k-label">帧率</span>
                  <select :value="useCustomFps ? 'custom' : String(fps)" class="k-select" @change="applyFpsChoice(($event.target as HTMLSelectElement).value === 'custom'); if (($event.target as HTMLSelectElement).value !== 'custom') fps = Number(($event.target as HTMLSelectElement).value) as 30 | 60 | 120">
                    <option value="30">30 fps</option>
                    <option value="60">60 fps</option>
                    <option value="120">120 fps</option>
                    <option value="custom">自定义 / 当前值</option>
                  </select>
                </label>
                <label class="field field--half">
                  <span class="k-label">自定义帧率</span>
                  <input :value="useCustomFps ? fps : ''" class="k-input" type="number" min="1" max="240" :disabled="!useCustomFps" :placeholder="`${fps} fps`" @change="fpsCustom = Number(($event.target as HTMLInputElement).value); applyFpsChoice(true)" />
                </label>
                <label class="field field--half"><span class="k-label">编码器</span><select v-model="exportEncoder" class="k-select"><option v-for="item in encoders" :key="item.value" :value="item.value">{{ item.label }}</option></select></label>
                <label class="field field--half"><span class="k-label">视频编码</span><select v-model="codec" class="k-select"><option value="h264">H.264 (AVC)</option><option value="h265">H.265 (HEVC)</option></select></label>
                <label class="field field--half"><span class="k-label">CPU preset</span><select v-model="preset" class="k-select"><option v-for="item in presets" :key="item" :value="item">{{ item }}</option></select></label>
                <label class="field field--half"><span class="k-label">质量值</span><input v-model.number="crf" class="k-input" type="number" min="0" max="51" /></label>
                <label class="field field--half"><span class="k-label">模板</span><select v-model="globalPreset" class="k-select"><option>全局默认</option><option>主唱样式</option><option>和声样式</option></select></label>
              </div>
              <div class="export-gpu">
                <label class="export-check">
                  <input
                    type="checkbox"
                    :checked="exportBackend === 'gpu' || (exportBackend === 'auto' && gpuDetected)"
                    @change="exportBackend = ($event.target as HTMLInputElement).checked ? 'gpu' : 'ass'"
                  /> 使用 GPU 渲染字幕导出
                </label>
                <label class="export-check">
                  <input
                    type="checkbox"
                    :checked="exportEncoder === 'nvenc' || exportEncoder === 'qsv' || exportEncoder === 'amf' || exportEncoder === 'videotoolbox'"
                    @change="exportEncoder = ($event.target as HTMLInputElement).checked ? 'nvenc' : 'cpu'"
                  /> 使用 GPU 硬件编码
                </label>
                <label class="export-check">
                  <input v-model="gpuPreview" type="checkbox" @change="previewBackend = gpuPreview ? 'auto' : 'cpu'" /> 使用 GPU 渲染字幕预览
                </label>
              </div>
              <details class="export-advanced">
                <summary>高级选项</summary>
                <div class="export-fields">
                  <label class="field field--half"><span class="k-label">渲染后端</span><select v-model="exportBackend" class="k-select"><option v-for="item in backendOptions" :key="item.value" :value="item.value">{{ item.label }}</option></select></label>
                  <label class="field field--half"><span class="k-label">渲染进程数</span><select v-model="workers" class="k-select"><option v-for="item in workerOptions" :key="item.value" :value="item.value">{{ item.label }}</option></select></label>
                  <label class="field field--half"><span class="k-label">起始秒（可选）</span><input v-model.number="rangeStart" class="k-input k-mono" type="number" min="0" placeholder="从头开始" /></label>
                  <label class="field field--half"><span class="k-label">结束秒（可选）</span><input v-model.number="rangeEnd" class="k-input k-mono" type="number" min="0" placeholder="到结尾" /></label>
                </div>
                <div class="export-checks">
                  <label class="export-check"><input v-model="keepIntermediates" type="checkbox" /> 保留中间文件</label>
                  <label class="export-check"><input v-model="legacyExport" type="checkbox" /> 兼容旧版 subtitle_export</label>
                </div>
                <div class="k-hint">当前实际渲染：{{ exportRenderLabel }}</div>
              </details>
            </section>
          </div>

          <section class="k-card export-preview-card">
            <div class="k-card__head">
              <span class="k-card__title">导出预览</span>
              <span class="k-card__sub">MP4 · {{ codec === 'h265' ? 'H.265' : 'H.264' }} · {{ fps }} fps · {{ exportRenderLabel }}</span>
            </div>
            <div class="export-preview">
              <video v-if="previewSrc && !previewImage && !previewColor" :src="previewSrc" class="preview-video" muted autoplay loop playsinline />
                <img v-else-if="previewImage" :src="previewImage" class="preview-video" alt="背景图片" />
                <div v-else-if="previewColor" class="preview-video" :style="{ background: previewColor }" />
              <div class="preview-top">
                <span>{{ projectName }}</span>
                <span>{{ previewName }}</span>
              </div>
              <div class="preview-lyrics">
                <div class="preview-line">
                  <span
                    v-for="(char, index) in previewChars"
                    :key="index"
                    class="preview-char"
                    :style="{ animationDelay: `${index * 0.18}s`, color: colors.main }"
                  >{{ char === ' ' ? '　' : char }}</span>
                </div>
                <div class="preview-line preview-line--second">{{ selected?.text || '' }}</div>
              </div>
              <div class="export-preview__signature">SoundFlow · 卡拉 OK 字幕工程</div>
            </div>
          </section>
        </div>

        <section class="k-card export-run">
          <div class="export-run__head">
            <span class="k-card__title">导出进度</span>
            <span class="k-hint">{{ message || '准备就绪' }} · {{ Math.round(percent) }}%</span>
          </div>
          <div class="k-progress"><i :style="{ width: `${Math.max(0, Math.min(100, percent))}%` }" /></div>
          <div class="export-run__meta">
            <span>{{ stage }}</span>
            <span>{{ renderedFrames }}/{{ displayTotalFrames }} 帧</span>
            <span>{{ renderFps ? renderFps.toFixed(1) : '--' }} fps</span>
            <span>预计剩余 {{ formatEta(etaSeconds) }}</span>
          </div>
          <div class="k-row export-actions">
            <button class="k-btn k-btn--primary" :disabled="running" @click="startExport">▶ 开始导出</button>
            <button class="k-btn" :disabled="running" @click="openSegment">✂ 导出片段…</button>
            <button class="k-btn" :disabled="!running" @click="stopExport">✕ 停止导出</button>
            <button class="k-btn" @click="mode = 'edit'">← 返回编辑</button>
            <button
              v-if="karaokeStore.subtitleVideo"
              class="k-btn"
              @click="revealDirectory(dirOf(karaokeStore.subtitleVideo.path))"
            >打开输出目录</button>
          </div>
        </section>
      </div>
    </template>

    <div v-if="settingsOpen" class="sub-mask" @click.self="settingsOpen = false">
      <div class="sub-dialog sub-dialog--narrow">
        <header class="sub-dialog__head">
          <b>保存与备份设置</b>
          <button class="sub-dialog__x" @click="settingsOpen = false">×</button>
        </header>
        <label class="export-check">
          <input v-model="backupOnSave" type="checkbox" /> 手动保存时保留上一版备份
        </label>
        <div class="export-fields">
          <label class="field field--half"><span class="k-label">前黑（毫秒）</span><input v-model.number="leadInMs" class="k-input" type="number" min="0" step="100" /></label>
          <label class="field field--half"><span class="k-label">后黑（毫秒）</span><input v-model.number="leadOutMs" class="k-input" type="number" min="0" step="100" /></label>
        </div>
        <p class="k-hint">前黑 / 后黑写入工程时间线，导出时作为开头与结尾的留白；自动保存不写备份，避免刷屏。</p>
        <footer class="sub-dialog__foot">
          <span class="k-spacer" />
          <button class="k-btn" @click="settingsOpen = false">取消</button>
          <button class="k-btn k-btn--primary" @click="applySettings">保存设置</button>
        </footer>
      </div>
    </div>

    <div v-if="namingOpen" class="sub-mask" @click.self="namingOpen = false">
      <div class="sub-dialog">
        <header class="sub-dialog__head">
          <b>导出视频位置与命名</b>
          <button class="sub-dialog__x" @click="namingOpen = false">×</button>
        </header>
        <label class="export-check">
          <input type="radio" :checked="exportLocation === 'same'" @change="exportLocation = 'same'; outDir = ''" />
          保存在字幕视频所在目录
        </label>
        <label class="export-check">
          <input type="radio" :checked="exportLocation === 'custom'" @change="exportLocation = 'custom'" />
          保存在指定目录
        </label>
        <div class="export-folder">
          <input :value="outDir" class="k-input k-mono" :disabled="exportLocation !== 'custom'" placeholder="选择指定目录" readonly />
          <button class="k-btn" :disabled="exportLocation !== 'custom'" @click="chooseNamingDir">浏览</button>
        </div>
        <p class="k-hint">没有视频素材时，将使用背景素材或字幕文件所在目录。</p>

        <label class="field">
          <span class="k-label">默认文件名</span>
          <input v-model="outputNameTemplate" class="k-input" :placeholder="DEFAULT_OUTPUT_NAME_TEMPLATE" />
          <span class="k-hint">
            可用占位符：{source_name} 素材名（视频 &gt; 背景素材 &gt; 字幕文件，与导出目录同源）、
            {video_name} 视频名、{audio_name} 音频名、{track_name} 工程名；留空即用默认：
            {{ DEFAULT_OUTPUT_NAME_TEMPLATE }}。改动只影响之后新载入的素材，不会改写已生成的文件。
          </span>
        </label>
        <div class="k-hint k-mono">预览：{{ resolvedOutputName }}</div>

        <footer class="sub-dialog__foot">
          <span class="k-spacer" />
          <button class="k-btn" @click="namingOpen = false">取消</button>
          <button class="k-btn k-btn--primary" @click="applyNaming">确定</button>
        </footer>
      </div>
    </div>

    <div v-if="segmentOpen" class="sub-mask" @click.self="segmentOpen = false">
      <div class="sub-dialog sub-dialog--narrow">
        <header class="sub-dialog__head">
          <b>导出片段</b>
          <button class="sub-dialog__x" @click="segmentOpen = false">×</button>
        </header>
        <div class="export-fields">
          <label class="field field--half"><span class="k-label">起始秒</span><input v-model.number="segmentStart" class="k-input" type="number" min="0" step="0.1" /></label>
          <label class="field field--half"><span class="k-label">结束秒</span><input v-model.number="segmentEnd" class="k-input" type="number" min="0" step="0.1" /></label>
        </div>
        <p class="k-hint">只渲染该区间内的帧，用于快速试看样式。导出后范围会保留在「高级选项」里。</p>
        <footer class="sub-dialog__foot">
          <span class="k-spacer" />
          <button class="k-btn" @click="segmentOpen = false">取消</button>
          <button class="k-btn k-btn--primary" @click="exportSegment">开始导出片段</button>
        </footer>
      </div>
    </div>

    <ProjectImportDialog
      :open="importDialogOpen"
      @close="importDialogOpen = false"
      @imported="handleProjectImport"
    />
  </div>
</template>

<style scoped>
.sub-step { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding-bottom: 4px; }
.sub-toolbar { display: flex; align-items: center; gap: 12px; padding: 8px 10px; }
.sub-toolbar__left, .sub-toolbar__right { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
.sub-toolbar__right { justify-content: flex-end; }
.sub-project { color: var(--k-text); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sub-mode { flex: 0 0 auto; }
.sub-menu-wrap { position: relative; }
.sub-menu { position: absolute; z-index: 30; top: calc(100% + 4px); left: 0; min-width: 150px; padding: 4px; border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card-3); box-shadow: var(--k-shadow-soft); }
.sub-menu button { display: block; width: 100%; text-align: left; padding: 6px 8px; border: 0; border-radius: 4px; background: transparent; color: var(--k-text); font-size: 11px; cursor: pointer; }
.sub-menu button:hover { background: var(--k-accent-soft); color: var(--k-accent); }
.sub-tabs-card { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; }
.sub-main { display: grid; grid-template-columns: minmax(0, 44fr) minmax(0, 56fr); gap: 10px; align-items: start; }
.sub-panel-title { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 8px; }
.lyric-panel { min-width: 0; }
.lyric-scroll { height: 372px; overflow: auto; border: 1px solid var(--k-border); border-radius: 6px; }
.lyric-table thead th { position: sticky; top: 0; z-index: 2; background: var(--k-card); }
.lyric-table td:nth-child(1) { width: 32px; }
.lyric-table td:nth-child(2) { width: 74px; }
.lyric-table td:nth-child(3) { width: 122px; }
.lyric-table td:nth-child(5) { width: 112px; }
.lyric-group td { background: var(--k-card-2); color: var(--k-muted); font-size: 10px; padding: 4px 8px; }
.lyric-content { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 220px; }
.lyric-table tr.lyric-row--active td { background: var(--k-accent-soft); color: var(--k-heading); }
.timeline { display: flex; gap: 8px; margin-top: 10px; padding: 8px; border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card-2); }
.timeline-label { flex: 0 0 52px; font-size: 10px; color: var(--k-muted); padding-top: 16px; }
.timeline-body { position: relative; flex: 1; min-width: 0; }
.timeline-ruler { position: relative; height: 18px; border-bottom: 1px solid var(--k-border); }
.timeline-ruler span { position: absolute; top: 0; font-size: 9px; color: var(--k-muted); transform: translateX(-50%); }
.timeline-track { position: relative; display: flex; height: 38px; margin-top: 6px; overflow: hidden; }
.timeline-block { display: grid; place-items: center; min-width: 22px; height: 30px; margin-right: 1px; padding: 0 4px; border-radius: 2px; background: var(--k-accent); color: var(--surface-1); font-size: 11px; font-style: normal; }
.timeline-playhead { position: absolute; top: -6px; bottom: -6px; width: 2px; background: var(--k-accent); box-shadow: 0 0 6px var(--k-accent); animation: timeline-move linear infinite; }
.timeline-zoom { display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: 9px; color: var(--k-muted); }
.timeline-zoom input { flex: 1; accent-color: var(--k-accent); }
@keyframes timeline-move { from { left: 0; } to { left: 100%; } }
.props-panel { position: relative; min-width: 0; padding-bottom: 14px; }
.props-head { display: flex; align-items: center; gap: 6px; }
.props-preset { width: 128px; }
.props-tools { display: flex; gap: 2px; }
.props-tools .k-btn { padding: 4px 7px; }
.props-section-title { margin: 12px 0 8px; padding-left: 6px; border-left: 2px solid var(--k-accent); font-size: 11px; font-weight: 600; }
.props-role { display: grid; grid-template-columns: minmax(0, 210px) minmax(0, 1fr); gap: 14px; }
.color-list { display: flex; flex-direction: column; gap: 4px; }
.color-row { display: grid; grid-template-columns: 46px 26px 1fr; align-items: center; gap: 5px; }
.color-label { font-size: 10px; color: var(--k-muted); }
.color-swatch { width: 24px; height: 22px; padding: 0; border: 1px solid var(--k-border); border-radius: 4px; background: transparent; cursor: pointer; }
.color-hex { padding: 4px 6px; }
.props-fields, .props-other { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; align-content: start; }
.field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.field--half { grid-column: span 1; }
.field--third { grid-column: span 1; }
.props-fields .field:first-child, .props-fields .field:last-child, .props-other .field { grid-column: 1 / -1; }
.props-other .k-hint { grid-column: 1 / -1; margin: 0; }
.props-inline { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.props-inline input[type="checkbox"] { accent-color: var(--k-accent); }
.props-inline input[type="file"] { min-width: 0; flex: 1; color: var(--k-muted); font-size: 10px; }
.color-swatch:disabled { opacity: .45; cursor: not-allowed; }
.preview-float { position: absolute; z-index: 10; right: 14px; bottom: 14px; width: min(510px, calc(100% - 28px)); border: 1px solid var(--k-border-strong); border-radius: 6px; background: var(--k-card); box-shadow: var(--k-shadow-soft); overflow: hidden; }
.preview-float--min { width: 300px; }
.preview-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 7px; background: var(--k-card-2); font-size: 10px; }
.preview-title__tools { display: flex; align-items: center; gap: 7px; }
.preview-btn { width: 17px; height: 17px; line-height: 1; padding: 0; border: 0; background: transparent; color: var(--k-muted); cursor: pointer; }
.preview-btn:hover { color: var(--k-accent); }
.preview-stage { position: relative; height: 300px; overflow: hidden; background: radial-gradient(circle at 60% 40%, #4a2b40, #15131c 72%); }
.preview-video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.preview-top { position: absolute; left: 10px; top: 8px; display: flex; flex-direction: column; gap: 2px; color: #fff; font-size: 9px; text-shadow: 0 1px 3px #000; }
.preview-lyrics { position: absolute; left: 0; right: 0; bottom: 14px; display: flex; flex-direction: column; align-items: center; gap: 2px; text-align: center; }
.preview-line { font-size: 25px; font-weight: 900; letter-spacing: 1px; -webkit-text-stroke: 2px #fff; text-shadow: 0 0 8px #ff5c8a, 2px 3px 0 #8b1746; }
.preview-line--second { font-size: 21px; -webkit-text-stroke: 1.5px #fff; }
.preview-lyrics { top: 0; bottom: 0; align-items: stretch; pointer-events: none; }
.preview-backend-canvas { display: block; width: 100%; height: 100%; object-fit: contain; }
.preview-backend__select { width: 74px; padding: 2px 4px; font-size: 10px; }
.preview-play { position: absolute; right: 8px; bottom: 8px; pointer-events: auto; border: 1px solid var(--k-border); border-radius: 4px; background: color-mix(in srgb, var(--k-card) 80%, transparent); color: var(--k-text); font-size: 10px; padding: 3px 8px; cursor: pointer; }
.preview-empty { position: absolute; inset: 0; display: grid; place-content: center; color: rgba(255,255,255,.78); font-size: 12px; pointer-events: none; }
.preview-char { display: inline-block; animation: karaoke-glow 4.5s linear infinite; }
@keyframes karaoke-glow { 0%, 65%, 100% { filter: drop-shadow(0 0 4px #ff5c8a); opacity: .95; } 70%, 95% { filter: drop-shadow(0 0 10px #fff); opacity: 1; } }
.preview-foot { display: flex; align-items: center; justify-content: space-between; padding: 4px 8px; background: var(--k-card-2); font-size: 9px; color: var(--k-muted); }
.export-workbench { display: flex; flex-direction: column; align-items: stretch; gap: 10px; min-width: 0; width: 100%; }
.export-grid { display: grid; grid-template-columns: minmax(340px, 440px) minmax(0, 560px); gap: 14px; align-items: start; justify-content: center; max-width: 100%; }
.export-left { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.export-card, .export-preview-card, .export-run { width: 100%; min-width: 0; }
.export-folder { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
.export-gpu { display: flex; gap: 16px; flex-wrap: wrap; margin-top: 10px; padding-top: 9px; border-top: 1px solid var(--k-border); }
.export-advanced { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--k-border); }
.export-advanced summary { cursor: pointer; color: var(--k-muted); font-size: 11px; }
.export-advanced > div { margin-top: 8px; }
.export-checks { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px; }
.export-check { display: inline-flex; align-items: center; gap: 5px; color: var(--k-muted); font-size: 11px; cursor: pointer; }
.export-check input { accent-color: var(--k-accent); }
.export-run { display: grid; gap: 8px; }
.export-run__head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.export-run__meta { display: flex; flex-wrap: wrap; gap: 14px; color: var(--k-muted); font-size: 11px; }
.export-fields { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 8px; }
.export-fields .field--third { grid-column: span 2; }
.export-fields .field--half { grid-column: span 3; }
.export-fields .field:last-child { grid-column: 1 / -1; }
.export-preview { position: relative; aspect-ratio: 520 / 300; min-height: 300px; overflow: hidden; border-radius: 6px; background: radial-gradient(circle at 60% 35%, #4a2b40, #15131c 72%); }
.export-preview .preview-line { font-size: 30px; }
.export-preview .preview-line--second { font-size: 24px; }
.export-preview__signature { position: absolute; right: 10px; bottom: 6px; color: rgba(255,255,255,.72); font-size: 10px; letter-spacing: .06em; text-shadow: 0 1px 3px #000; }
.export-actions { justify-content: flex-start; }
.lyric-empty { display: grid; place-content: center; gap: 8px; min-height: 220px; padding: 24px; text-align: center; }
.k-empty__title { font-size: 13px; font-weight: 600; color: var(--k-text); }
.k-empty__hint { max-width: 420px; font-size: 11px; line-height: 1.7; color: var(--k-muted); }
@media (max-width: 920px) {
  .export-grid { grid-template-columns: minmax(0, 1fr); }
}
.sub-mask { position: fixed; inset: 0; z-index: 95; display: grid; place-items: center; background: rgba(0, 0, 0, 0.42); }
.sub-dialog { width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 64px); overflow: auto; display: flex; flex-direction: column; gap: 10px; padding: 16px; border: 1px solid var(--k-border); border-radius: 12px; background: var(--k-card); color: var(--k-text); box-shadow: 0 18px 48px rgba(0, 0, 0, 0.3); }
.sub-dialog--narrow { width: min(400px, calc(100vw - 32px)); }
.sub-dialog__head { display: flex; align-items: center; justify-content: space-between; }
.sub-dialog__head b { font-size: 14px; }
.sub-dialog__x { border: 0; background: transparent; color: var(--k-muted); font-size: 18px; cursor: pointer; }
.sub-dialog__foot { display: flex; align-items: center; gap: 8px; }
.sub-assets { display: flex; flex-direction: column; gap: 8px; }
.sub-assets--drop { border-color: var(--k-accent); background: var(--k-accent-soft); }
.sub-assets__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; }
.sub-drop { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 18px 14px; border: 1px dashed var(--k-border); border-radius: 10px; background: var(--k-card-2); color: var(--k-text); cursor: pointer; text-align: center; }
.sub-drop:hover { border-color: var(--k-accent); }
.sub-drop__icon { font-size: 22px; color: var(--k-accent); line-height: 1; }
.sub-drop b { font-size: 13px; }
.sub-drop__meta { font-size: 10px; color: var(--k-accent); margin-top: 4px; }
.sub-assets__actions { display: flex; gap: 6px; flex-wrap: wrap; }
.sub-menu__group { display: flex; flex-direction: column; }
.sub-menu__label { padding: 4px 8px; font-size: 10px; color: var(--k-muted); }
</style>
