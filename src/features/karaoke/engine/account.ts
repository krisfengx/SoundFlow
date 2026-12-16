// Bilibili / YouTube 账号卡片的状态映射与 worker 桥接。
// 本文件不导入 Tauri 运行时，便于 node --test 直接跑纯函数。
import type { KaraokeEvent, KaraokeTask } from '../api'

export const ACCOUNT_ACTIONS = {
  status: 'account_status',
  qrTicket: 'account_qr_ticket',
  qrPoll: 'account_qr_poll',
  logout: 'account_logout',
  youtubeImportFile: 'account_youtube_import_file',
  youtubeImportBrowser: 'account_youtube_import_browser',
  youtubeLogout: 'account_youtube_logout',
} as const

export type AccountPresence = 'unknown' | 'logged-out' | 'logged-in' | 'imported' | 'error'

export interface AccountProfilePayload {
  nickname?: string
  avatarUrl?: string
  avatarDataUrl?: string
  uid?: string
  level?: number | null
}

export interface YouTubeStatusPayload {
  status?: string
  loggedIn?: boolean
  label?: string
  message?: string
  cookiePath?: string
  platform?: string
}

export interface AccountStatusPayload {
  loggedIn?: boolean
  label?: string
  message?: string
  expiresAt?: number | null
  cookiePath?: string
  nickname?: string
  avatarUrl?: string
  verified?: boolean
  profile?: AccountProfilePayload | null
  youtube?: YouTubeStatusPayload | null
  platforms?: Record<string, AccountStatusPayload | YouTubeStatusPayload>
}

export interface QrTicketPayload {
  loginUrl?: string
  qrcodeKey?: string
  imageDataUrl?: string
}

export interface QrPollPayload {
  code?: number
  message?: string
  success?: boolean
}

export interface LogoutPayload {
  loggedOut?: boolean
}

export interface YouTubeImportPayload extends YouTubeStatusPayload {
  path?: string
}

export type StartKaraokeTask = (
  action: string,
  payload: Record<string, unknown>,
  onEvent: (event: KaraokeEvent) => void,
) => Promise<KaraokeTask>

export interface AccountBridge {
  accountStatus: () => Promise<AccountStatusPayload>
  qrTicket: () => Promise<QrTicketPayload>
  qrPoll: (qrcodeKey: string) => Promise<QrPollPayload>
  logout: () => Promise<LogoutPayload>
  youtubeImportFile: (path: string) => Promise<YouTubeImportPayload>
  youtubeImportBrowser: (browser: string) => Promise<YouTubeImportPayload>
  youtubeLogout: () => Promise<LogoutPayload>
}

export function statusFromPayload(payload: AccountStatusPayload | null | undefined): AccountPresence {
  if (!payload || typeof payload.loggedIn !== 'boolean') return 'error'
  return payload.loggedIn ? 'logged-in' : 'logged-out'
}

export function youtubePresence(status: string | null | undefined): AccountPresence {
  if (status === '已验证' || status === '已导入，待验证') return 'imported'
  if (status === '未登录') return 'logged-out'
  if (!status) return 'unknown'
  return 'error'
}

export function platformPresence(
  payload: AccountStatusPayload | null | undefined,
  platform: 'Bilibili' | 'YouTube',
): AccountPresence {
  if (platform === 'YouTube') return youtubePresence(payload?.youtube?.status)
  return statusFromPayload(payload)
}

export function accountLabel(payload: AccountStatusPayload | null | undefined, presence: AccountPresence): string {
  if (presence === 'logged-in') return payload?.verified === false ? '已登录（未验证）' : (payload?.label || '已登录')
  if (presence === 'imported') return payload?.label || '已导入，待验证'
  if (presence === 'logged-out') return '未登录'
  if (presence === 'error') return payload?.label || '检测失败'
  return '检测中'
}

export function accountMessage(payload: AccountStatusPayload | null | undefined, presence: AccountPresence): string {
  if (payload?.message) return payload.message
  if (presence === 'logged-in') return 'Bilibili 登录有效，下载时将使用此 Cookie'
  if (presence === 'imported') return 'Cookie 已导入，请重新解析视频以验证账号'
  if (presence === 'logged-out') return '尚未保存 Bilibili 登录信息，可扫码登录'
  if (presence === 'error') return '账号状态检测失败，请稍后重试'
  return '正在检测本地登录状态…'
}

export function youtubeLabel(payload: YouTubeStatusPayload | null | undefined, presence: AccountPresence): string {
  if (presence === 'logged-in' || presence === 'imported') return payload?.label || payload?.status || '已登录'
  return accountLabel(undefined, presence)
}

