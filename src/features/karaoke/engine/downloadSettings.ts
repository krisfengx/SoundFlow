// 下载设置：并发 / 超时 / 重试 / aria2c 开关。纯函数 + localStorage，便于单测。
// 与 worker `download_start` 的 payload 字段一一对应（concurrency / timeoutSec / retries / useAria2c）。

export interface DownloadSettings {
  /** 并发下载数（同时进行的任务上限） */
  concurrency: number
  /** 单连接超时（秒） */
  timeoutSec: number
  /** 失败重试次数 */
  retries: number
  /** B 站使用 aria2c 多连接下载 */
  useAria2c: boolean
}

export const DOWNLOAD_SETTINGS_KEY = 'soundflow:karaoke:downloadSettings'

export const DEFAULT_DOWNLOAD_SETTINGS: DownloadSettings = {
  concurrency: 3,
  timeoutSec: 10,
  retries: 3,
  useAria2c: true,
}

function clampInt(value: unknown, fallback: number, low: number, high: number): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(high, Math.max(low, Math.round(parsed)))
}

/** 任意输入 → 合法设置；越界数值夹到区间内，未知字段回落到默认值。 */
export function normalizeDownloadSettings(raw: unknown): DownloadSettings {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Partial<DownloadSettings>
  return {
    concurrency: clampInt(source.concurrency, DEFAULT_DOWNLOAD_SETTINGS.concurrency, 1, 8),
    timeoutSec: clampInt(source.timeoutSec, DEFAULT_DOWNLOAD_SETTINGS.timeoutSec, 1, 120),
    retries: clampInt(source.retries, DEFAULT_DOWNLOAD_SETTINGS.retries, 1, 20),
    useAria2c: typeof source.useAria2c === 'boolean' ? source.useAria2c : DEFAULT_DOWNLOAD_SETTINGS.useAria2c,
  }
}

export function readDownloadSettings(storage: Storage | null = typeof localStorage === 'undefined' ? null : localStorage): DownloadSettings {
  try {
    const raw = storage?.getItem(DOWNLOAD_SETTINGS_KEY)
    return raw ? normalizeDownloadSettings(JSON.parse(raw)) : { ...DEFAULT_DOWNLOAD_SETTINGS }
  } catch {
    return { ...DEFAULT_DOWNLOAD_SETTINGS }
  }
}

export function writeDownloadSettings(settings: DownloadSettings, storage: Storage | null = typeof localStorage === 'undefined' ? null : localStorage): void {
  try {
    storage?.setItem(DOWNLOAD_SETTINGS_KEY, JSON.stringify(normalizeDownloadSettings(settings)))
  } catch { /* 隐私模式或配额不足时只保留内存值 */ }
}

/** 交给 worker 的下载参数（与界面字段同名，避免两边漂移）。 */
export function downloadPayload(settings: DownloadSettings): Record<string, unknown> {
  const normalized = normalizeDownloadSettings(settings)
  return {
    concurrency: normalized.concurrency,
    timeoutSec: normalized.timeoutSec,
    retries: normalized.retries,
    useAria2c: normalized.useAria2c,
  }
}

export const CONCURRENCY_OPTIONS = [1, 2, 3, 4, 5, 6, 8]
export const TIMEOUT_OPTIONS = [5, 10, 15, 20, 30, 60]
export const RETRY_OPTIONS = [1, 2, 3, 5, 10]
