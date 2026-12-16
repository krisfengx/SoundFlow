<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { open as openFileDialog } from '@tauri-apps/plugin-dialog'
import KaraokeCard from '../components/KaraokeCard.vue'
import {
  INITIAL_QR_STATE,
  QR_CODES,
  QR_LOGIN_TIMEOUT_MS,
  QR_POLL_INTERVAL_MS,
  accountLabel,
  accountMessage,
  accountNickname,
  createWorkerAccountBridge,
  profileAvatar,
  qrCountdown,
  qrPollFromCode,
  reduceQrPoll,
  shouldStopPolling,
  statusFromPayload,
  youtubeLabel,
  youtubeMessage,
  youtubePresence,
  type AccountPresence,
  type AccountStatusPayload,
  type QrPollState,
  type QrTicketPayload,
  type YouTubeImportPayload,
} from '../engine/account'
import {
  eventMessage,
  eventResults,
  pickOutputFolder,
  revealDirectoryCreating,
  startKaraokeTask,
  type KaraokeTask,
} from '../api'
import { assetFromPath, karaokeStore } from '../store'
import {
  CONCURRENCY_OPTIONS,
  RETRY_OPTIONS,
  TIMEOUT_OPTIONS,
  downloadPayload,
  readDownloadSettings,
  writeDownloadSettings,
  type DownloadSettings,
} from '../engine/downloadSettings'

interface FormatOption {
  key: string
  label: string
  ext?: string
  height?: number
  fps?: number
  vcodec?: string
  acodec?: string
  size?: number
}

type FormatValue = string | FormatOption

interface ParsedInfo {
  title?: string
  source?: string
  duration?: number | string
  resolution?: string
  size?: number | string
  url?: string
  formats?: FormatValue[]
  formatKeys?: string[]
  path?: string
}

type RowStatus = 'pending' | 'downloading' | 'done' | 'failed' | 'paused' | 'cancelled'

interface DownloadRow extends ParsedInfo {
  id: string
  status: RowStatus
  percent: number
  message: string
  taskId?: string
  task?: KaraokeTask
  outPath?: string
  fileName?: string
  thumbnail?: string
}

const platforms = ['Bilibili', 'YouTube'] as const
type Platform = (typeof platforms)[number]

const platform = ref<Platform>('Bilibili')
const accountBridge = createWorkerAccountBridge(startKaraokeTask)
const accountPayload = ref<AccountStatusPayload | null>(null)
const biliPresence = ref<AccountPresence>('unknown')
const ytPresence = ref<AccountPresence>('unknown')
const accountPresence = computed(() => biliPresence.value)
const accountInfo = ref({ label: '检测中', message: '正在检测本地登录状态…' })
const youtubeInfo = ref({ label: '检测中', message: '正在检测 YouTube 登录状态…' })
const checkingAccount = ref(false)
const youtubeBusy = ref(false)
/** default = 依次尝试本机 Chromium 系浏览器；firefox = 兼容模式，直接读 Firefox 配置。 */
const youtubeLoginMode = ref<'default' | 'firefox'>('default')
const YOUTUBE_DEFAULT_BROWSERS = ['edge', 'chrome', 'chromium', 'brave'] as const
const YOUTUBE_COMPAT_BROWSER = 'firefox'
const YOUTUBE_LOGIN_MODES = [
  { value: 'default' as const, label: '默认登录模式' },
  { value: 'firefox' as const, label: 'Firefox 兼容模式' },
]
const loggedIn = computed<Record<Platform, boolean>>(() => ({
  Bilibili: biliPresence.value === 'logged-in',
  YouTube: ytPresence.value === 'logged-in' || ytPresence.value === 'imported',
}))
const avatarSrc = computed(() => platform.value === 'Bilibili' ? profileAvatar(accountPayload.value) : '')
const nickname = computed(() => platform.value === 'Bilibili' ? accountNickname(accountPayload.value) : '')

const qrLoading = ref(false)
const qrTicket = ref<QrTicketPayload | null>(null)
const qrState = ref<QrPollState>({ ...INITIAL_QR_STATE })
const qrDeadline = ref(0)
const nowTick = ref(Date.now())
const secondsLeft = computed(() => qrCountdown(qrDeadline.value, nowTick.value))
const qrImage = computed(() => qrTicket.value?.imageDataUrl || '')
const qrLabel = computed(() => {
  const phase = qrState.value.phase
  if (phase === 'success') return '登录成功'
  if (phase === 'scanned') return '已扫码，请在手机确认'
  if (phase === 'expired') return '二维码已过期'
  if (phase === 'error') return '二维码获取失败'
  if (phase === 'waiting') return '待扫码'
  if (phase === 'idle') return '尚未获取二维码'
  return '准备二维码'
})
const qrLabelClass = computed(() => {
  const phase = qrState.value.phase
  if (phase === 'success') return 'k-qr__state--ok'
  if (phase === 'scanned') return 'k-qr__state--run'
  if (phase === 'expired' || phase === 'error') return 'k-qr__state--bad'
  return ''
})
let pollTimer: ReturnType<typeof setInterval> | null = null
let tickTimer: ReturnType<typeof setInterval> | null = null
let polling = false
/** 每次重置二维码会话递增；迟到的轮询结果不得把已退出的账号重新标记成登录成功。 */
let qrSessionGeneration = 0

const urlText = ref('')
const parseHint = ref('准备解析视频链接。')
const parsing = ref(false)
let parseTask: KaraokeTask | null = null

const rows = ref<DownloadRow[]>([])
const currentIndex = ref(0)
const current = computed<DownloadRow | null>(() => rows.value[currentIndex.value] ?? null)
const coverSrc = computed(() => (current.value?.thumbnail ? convertFileSrc(current.value.thumbnail) : ''))

const outDir = ref('')
const formatChoice = ref<FormatValue>('best')
const fileNameMode = ref<'title' | 'index' | 'custom'>('title')
const customName = ref('')
const autoMerge = ref(true)
const downloadCover = ref(false)
const downloadSettings = ref<DownloadSettings>(readDownloadSettings())
const settingsDraft = ref<DownloadSettings>({ ...downloadSettings.value })
const settingsOpen = ref(false)
const settingsDialogRef = ref<HTMLElement | null>(null)
const settingsOffset = ref({ x: 0, y: 0 })
let settingsDrag: { pointerId: number; startX: number; startY: number; x: number; y: number } | null = null
const aria2cPath = ref('')
const aria2cInfo = ref('')
const ytdlpVersion = ref('')
/** 检测/更新 yt-dlp 所用的 Worker Python 环境（不是系统 PATH 的 Python）。 */
const ytdlpEnv = ref('')
const ytdlpBackend = ref('')
const probingTools = ref(false)
const toolsProbed = ref(false)
const aria2cReady = ref(false)
const installingAria2 = ref(false)
const updatingYtdlp = ref(false)