export function youtubeMessage(payload: YouTubeStatusPayload | null | undefined, presence: AccountPresence): string {
  if (payload?.message) return payload.message
  if (presence === 'logged-in') return 'YouTube Cookie 已导入（未进行在线账号验证），下载时由 yt-dlp 使用此 Cookie'
  if (presence === 'imported') return 'YouTube Cookie 已导入（未进行在线账号验证），下载时由 yt-dlp 使用此 Cookie'
  if (presence === 'logged-out') return '尚未保存 YouTube 登录 Cookie，可导入或浏览器直读'
  if (presence === 'error') return 'YouTube 账号状态检测失败'
  return '正在检测 YouTube 登录状态…'
}

export function profileAvatar(payload: AccountStatusPayload | null | undefined): string {
  const profile = payload?.profile
  return profile?.avatarDataUrl || profile?.avatarUrl || payload?.avatarUrl || ''
}

export function accountNickname(payload: AccountStatusPayload | null | undefined): string {
  return payload?.nickname || payload?.profile?.nickname || ''
}

export type QrPollPhase = 'idle' | 'waiting' | 'scanned' | 'success' | 'expired' | 'error' | 'cancelled'

export interface QrPollState {
  phase: QrPollPhase
  message: string
  code?: number
}

export const QR_CODES = {
  success: 0,
  waiting: 86101,
  scanned: 86090,
  expired: 86038,
} as const

// 参考项目：轮询间隔 1.8 秒；未知状态继续轮询，只有过期/成功/取消是终态。
export const QR_POLL_INTERVAL_MS = 1800
export const QR_LOGIN_TIMEOUT_MS = 180000

export const INITIAL_QR_STATE: QrPollState = { phase: 'idle', message: '等待二维码' }

export function qrPollFromCode(code: number, message = ''): QrPollState {
  const text = String(message || '').trim()
  if (code === QR_CODES.success) return { phase: 'success', message: text || '登录成功', code }
  if (code === QR_CODES.waiting) return { phase: 'waiting', message: text || '尚未扫码，请在手机上打开 Bilibili 扫描二维码', code }
  if (code === QR_CODES.scanned) return { phase: 'scanned', message: text || '已扫码，请在手机上确认登录', code }
  if (code === QR_CODES.expired) return { phase: 'expired', message: text || '二维码已过期，请重新扫码', code }
  // 参考项目只在 86038 停止；未知码（含 -1）继续等待，不当作失败。
  return { phase: 'waiting', message: text || '登录状态未知，继续等待扫码或确认', code }
}

export function reduceQrPoll(current: QrPollState, code: number, message = ''): QrPollState {
  if (current.phase === 'success' || current.phase === 'expired' || current.phase === 'cancelled') return current
  return qrPollFromCode(code, message)
}

export function shouldStopPolling(state: QrPollState): boolean {
  return state.phase === 'success' || state.phase === 'expired' || state.phase === 'cancelled'
}

function once<T>(
  startTask: StartKaraokeTask,
  action: string,
  payload: Record<string, unknown>,
  timeoutMs = 30000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let task: KaraokeTask | undefined
    let settled = false
    const timer = setTimeout(() => finish(reject, new Error(`${action} 超时`)), timeoutMs)
    function finish(done: (value: any) => void, value: unknown) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      task?.stop()
      done(value)
    }
    startTask(action, payload, (event) => {
      if (event.type === 'task_done') {
        finish(resolve, (event.payload ?? {}) as T)
      } else if (event.type === 'error') {
        const message = String(event.payload?.message ?? event.payload?.error ?? '')
        finish(reject, new Error(message || `${action} 失败`))
      }
    }).then((created) => {
      task = created
      if (settled) created.stop()
    }).catch((error) => finish(reject, error))
  })
}

export function createWorkerAccountBridge(startTask: StartKaraokeTask): AccountBridge {
  return {
    accountStatus: () => once<AccountStatusPayload>(startTask, ACCOUNT_ACTIONS.status, {}),
    qrTicket: () => once<QrTicketPayload>(startTask, ACCOUNT_ACTIONS.qrTicket, {}),
    qrPoll: (qrcodeKey: string) => once<QrPollPayload>(startTask, ACCOUNT_ACTIONS.qrPoll, { qrcodeKey }),
    logout: () => once<LogoutPayload>(startTask, ACCOUNT_ACTIONS.logout, {}),
    youtubeImportFile: (path: string) => once<YouTubeImportPayload>(startTask, ACCOUNT_ACTIONS.youtubeImportFile, { path }),
    youtubeImportBrowser: (browser: string) => once<YouTubeImportPayload>(startTask, ACCOUNT_ACTIONS.youtubeImportBrowser, { browser }, 90000),
    youtubeLogout: () => once<LogoutPayload>(startTask, ACCOUNT_ACTIONS.youtubeLogout, {}),
  }
}

export function qrCountdown(deadline: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000))
}
