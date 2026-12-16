// 工作台的六步交接状态。所有步骤只通过这里传递产物，
// 与参考软件的「上一步产物一键交给下一步」语义一致。
import { reactive } from 'vue'
import { DEFAULT_STYLE, type KBackground, type KStyle, type KTrack } from './engine/types.ts'

export interface KAsset {
  path: string
  name: string
  durationMs?: number
  size?: number
}

export interface KLogLine {
  time: string
  level: 'info' | 'ok' | 'error'
  text: string
}

export interface KToast {
  id: number
  title: string
  message: string
}

export interface KLyrics {
  name: string
  text: string
  format: string
  source?: string
}

function stamp(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false })
}

let nextToastId = 1

export const karaokeStore = reactive({
  step: 0,
  video: null as KAsset | null,
  audio: null as KAsset | null,
  vocals: null as KAsset | null,
  instrumental: [] as KAsset[],
  lyrics: null as KLyrics | null,
  timing: null as KAsset | null,
  /** 逐字时间轴内核数据（打轴页与字幕渲染页共享） */
  track: null as KTrack | null,
  /** 逐字渲染样式（字幕页属性面板与预览画布共享） */
  style: { ...DEFAULT_STYLE } as KStyle,
  background: { type: 'none' as const, value: '' } as KBackground,
  subtitleVideo: null as KAsset | null,
  logs: [] as KLogLine[],
  /** 参考项目的顶部成功提示条（标题 + 明细，可手动关闭）。 */
  toasts: [] as KToast[],

  notify(title: string, message: string) {
    const id = nextToastId++
    this.toasts.push({ id, title, message })
    window.setTimeout(() => this.dismissToast(id), 8000)
  },
  dismissToast(id: number) {
    this.toasts = this.toasts.filter(toast => toast.id !== id)
  },

  setStep(index: number) {
    this.step = Math.max(0, Math.min(5, index))
  },
  handoff(key: 'video' | 'audio' | 'vocals' | 'lyrics' | 'timing' | 'track' | 'subtitleVideo', value: KAsset | KLyrics | KTrack | null) {
    ;(this as Record<string, unknown>)[key] = value
  },
  addInstrumental(asset: KAsset) {
    if (!this.instrumental.some(item => item.path === asset.path)) this.instrumental.push(asset)
  },
  removeInstrumental(path: string) {
    this.instrumental = this.instrumental.filter(item => item.path !== path)
  },
  log(text: string, level: KLogLine['level'] = 'info') {
    this.logs.push({ time: stamp(), level, text })
    if (this.logs.length > 400) this.logs.shift()
  },
  clearLogs() {
    this.logs = []
  },
})

export function assetFromPath(path: string): KAsset {
  const name = path.split(/[\\/]/).pop() || path
  return { path, name }
}