const formatOptions = computed<{ value: FormatValue; label: string }[]>(() => {
  const options: { value: FormatValue; label: string }[] = [
    { value: 'best', label: '推荐｜最佳质量 1080p 60帧 | avc1 + flac' },
  ]
  for (const item of current.value?.formats ?? []) {
    if (typeof item === 'string' && item) {
      options.push({ value: item, label: item })
    } else if (item && typeof item === 'object' && (item.key || item.label)) {
      options.push({ value: item, label: item.label || item.key })
    }
  }
  return options
})
const doneCount = computed(() => rows.value.filter(row => row.status === 'done').length)
const failedCount = computed(() => rows.value.filter(row => row.status === 'failed').length)
const startedCount = computed(() => rows.value.filter(row => row.status === 'downloading' || row.status === 'done').length)

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fmtDuration(value: number | string | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const total = Math.max(0, Math.round(value))
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
  }
  return value ? String(value) : '—'
}

function fmtSize(value: number | string | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
    if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`
    return `${value} B`
  }
  return value ? String(value) : '—'
}

watch(current, () => { formatChoice.value = 'best' })

function statusText(status: RowStatus): string {
  const map: Record<RowStatus, string> = {
    pending: '等待中',
    downloading: '下载中',
    done: '已完成',
    failed: '失败',
    paused: '已暂停',
    cancelled: '已取消',
  }
  return map[status]
}

function statusClass(status: RowStatus): string {
  if (status === 'done') return 'k-tag--ok'
  if (status === 'downloading') return 'k-tag--run'
  return ''
}

function safeFileName(name: string): string {
  return (name || 'video').replace(/[\\/:*?"<>|]/g, '_').slice(0, 90)
}

function buildFileName(row: DownloadRow, index: number): string {
  if (fileNameMode.value === 'custom' && customName.value.trim()) return safeFileName(customName.value)
  const base = safeFileName(row.title || 'video')
  return fileNameMode.value === 'index' ? `${String(index + 1).padStart(2, '0')}_${base}` : base
}

function stopQrTimers() {
  if (pollTimer) clearInterval(pollTimer)
  if (tickTimer) clearInterval(tickTimer)
  pollTimer = null
  tickTimer = null
  polling = false
  qrDeadline.value = 0
}

/** 清掉旧二维码与「登录成功」残留；不自动取新票，仍由用户点击「获取二维码」。 */
function resetQrSession(message = INITIAL_QR_STATE.message) {
  qrSessionGeneration += 1
  stopQrTimers()
  qrTicket.value = null
  qrState.value = { phase: 'idle', message }
}

const qrPlaceholderText = computed(() => {
  if (qrLoading.value) return '正在获取二维码…'
  if (qrState.value.phase === 'error') return '二维码获取失败'
  // 退出登录 / 状态失效后的提示，避免继续显示上一轮的二维码文案。
  if (qrState.value.phase === 'idle' && qrState.value.message !== INITIAL_QR_STATE.message) return qrState.value.message
  return '点击「获取二维码」后显示'
})

async function refreshAccountStatus(silent = false) {
  if (checkingAccount.value) return
  checkingAccount.value = true
  try {
    const payload = await accountBridge.accountStatus()
    accountPayload.value = payload
    biliPresence.value = statusFromPayload(payload)
    accountInfo.value = {
      label: accountLabel(payload, biliPresence.value),
      message: accountMessage(payload, biliPresence.value),
    }
    ytPresence.value = youtubePresence(payload?.youtube?.status)
    youtubeInfo.value = {
      label: youtubeLabel(payload?.youtube, ytPresence.value),
      message: youtubeMessage(payload?.youtube, ytPresence.value),
    }
    // 账号状态已不是登录态时，上一轮扫码留下的二维码/「登录成功」必须失效。
    if (biliPresence.value !== 'logged-in' && qrState.value.phase === 'success') {
      resetQrSession('登录状态已失效，请重新获取二维码')
    }
    if (!silent) {
      const currentInfo = platform.value === 'Bilibili' ? accountInfo.value : youtubeInfo.value
      karaokeStore.log(`${platform.value}：${currentInfo.message}`, loggedIn.value[platform.value] ? 'ok' : 'info')
    }
  } catch (error) {
    accountPayload.value = null
    biliPresence.value = 'error'
    ytPresence.value = 'error'
    accountInfo.value = { label: '检测失败', message: `账号状态检测失败：${errText(error)}` }
    youtubeInfo.value = { label: '检测失败', message: `YouTube 账号状态检测失败：${errText(error)}` }
    if (!silent) karaokeStore.log(accountInfo.value.message, 'error')
  } finally {
    checkingAccount.value = false
  }
}

function applyYoutubeImport(payload: YouTubeImportPayload) {
  const presence = youtubePresence(payload.status)
  ytPresence.value = presence
  youtubeInfo.value = {
    label: youtubeLabel(payload, presence),
    message: youtubeMessage(payload, presence),
  }
}

async function pollQrOnce() {
  const ticket = qrTicket.value
  const generation = qrSessionGeneration
  if (!ticket || polling || shouldStopPolling(qrState.value)) return
  if (qrCountdown(qrDeadline.value) <= 0) {
    qrState.value = { phase: 'expired', message: '二维码已超时，请重新扫码' }
    stopQrTimers()
    return
  }
  polling = true
  try {
    const payload = await accountBridge.qrPoll(ticket.qrcodeKey || '')
    // 轮询期间用户退出登录或重新取票：丢弃这一轮迟到结果。
    if (generation !== qrSessionGeneration || ticket !== qrTicket.value) return
    const code = typeof payload.code === 'number' ? payload.code : -1
    qrState.value = reduceQrPoll(qrState.value, code, payload.message)
    if (qrState.value.phase === 'success') {
      stopQrTimers()
      await refreshAccountStatus(true)
      karaokeStore.log('Bilibili 扫码登录成功，登录状态已更新', 'ok')
    } else if (shouldStopPolling(qrState.value)) {
      stopQrTimers()
      karaokeStore.log(qrState.value.message, 'error')
    }
  } catch (error) {
    qrState.value = { phase: 'error', message: `轮询登录状态失败：${errText(error)}` }
    stopQrTimers()
    karaokeStore.log(qrState.value.message, 'error')
  } finally {
    polling = false
  }
}

/** 账号卡内嵌二维码：只有用户点击「获取二维码」才取票；过期后不再自动续期。 */
async function startQrSession() {
  resetQrSession()
  qrLoading.value = true
  qrTicket.value = null
  qrState.value = { ...INITIAL_QR_STATE }
  try {
    const ticket = await accountBridge.qrTicket()
    if (!ticket.qrcodeKey) throw new Error('未获取到二维码密钥')
    qrTicket.value = ticket
    qrState.value = qrPollFromCode(QR_CODES.waiting)
    qrDeadline.value = Date.now() + QR_LOGIN_TIMEOUT_MS
    nowTick.value = Date.now()
    tickTimer = setInterval(() => { nowTick.value = Date.now() }, 1000)
    pollTimer = setInterval(() => { void pollQrOnce() }, QR_POLL_INTERVAL_MS)
    void pollQrOnce()
  } catch (error) {
    qrState.value = { phase: 'error', message: `获取二维码失败：${errText(error)}` }
    karaokeStore.log(qrState.value.message, 'error')
  } finally {
    qrLoading.value = false
  }
}

function retryQr() {
  stopQrTimers()
  void startQrSession()
}

/** 刷新状态只重读账号；要新二维码必须显式点击「获取二维码」。 */
async function refreshAccount(manual = true) {
  await refreshAccountStatus(!manual)
}

async function doLogout() {
  if (platform.value !== 'Bilibili') return
  try {
    await accountBridge.logout()
    resetQrSession('已退出登录，请点击「获取二维码」重新登录')
    await refreshAccountStatus(true)
    karaokeStore.log('Bilibili 已退出登录，可点击「获取二维码」重新登录', 'ok')
  } catch (error) {
    karaokeStore.log(`退出登录失败：${errText(error)}`, 'error')
  }
}

async function importYoutubeCookieFile() {
  if (youtubeBusy.value) return
  const selected = await openFileDialog({
    multiple: false,
    filters: [
      { name: 'Cookie 文件', extensions: ['txt', 'cookies'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  }).catch(() => null)
  if (typeof selected !== 'string') return
  youtubeBusy.value = true
  try {
    const payload = await accountBridge.youtubeImportFile(selected)
    applyYoutubeImport(payload)
    await refreshAccountStatus(true)
    karaokeStore.log(`YouTube Cookie 已导入：${youtubeInfo.value.message}`, 'ok')
  } catch (error) {
    karaokeStore.log(`YouTube Cookie 导入失败：${errText(error)}，原有状态已保留`, 'error')
  } finally {
    youtubeBusy.value = false
  }
}

/** 登录 YouTube：默认模式依次读本机 Chromium 系浏览器；兼容模式只读 Firefox 配置。 */
async function loginYoutube() {
  if (youtubeBusy.value) return
  youtubeBusy.value = true
  const candidates = youtubeLoginMode.value === 'firefox'
    ? [YOUTUBE_COMPAT_BROWSER]
    : [...YOUTUBE_DEFAULT_BROWSERS]
  const failures: string[] = []
  try {
    for (const browser of candidates) {
      try {
        const payload = await accountBridge.youtubeImportBrowser(browser)
        applyYoutubeImport(payload)
        await refreshAccountStatus(true)
        karaokeStore.log(`已从 ${browser} 登录 YouTube：${youtubeInfo.value.message}`, 'ok')
        return
      } catch (error) {
        failures.push(`${browser}：${errText(error)}`)
      }
    }
    const tip = youtubeLoginMode.value === 'default'
      ? '可切换 Firefox 兼容模式后重试，或直接导入 cookies.txt'
      : '请确认 Firefox 已登录 YouTube，或直接导入 cookies.txt'
    karaokeStore.log(`YouTube 登录失败（${failures.join('；')}）。${tip}`, 'error')
  } finally {
    youtubeBusy.value = false
  }
}

async function doYoutubeLogout() {
  if (youtubeBusy.value) return
  youtubeBusy.value = true
  try {
    await accountBridge.youtubeLogout()
    await refreshAccountStatus(true)
    karaokeStore.log('YouTube 已退出登录，本地 Cookie 已清除', 'ok')
  } catch (error) {
    karaokeStore.log(`YouTube 退出登录失败：${errText(error)}`, 'error')
  } finally {
    youtubeBusy.value = false
  }
}

/** 打开「下载设置」：把当前值复制到草稿，取消即丢弃。 */
function openDownloadSettings() {
  settingsDraft.value = { ...downloadSettings.value }
  settingsOffset.value = { x: 0, y: 0 }
  settingsOpen.value = true
  // 每次打开都重新探测，避免上次更新失败的红字一直挂在弹窗里。
  void probeDownloadTools()
}

/** 标题栏按下即拖动弹窗；关闭按钮不触发拖动。 */
function startSettingsDrag(event: PointerEvent) {
  if (event.button !== 0 || (event.target as HTMLElement).closest('.k-dialog__x')) return
  const current = settingsOffset.value
  settingsDrag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    x: current.x,
    y: current.y,
  }
  ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
  event.preventDefault()
}

function moveSettingsDrag(event: PointerEvent) {
  if (!settingsDrag || settingsDrag.pointerId !== event.pointerId) return
  let x = settingsDrag.x + event.clientX - settingsDrag.startX
  let y = settingsDrag.y + event.clientY - settingsDrag.startY
  const rect = settingsDialogRef.value?.getBoundingClientRect()
  if (rect) {
    // rect 已包含当前偏移，先减去它拿到原始居中位置，再限制不超过窗口边缘。
    const baseLeft = rect.left - settingsOffset.value.x
    const baseTop = rect.top - settingsOffset.value.y
    const minX = 8 - baseLeft
    const maxX = window.innerWidth - rect.width - 8 - baseLeft
    const minY = 8 - baseTop
    const maxY = window.innerHeight - rect.height - 8 - baseTop
    x = Math.min(Math.max(x, minX), Math.max(minX, maxX))
    y = Math.min(Math.max(y, minY), Math.max(minY, maxY))
  }
  settingsOffset.value = { x, y }
}

function endSettingsDrag(event: PointerEvent) {
  if (settingsDrag?.pointerId !== event.pointerId) return
  settingsDrag = null
  const target = event.currentTarget as HTMLElement
  if (target.hasPointerCapture?.(event.pointerId)) target.releasePointerCapture(event.pointerId)
}

function saveDownloadSettings() {
  downloadSettings.value = { ...settingsDraft.value }
  writeDownloadSettings(downloadSettings.value)
  settingsOpen.value = false
  karaokeStore.log(
    `下载设置已保存：并发 ${downloadSettings.value.concurrency} / 超时 ${downloadSettings.value.timeoutSec}s / 重试 ${downloadSettings.value.retries} 次 / aria2c ${downloadSettings.value.useAria2c ? '开' : '关'}`,
    'ok',
  )
}

async function chooseSettingsDir() {
  const path = await pickOutputFolder()
  if (path) {
    outDir.value = path
    settingsDraft.value = { ...settingsDraft.value }
  }
}

async function probeDownloadTools() {
  if (probingTools.value) return
  probingTools.value = true
  toolsProbed.value = false
  let taskRef: KaraokeTask | null = null
  let settled = false
  const finish = (message?: string) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    probingTools.value = false
    toolsProbed.value = true
    if (message) aria2cInfo.value = message
    taskRef?.stop()
  }
  // 探测本身是秒级任务；10s 没结果就明确报超时，避免「正在探测…」永久卡住。
  const timer = setTimeout(() => finish('下载工具探测超时，请重试'), 10_000)
  try {
    taskRef = await startKaraokeTask('download_tools_probe', {}, (ev) => {
      if (ev.type === 'task_done') {
        const version = String(ev.payload?.ytdlpVersion || '')
        ytdlpVersion.value = version
        const pythonPath = String(ev.payload?.pythonPath || '')
        const pythonVersion = String(ev.payload?.pythonVersion || '')
        ytdlpBackend.value = String(ev.payload?.runtimeBackend || '')
        ytdlpEnv.value = pythonPath
          ? `Worker Python ${pythonVersion || ''}${ytdlpBackend.value ? ` / ${ytdlpBackend.value.toUpperCase()}` : ''}：${pythonPath}`.replace(' ：', '：')
          : ''
        aria2cReady.value = Boolean(ev.payload?.aria2cAvailable)
        aria2cPath.value = String(ev.payload?.aria2c || '')
        aria2cInfo.value = aria2cReady.value
          ? `aria2c 已就绪${aria2cPath.value ? `：${aria2cPath.value}` : ''}，B 站自动多连接下载`
          : '未检测到 aria2c（查找 .venv\\tools\\aria2、PATH 与常见安装目录），B 站将使用内置分块下载（较慢但抗断流）'
        finish()
      } else if (ev.type === 'error') {
        finish(`下载工具探测失败：${eventMessage(ev) || '未知错误'}`)
      }
    })
    // 事件可能在 invoke 返回前就到达；此时 finish 已执行但拿不到 taskRef，补一次注销。
    if (settled) taskRef.stop()
  } catch (error) {
    finish(`下载工具探测失败：${errText(error)}`)
  }
}

async function installAria2c() {
  if (installingAria2.value) return
  installingAria2.value = true
  aria2cInfo.value = '正在下载 aria2c（官方 1.37.0，SHA-256 校验）…'
  let taskRef: KaraokeTask | null = null
  let settled = false
  const finish = (message?: string, ready?: boolean) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    installingAria2.value = false
    if (typeof ready === 'boolean') aria2cReady.value = ready
    if (message) aria2cInfo.value = message
    taskRef?.stop()
  }
  const timer = setTimeout(() => finish('下载 aria2c 超时，请稍后重试', false), 180_000)
  try {
    taskRef = await startKaraokeTask('download_tools_install_aria2', {}, (ev) => {
      if (ev.type === 'task_done') {
        aria2cPath.value = String(ev.payload?.path || '')
        finish(`aria2c 已安装：${aria2cPath.value || '.venv\\tools\\aria2'}`, true)
        void probeDownloadTools()
      } else if (ev.type === 'error') {
        finish(`下载 aria2c 失败：${eventMessage(ev) || '未知错误'}`, false)
      }
    })
    if (settled) taskRef.stop()
  } catch (error) {
    finish(`下载 aria2c 失败：${errText(error)}`, false)
  }
}

async function updateYtdlp() {
  if (updatingYtdlp.value) return
  updatingYtdlp.value = true
  aria2cInfo.value = '正在更新 yt-dlp…'
  let finished = false
  try {
    const task = await startKaraokeTask('download_tools_update', {}, (ev) => {
      if (finished) return
      if (ev.type === 'task_done') {
        finished = true
        ytdlpVersion.value = String(ev.payload?.version || ytdlpVersion.value)
        aria2cInfo.value = `yt-dlp 已更新到 ${ytdlpVersion.value || '最新版本'}`
        updatingYtdlp.value = false
        task.stop()
      } else if (ev.type === 'error') {
        finished = true
        aria2cInfo.value = ytdlpUpdateError(String(ev.payload?.message || ''))
        updatingYtdlp.value = false
        task.stop()
      }
    })
    if (finished) task.stop()
  } catch (error) {
    updatingYtdlp.value = false
    aria2cInfo.value = ytdlpUpdateError(errText(error))
  }
}

/** 后端已带「yt-dlp 更新失败」前缀时不再重复拼一次。 */
function ytdlpUpdateError(message: string): string {
  if (/403|rate limit/i.test(message)) {
    return 'yt-dlp 更新失败：GitHub 检查更新被限流，请稍后重试；程序会自动尝试 PyPI 更新。'
  }
  return message.startsWith('yt-dlp 更新失败') ? message : `yt-dlp 更新失败：${message}`
}

onMounted(() => {
  void refreshAccountStatus(true)
  void probeDownloadTools()
})

/** 离开 Bilibili 或已登录时停掉轮询；切回来也不自动取票，仍由用户点击。 */
watch(platform, value => {
  if (value !== 'Bilibili' || loggedIn.value.Bilibili) resetQrSession()
})

function clearUrls() {
  urlText.value = ''
  parseHint.value = '准备解析视频链接。'
}

async function parseUrls() {
  const urls = urlText.value.split(/\r?\n/).map(item => item.trim()).filter(Boolean)
  if (!urls.length) {
    parseHint.value = '请先输入至少一个视频链接'
    return
  }
  parsing.value = true
  parseHint.value = '正在解析链接…'
  let finished = false
  let taskRef: KaraokeTask | null = null
  const finish = (message: string, level: 'info' | 'ok' | 'error' = 'info') => {
    finished = true
    parsing.value = false
    parseHint.value = message
    karaokeStore.log(message, level)
    if (taskRef) taskRef.stop()
  }

  try {
    taskRef = await startKaraokeTask('download_parse', { urls }, (ev) => {
      if (ev.type === 'task_progress') {
        parseHint.value = eventMessage(ev) || '正在解析链接…'
      } else if (ev.type === 'task_done') {
        const results = eventResults<ParsedInfo>(ev)
        const list: ParsedInfo[] = results.length ? results : urls.map(url => ({ url }) as ParsedInfo)
        list.forEach((info, index) => {
          rows.value.push({
            id: `${Date.now()}_${index}_${Math.random().toString(36).slice(2, 6)}`,
            title: info.title || info.url || urls[index] || `视频 ${index + 1}`,
            source: info.source || (String(info.url || urls[index] || '').includes('youtube') ? 'YouTube' : 'Bilibili'),
            duration: info.duration,
            resolution: info.resolution || '—',
            size: info.size,
            url: info.url || urls[index] || '',
            formats: info.formats ?? [],
            path: info.path,
            status: 'pending',
            percent: 0,
            message: '等待下载',
          })
        })
        currentIndex.value = Math.max(0, rows.value.length - list.length)
        finish(`成功解析 ${list.length} 个链接`, 'ok')
      } else if (ev.type === 'error') {
        finish(`解析失败：${eventMessage(ev) || '未知错误'}`, 'error')
      }
    })
    parseTask = taskRef
    if (finished) taskRef.stop()
  } catch (error) {
    finish(`解析失败：${errText(error)}`, 'error')
  }
}

async function chooseOutDir() {
  const path = await pickOutputFolder()
  if (path) outDir.value = path
}

async function startRow(row: DownloadRow) {
  if (!row.url || row.status === 'downloading') return
  const index = rows.value.indexOf(row)
  row.fileName = buildFileName(row, index < 0 ? 0 : index)
  row.status = 'downloading'
  row.percent = 0
  row.message = '准备下载…'
  let finished = false
  let taskRef: KaraokeTask | null = null
  const finish = (ok: boolean, message: string, path?: string, thumbnail?: string) => {
    finished = true
    row.status = ok ? 'done' : 'failed'
    row.message = message
    row.percent = ok ? 100 : row.percent
    if (thumbnail) row.thumbnail = thumbnail
    if (path) {
      row.outPath = path
      karaokeStore.handoff('video', assetFromPath(path))
    }
    karaokeStore.log(`${row.title}：${message}`, ok ? 'ok' : 'error')
    if (taskRef) {
      taskRef.stop()
      row.task = undefined
    }
  }

  try {
    taskRef = await startKaraokeTask('download_start', {
      url: row.url,
      format: formatChoice.value === 'best' ? 'bestvideo+bestaudio/best' : formatChoice.value,
      outDir: outDir.value,
      fileName: row.fileName,
      autoMerge: autoMerge.value,
      downloadCover: downloadCover.value,
      ...downloadPayload(downloadSettings.value),
    }, (ev) => {
      if (ev.type === 'task_progress') {
        const percent = Number(ev.payload?.percent ?? row.percent)
        row.percent = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : row.percent))
        row.message = eventMessage(ev) || row.message
      } else if (ev.type === 'task_done') {
        const results = eventResults<{ path?: string; thumbnail?: string }>(ev)
        const path = String(ev.payload?.path ?? results[0]?.path ?? row.path ?? '')
        const thumbnail = String(ev.payload?.thumbnail ?? results[0]?.thumbnail ?? '')
        finish(true, '下载完成', path || undefined, thumbnail || undefined)
      } else if (ev.type === 'error') {
        finish(false, eventMessage(ev) || '下载失败')
      }
    })
    row.task = taskRef
    row.taskId = taskRef.taskId
    if (finished) taskRef.stop()
  } catch (error) {
    finish(false, `下载启动失败：${errText(error)}`)
  }
}

async function cancelRow(row: DownloadRow, target: RowStatus = 'cancelled') {
  if (row.taskId) {
    void invoke('cancel_task', { taskId: row.taskId }).catch(() => { /* 忽略取消失败 */ })
    void startKaraokeTask('download_cancel', {
      targetTaskId: row.taskId,
      cancelTaskId: row.taskId,
      url: row.url,
      fileName: row.fileName,
    }, () => { /* 取消动作无需展示事件 */ }).catch(() => { /* 后端可能未实现该动作 */ })
  }
  row.task?.stop()
  row.task = undefined
  if (row.status !== 'done') {
    row.status = target
    row.message = target === 'paused' ? '已暂停' : '已取消'
  }
}

function startAll() {
  rows.value.filter(row => row.status === 'pending' || row.status === 'failed' || row.status === 'cancelled')
    .forEach(row => { void startRow(row) })
}

function pauseAll() {
  rows.value.filter(row => row.status === 'downloading').forEach(row => { void cancelRow(row, 'paused') })
}

function cancelAll() {
  rows.value.filter(row => row.status !== 'done').forEach(row => { void cancelRow(row) })
}

/** 上游 _clear_task_list：有任务在下载时拒绝清空，先让用户取消。 */
function clearList() {
  if (rows.value.some(row => row.status === 'downloading')) {
    parseHint.value = '当前还有下载任务在进行中，请先取消。'
    return
  }
  rows.value = []
  currentIndex.value = 0
  parseHint.value = '准备解析视频链接。'
}

/** 上游 _delete_current_task：下载中的任务删除前确认，并取消后台任务。 */
function deleteCurrent() {
  const row = rows.value[currentIndex.value]
  if (!row) return
  if (row.status === 'downloading' && !window.confirm('该视频正在下载，删除会取消下载并清理临时文件。确定要删除吗？')) {
    return
  }
  if (row.status === 'downloading' || row.status === 'pending') void cancelRow(row)
  rows.value.splice(currentIndex.value, 1)
  currentIndex.value = Math.min(currentIndex.value, Math.max(0, rows.value.length - 1))
}

function dirOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index > 0 ? path.slice(0, index) : path
}

async function openFolder(row?: DownloadRow) {
  const path = row?.outPath || outDir.value
  if (!path) {
    await chooseOutDir()
    if (!outDir.value) return
  }
  try {
    // 上游 _open_save_folder 直接打开保存目录；不存在时先创建，避免「打开文件夹」失败。
    await revealDirectoryCreating(row?.outPath ? dirOf(row.outPath) : outDir.value)
  } catch (error) {
    karaokeStore.log(`打开文件夹失败：${errText(error)}`, 'error')
  }
}

onBeforeUnmount(() => {
  stopQrTimers()
  parseTask?.stop()
  rows.value.forEach(row => row.task?.stop())
})
</script>

<template>
  <div class="k-download">

    <div class="k-download__cols">
      <div class="k-col k-download__side">
        <KaraokeCard title="账号">
          <div class="k-row k-account__tabs">
            <button
              v-for="item in platforms"
              :key="item"
              class="k-btn k-account__tab"
              :class="{ 'k-btn--primary': platform === item }"
              @click="platform = item"
            >
              {{ item }}
              <i class="k-dot" :class="{ 'k-dot--off': !loggedIn[item] }" />
            </button>
          </div>

          <div v-if="platform === 'Bilibili'" class="k-account__body">
            <div v-if="loggedIn.Bilibili" class="k-account k-account--profile">
              <img v-if="avatarSrc" :src="avatarSrc" alt="账号头像" class="k-avatar k-avatar--image" />
              <div v-else class="k-avatar">B</div>
              <b>{{ accountInfo.label }}</b>
              <span v-if="nickname" class="k-hint">{{ nickname }}</span>
              <span class="k-hint">{{ accountInfo.message }}</span>
            </div>
            <template v-else>
              <div class="k-qr">
                <img v-if="qrImage" :src="qrImage" alt="Bilibili 登录二维码" class="k-qr__img" />
                <div v-else class="k-qr__placeholder">{{ qrPlaceholderText }}</div>
                <span class="k-qr__state" :class="qrLabelClass">● {{ qrLabel }}</span>
                <span v-if="secondsLeft > 0 && qrState.phase !== 'success'" class="k-qr__count">{{ secondsLeft }}s</span>
                <button
                  v-if="qrState.phase === 'idle' || qrState.phase === 'expired' || qrState.phase === 'error'"
                  class="k-btn k-btn--ghost k-qr__retry"
                  :disabled="qrLoading"
                  @click="retryQr"
                >{{ qrState.phase === 'idle' ? '获取二维码' : '重新获取二维码' }}</button>
              </div>
              <p class="k-hint k-qr__tip">B 站 App 扫码，Cookie 仅存本地。</p>
            </template>
            <div class="k-row k-account__actions">
              <button class="k-btn" :disabled="checkingAccount" @click="refreshAccount(true)">↻ 刷新状态</button>
              <button
                class="k-btn k-btn--ghost"
                :disabled="!loggedIn.Bilibili || checkingAccount"
                @click="doLogout"
              >退出登录</button>
            </div>
          </div>

          <div v-else class="k-account__body">
            <b class="k-account__title">登录 YouTube</b>
            <p class="k-hint">点击登录，在弹出的网页中完成账号验证。<br />也可导入任意浏览器导出的 cookies.txt 文件。</p>
            <span class="k-account__state" :class="loggedIn.YouTube ? 'k-account__state--ok' : 'k-account__state--off'">
              ● {{ youtubeInfo.label }}
            </span>
            <select v-model="youtubeLoginMode" class="k-select" :disabled="youtubeBusy">
              <option v-for="mode in YOUTUBE_LOGIN_MODES" :key="mode.value" :value="mode.value">{{ mode.label }}</option>
            </select>
            <p class="k-hint k-account__mode-tip">默认模式无法登录时，可切换 Firefox 兼容模式；无需安装 Firefox。</p>
            <button class="k-btn k-btn--primary k-account__wide" :disabled="youtubeBusy || checkingAccount" @click="loginYoutube">
              {{ youtubeBusy ? '正在读取浏览器 Cookie…' : '登录 YouTube' }}
            </button>
            <button class="k-btn k-account__wide" :disabled="youtubeBusy || checkingAccount" @click="importYoutubeCookieFile">
              ⇩ 导入 Cookie 文件
            </button>
            <div class="k-row k-account__actions">
              <button class="k-btn" :disabled="checkingAccount" @click="refreshAccount(true)">↻ 刷新状态</button>
              <button class="k-btn k-btn--ghost" :disabled="!loggedIn.YouTube || youtubeBusy || checkingAccount" @click="doYoutubeLogout">退出登录</button>
            </div>
          </div>
        </KaraokeCard>

        <KaraokeCard title="账号状态">
          <div v-for="item in platforms" :key="item" class="k-status-row">
            <span class="k-mini-avatar" :class="`k-mini-avatar--${item.toLowerCase()}`">{{ item.slice(0, 1) }}</span>
            <span>{{ item }}</span>
            <span class="k-spacer" />
            <i class="k-dot" :class="{ 'k-dot--off': !loggedIn[item], 'k-dot--pending': item === 'YouTube' && ytPresence === 'imported' }" />
            <span class="k-hint">{{ item === 'Bilibili' ? accountInfo.label : youtubeInfo.label }}</span>
          </div>
        </KaraokeCard>
      </div>

      <div class="k-col k-download__main">
        <KaraokeCard title="视频链接 / BV 号输入" collapsible hide-caret>
          <template #actions="{ collapsed, toggle }">
            <button class="k-btn k-btn--ghost k-icon-btn" :title="collapsed ? '展开面板' : '折叠面板'" @click="toggle">{{ collapsed ? '↓' : '↑' }}</button>
          </template>
          <div class="k-row k-download__url-row">
            <textarea
              v-model="urlText"
              class="k-textarea"
              placeholder="输入 YouTube / Bilibili 视频链接或 BV 号，每行一个"
              spellcheck="false"
            />
            <div class="k-col k-download__url-actions">
              <button class="k-btn k-btn--primary" :disabled="parsing || !urlText.trim()" @click="parseUrls">⇩ 解析</button>
              <button class="k-btn" @click="clearUrls">⌫ 清空</button>
            </div>
          </div>
          <div class="k-hint">{{ parseHint }}</div>
        </KaraokeCard>

        <KaraokeCard title="视频信息与下载设置" collapsible hide-caret>
          <template #actions="{ collapsed, toggle }">
            <button class="k-btn k-btn--ghost k-icon-btn" title="清除当前视频信息" @click="deleteCurrent">🗑</button>
            <button class="k-btn k-btn--ghost k-icon-btn" :title="collapsed ? '展开面板' : '折叠面板'" @click="toggle">{{ collapsed ? '↓' : '↑' }}</button>
          </template>
          <div v-if="current" class="k-col k-info">
            <div class="k-info__top">
              <div class="k-info__thumb">
                <img v-if="coverSrc" :src="coverSrc" alt="封面预览" class="k-info__cover" />
                <span v-else>封面预览（勾选下载封面后显示）</span>
              </div>
              <div class="k-col k-info__body">
                <div class="k-row k-info__picker-row">
                  <select v-model.number="currentIndex" class="k-select k-info__picker">
                    <option v-for="(row, index) in rows" :key="row.id" :value="index">
                      第 {{ index + 1 }} 个：{{ row.title }}
                    </option>
                  </select>
                  <button class="k-btn k-btn--ghost" title="移除当前项" @click="deleteCurrent">⌫</button>
                  <button class="k-btn k-btn--ghost" title="打开输出目录" @click="openFolder()">↑</button>
                </div>
                <div class="k-info__fields">
                  <div><span class="k-label">标题：</span><span>{{ current.title }}</span></div>
                  <div><span class="k-label">作者：</span><span>{{ current.source || '—' }}</span></div>
                  <div><span class="k-label">时长：</span><span>{{ fmtDuration(current.duration) }}</span></div>
                  <div><span class="k-label">分辨率：</span><span>{{ current.resolution || '—' }}</span></div>
                  <div><span class="k-label">大小：</span><span>{{ fmtSize(current.size) }}</span></div>
                </div>
              </div>
            </div>
            <div class="k-row k-row--wrap k-info__line">
              <span class="k-label">清晰度 / 格式</span>
              <select v-model="formatChoice" class="k-select k-info__format">
                <option v-for="option in formatOptions" :key="typeof option.value === 'string' ? option.value : option.value.key" :value="option.value">{{ option.label }}</option>
              </select>
            </div>
            <div class="k-row k-row--wrap k-info__line">
              <span class="k-label">文件命名</span>
              <select v-model="fileNameMode" class="k-select k-info__name">
                <option value="title">使用标题</option>
                <option value="index">标题 + 序号</option>
                <option value="custom">自定义</option>
              </select>
              <input v-if="fileNameMode === 'custom'" v-model="customName" class="k-input k-info__custom" placeholder="自定义文件名" />
              <span class="k-spacer" />
              <label class="k-check"><input v-model="autoMerge" type="checkbox" /> 自动合并音视频（推荐）</label>
              <label class="k-check"><input v-model="downloadCover" type="checkbox" /> 下载封面</label>
              <label class="k-check" title="B 站使用 aria2c 多连接加速，失败自动回退内置分块"><input v-model="downloadSettings.useAria2c" type="checkbox" /> aria2c 多连接</label>
            </div>
            <div class="k-row k-row--wrap k-info__line">
              <span class="k-label">下载目录</span>
              <span class="k-mono k-hint k-info__dir">{{ outDir || '未设置（默认素材目录）' }}</span>
              <button class="k-btn k-btn--ghost" @click="chooseOutDir">浏览</button>
              <button class="k-btn k-btn--ghost" @click="openDownloadSettings">下载设置…</button>
            </div>
          </div>
          <div v-else class="k-info-empty">
            <b>输入链接或 BV 号并点击解析</b>
            <span>解析后将在这里显示视频信息与每个视频独立的下载设置</span>
          </div>
        </KaraokeCard>

        <KaraokeCard title="下载列表" collapsible hide-caret>
          <template #actions="{ collapsed, toggle }">
            <button class="k-btn k-btn--ghost k-icon-btn" title="下载设置" @click="openDownloadSettings">⚙</button>
            <button class="k-btn k-btn--ghost k-icon-btn" :title="collapsed ? '展开面板' : '折叠面板'" @click="toggle">{{ collapsed ? '↓' : '↑' }}</button>
          </template>
          <div class="k-table-wrap">
            <table class="k-table">
              <thead>
                <tr>
                  <th>状态</th><th>标题</th><th>来源</th><th>分辨率</th><th>进度</th><th>大小</th><th>操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, index) in rows" :key="row.id" :class="{ 'k-row--selected': index === currentIndex }" @click="currentIndex = index">
                  <td><span class="k-tag" :class="statusClass(row.status)">{{ statusText(row.status) }}</span></td>
                  <td class="k-download__title">{{ row.title }}</td>
                  <td>{{ row.source || '—' }}</td>
                  <td>{{ row.resolution || '—' }}</td>
                  <td>
                    <div class="k-row k-download__progress">
                      <div class="k-progress"><i :style="{ width: `${row.percent}%` }" /></div>
                      <span>{{ Math.round(row.percent) }}%</span>
                    </div>
                  </td>
                  <td>{{ fmtSize(row.size) }}</td>
                  <td>
                    <button
                      class="k-btn k-btn--ghost"
                      @click.stop="row.status === 'downloading' ? cancelRow(row) : row.status === 'done' ? openFolder(row) : startRow(row)"
                    >
                      {{ row.status === 'downloading' ? '取消' : row.status === 'done' ? '打开' : '开始' }}
                    </button>
                  </td>
                </tr>
                <tr v-if="!rows.length">
                  <td colspan="7" class="k-download__empty">暂无下载任务。</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="k-row k-row--wrap k-download__foot">
            <button class="k-btn k-btn--primary" :disabled="!rows.some(row => row.status === 'pending' || row.status === 'failed' || row.status === 'cancelled')" @click="startAll">⇩ 全部开始</button>
            <button class="k-btn" :disabled="!rows.some(row => row.status === 'downloading')" @click="pauseAll">‖ 全部暂停</button>
            <button class="k-btn" :disabled="!rows.some(row => row.status !== 'done')" @click="cancelAll">✕ 全部取消</button>
            <button class="k-btn" @click="openFolder()">📁 打开文件夹</button>
            <button class="k-btn k-btn--ghost" :disabled="!rows.length" @click="clearList">✕ 清空列表</button>
            <span class="k-spacer" />
            <span class="k-hint k-download__count">共 {{ rows.length }} 个任务，已开始 {{ startedCount }}/{{ rows.length }}（成功 {{ doneCount }}，失败 {{ failedCount }}）</span>
          </div>
        </KaraokeCard>
      </div>
    </div>

    <div v-if="settingsOpen" class="k-mask" @click.self="settingsOpen = false">
      <div
        ref="settingsDialogRef"
        class="k-dialog"
        :style="{ transform: `translate(${settingsOffset.x}px, ${settingsOffset.y}px)` }"
      >
        <header
          class="k-dialog__head"
          @pointerdown="startSettingsDrag"
          @pointermove="moveSettingsDrag"
          @pointerup="endSettingsDrag"
          @pointercancel="endSettingsDrag"
        >
          <b>下载设置</b>
          <button class="k-dialog__x" title="关闭" @click="settingsOpen = false">×</button>
        </header>

        <label class="k-field">
          <span class="k-label">保存路径</span>
          <div class="k-row k-dialog__path">
            <input :value="outDir" class="k-input k-mono" placeholder="默认：素材目录 / downloads" readonly />
            <button class="k-btn k-icon-btn" title="选择目录" @click="chooseOutDir">📁</button>
          </div>
        </label>

        <label class="k-field">
          <span class="k-label">并发下载</span>
          <select v-model.number="settingsDraft.concurrency" class="k-select">
            <option v-for="value in CONCURRENCY_OPTIONS" :key="value" :value="value">{{ value }}</option>
          </select>
          <span class="k-hint">同时进行的下载任务数；对 yt-dlp 是分片并发，对 aria2c 是连接数。</span>
        </label>

        <div class="k-field">
          <span class="k-label">网络设置</span>
          <div class="k-dialog__grid">
            <label class="k-dialog__cell">
              <span class="k-hint">超时时间（秒）</span>
              <select v-model.number="settingsDraft.timeoutSec" class="k-select">
                <option v-for="value in TIMEOUT_OPTIONS" :key="value" :value="value">{{ value }}</option>
              </select>
            </label>
            <label class="k-dialog__cell">
              <span class="k-hint">重试次数</span>
              <select v-model.number="settingsDraft.retries" class="k-select">
                <option v-for="value in RETRY_OPTIONS" :key="value" :value="value">{{ value }}</option>
              </select>
            </label>
          </div>
        </div>

        <label class="k-check k-dialog__check">
          <input v-model="settingsDraft.useAria2c" type="checkbox" />
          B 站使用多线程下载（aria2c）
        </label>
        <div class="k-row k-dialog__tool-hint">
          <p class="k-hint k-dialog__hint">{{ aria2cInfo || (probingTools ? '正在探测 aria2c…' : '尚未探测 aria2c') }}</p>
          <button
            v-if="toolsProbed && !aria2cReady"
            class="k-btn k-btn--primary k-dialog__tool-download"
            :disabled="installingAria2"
            @click="installAria2c"
          >{{ installingAria2 ? '下载中…' : '⬇ 下载 aria2c' }}</button>
        </div>

        <div class="k-dialog__tool">
          <div class="k-col" :title="ytdlpEnv ? `检测环境：${ytdlpEnv}` : '检测的是卡拉 OK Worker 使用的 Python 环境'">
            <b>yt-dlp</b>
            <span class="k-hint">{{ ytdlpVersion
              ? `yt-dlp（Worker Python${ytdlpBackend ? ` / ${ytdlpBackend.toUpperCase()}` : ''}）${ytdlpVersion}`
              : (probingTools ? '正在检测 yt-dlp…' : (toolsProbed ? '当前运行时未安装 yt-dlp，可点右侧更新' : '尚未检测 yt-dlp')) }}</span>
          </div>
          <button class="k-btn" :disabled="updatingYtdlp" @click="updateYtdlp">
            {{ updatingYtdlp ? '更新中…' : '⟳ 更新 yt-dlp' }}
          </button>
        </div>

        <footer class="k-dialog__foot">
          <button class="k-btn k-btn--primary k-dialog__save" @click="saveDownloadSettings">保存</button>
          <button class="k-btn" @click="settingsOpen = false">取消</button>
        </footer>
      </div>
    </div>
  </div>
</template>

<style scoped>
.k-download { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; height: 100%; }
/* 与参考项目 left_panel.setMinimumWidth(240) / 右栏 stretch=1 对齐。 */
.k-download__cols { display: grid; grid-template-columns: minmax(240px, 260px) minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); gap: 12px; align-items: stretch; flex: 1 1 auto; min-height: 0; height: 100%; }
.k-download__side, .k-download__main { min-width: 0; min-height: 0; }
.k-download__side { display: flex; flex-direction: column; gap: 10px; }
.k-download__main { display: flex; flex-direction: column; gap: 10px; height: 100%; }
/* 参考项目：下载列表吃掉主区剩余高度，操作栏固定在卡片底部。 */
.k-download__main > .k-card:last-child { flex: 1 1 auto; display: flex; flex-direction: column; min-height: 240px; }
.k-download__main > .k-card:last-child :deep(.k-card__body) { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
.k-download__main > .k-card:last-child .k-table-wrap { flex: 1 1 auto; min-height: 0; overflow: auto; }
.k-account__tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.k-account__tab { display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
.k-account__body { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
.k-account__title { font-size: 13px; font-weight: 600; }
.k-account__wide { width: 100%; justify-content: center; }
.k-account__actions { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.k-account__mode-tip { margin: -4px 0 0; font-size: 10px; }
.k-account { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 12px 8px; border: 1px solid var(--k-border); border-radius: 8px; background: var(--k-card-2); }
.k-account--profile { gap: 5px; }
.k-qr { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 10px 8px; border: 1px solid var(--k-border); border-radius: 8px; background: var(--k-card-2); }
.k-qr__img { width: 148px; height: 148px; object-fit: contain; border-radius: 6px; background: #fff; padding: 6px; }
.k-qr__placeholder { width: 148px; height: 148px; display: grid; place-items: center; border-radius: 6px; border: 1px dashed var(--k-border); color: var(--k-muted); font-size: 10px; text-align: center; padding: 8px; }
.k-qr__state { font-size: 11px; color: var(--k-muted); }
.k-qr__state--ok { color: var(--k-green); }
.k-qr__state--run { color: var(--k-warning); }
.k-qr__state--bad { color: var(--k-red); }
.k-qr__count { font-size: 10px; color: var(--k-muted); }
.k-qr__tip { margin: 0; text-align: center; font-size: 10px; }
.k-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--k-green); flex: 0 0 auto; }
.k-dot--off { background: var(--k-muted); }
.k-avatar { position: relative; width: 52px; height: 52px; border-radius: 50%; display: grid; place-items: center; background: linear-gradient(135deg, var(--k-accent), var(--k-accent-strong)); color: var(--surface-1); font-size: 20px; box-shadow: 0 0 0 3px var(--k-accent-softer, var(--primary-softer)); }
.k-avatar::after { content: ''; position: absolute; right: 0; bottom: 0; width: 12px; height: 12px; border-radius: 50%; background: var(--k-green); border: 2px solid var(--k-card-2); }
.k-avatar--unsupported::after { display: none; }
.k-avatar--image { object-fit: cover; padding: 0; }
.k-dot--pending { background: var(--k-warning); }
.k-status-row { display: flex; align-items: center; gap: 7px; padding: 5px 6px; border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card-2); }
.k-mini-avatar { width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; font-size: 10px; color: var(--surface-1); background: var(--k-accent); }
.k-mini-avatar--youtube { background: var(--k-red); }
.k-spacer { flex: 1; }
.k-download__url-row { align-items: stretch; }
.k-download__url-actions { width: 62px; flex: 0 0 auto; }
.k-download__url-row textarea { flex: 1; min-width: 0; }
.k-info { gap: 8px; }
.k-info__top { display: flex; gap: 10px; align-items: stretch; }
.k-info__thumb { width: 156px; min-height: 108px; flex: 0 0 auto; border-radius: 8px; border: 1px dashed var(--k-border); background: linear-gradient(140deg, var(--k-accent-soft), transparent 55%), repeating-linear-gradient(45deg, var(--k-card), var(--k-card) 8px, var(--k-card-2) 8px, var(--k-card-2) 16px); display: flex; flex-direction: column; gap: 6px; place-content: center; color: var(--k-muted); font-size: 10px; }
.k-info__thumb::before { content: '▣'; font-size: 26px; color: var(--k-accent); line-height: 1; }
.k-info__thumb:has(.k-info__cover)::before { display: none; }
.k-info__cover { width: 100%; height: 100%; max-height: 130px; object-fit: cover; border-radius: 6px; }
.k-info__body { flex: 1; min-width: 0; }
.k-info__picker { max-width: 100%; }
.k-info__fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 3px 12px; margin-top: 6px; font-size: 11px; }
.k-info__fields span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-info__line { font-size: 11px; }
.k-info__format { flex: 1; min-width: 160px; }
.k-info__name { width: 120px; flex: 0 0 auto; }
.k-info__custom { width: 160px; flex: 0 0 auto; }
.k-info__dir { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-check { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; cursor: pointer; }
.k-table-wrap { overflow-x: auto; }
.k-download__title { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-download__progress { min-width: 90px; gap: 6px; }
.k-download__progress .k-progress { flex: 1; min-width: 46px; }
.k-row--selected td { background: var(--k-accent-soft); }
/* 参考项目操作按钮在左侧，任务统计靠右。 */
.k-download__foot { margin-top: auto; padding-top: 10px; justify-content: flex-start; }
.k-download__count { margin-left: auto; }
.k-icon-btn { min-width: 28px; padding: 4px 6px; line-height: 1; }
.k-account__state { font-size: 11px; }
.k-account__state--off { color: var(--k-red); }
.k-account__state--ok { color: var(--k-green); }
.k-info-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; min-height: 132px; text-align: center; }
.k-info-empty b { font-size: 13px; font-weight: 600; color: var(--k-text); }
.k-info-empty span { font-size: 11px; color: var(--k-muted); }
.k-download__empty { text-align: left; color: var(--k-muted); padding: 10px 8px; }
.k-mask { position: fixed; inset: 0; z-index: 95; display: grid; place-items: center; background: rgba(0, 0, 0, 0.42); }
.k-dialog { width: min(430px, calc(100vw - 32px)); max-height: calc(100vh - 64px); overflow: auto; display: flex; flex-direction: column; gap: 12px; padding: 16px; border: 1px solid var(--k-border); border-radius: 12px; background: var(--k-card); color: var(--k-text); box-shadow: 0 18px 48px rgba(0, 0, 0, 0.3); }
.k-dialog__head { display: flex; align-items: center; justify-content: space-between; cursor: move; user-select: none; touch-action: none; }
.k-dialog__head b { font-size: 14px; }
.k-dialog__x { border: 0; background: transparent; color: var(--k-muted); font-size: 18px; cursor: pointer; line-height: 1; }
.k-field { display: flex; flex-direction: column; gap: 5px; }
.k-dialog__path { gap: 6px; }
.k-dialog__grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.k-dialog__cell { display: flex; flex-direction: column; gap: 4px; }
.k-dialog__check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.k-dialog__check input { accent-color: var(--k-accent); }
.k-dialog__hint { margin: -6px 0 0; font-size: 10px; word-break: break-all; }
.k-dialog__tool-hint { align-items: flex-start; gap: 10px; }
.k-dialog__tool-hint .k-dialog__hint { flex: 1; margin: 0; }
.k-dialog__tool-download { flex: 0 0 auto; white-space: nowrap; }
.k-dialog__tool { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 10px; border: 1px solid var(--k-border); border-radius: 8px; background: var(--k-card-2); }
.k-dialog__tool b { font-size: 12px; }
.k-dialog__foot { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 2px; }
.k-dialog__save { width: 100%; }
</style>
