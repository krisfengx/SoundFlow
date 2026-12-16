// 逐字时间轴与逐字渲染的共享内核类型。
// 打轴内核（timing.ts）与渲染引擎（render.ts）只依赖这里，互不反向引用。

export type WipeMode = 'sweep' | 'instant' | 'none'

export interface KChar {
  char: string
  start: number
  end: number
  /** 假名/拼音注音，渲染时画在字上方 */
  ruby?: string
  /** 演唱者角色 id，对应 KRole.id */
  role?: string
  /** 停顿/共享块标记：pause 不参与走字推进 */
  pause?: boolean
  /** 导唱符标识（SVG/位图 key） */
  guide?: string
  /** 字符内部检查点（毫秒，不含 start/end），参考项目 Character.timestamps 的中间点 */
  checkpoints?: number[]
  /** 句尾标记：该字是句子结尾 */
  sentenceEnd?: boolean
  /** 与下一个字连成一个词（参考项目 word join） */
  wordJoin?: boolean
  /** 待补导唱符标记 */
  needsGuide?: boolean
}

export interface KLine {
  id: string
  chars: KChar[]
  start: number
  end: number
  /** 分页序号，从 1 开始 */
  page: number
  /** 行位：0=主行 T1，1=副行 T2 */
  row: number
  translation?: string
  effect?: string
}

export interface KRole {
  id: string
  name: string
  /** 唱过后颜色（CSS 颜色） */
  color: string
  /** 未唱颜色 */
  beforeColor?: string
  /** 演唱者管理页：分组与启用状态 */
  group?: string
  enabled?: boolean
  /** 描边色 */
  outline?: string
  /** 注音色 */
  rubyColor?: string
}

export interface KTrack {
  id: string
  name: string
  language?: string
  lines: KLine[]
  roles: KRole[]
}

export interface KStyle {
  fontFamily: string
  fontSize: number
  fontWeight: number
  primary: string
  secondary: string
  outline: string
  outlineWidth: number
  /** 发光层数 0-3 */
  glow: number
  /** 渐变填充（起止色），优先于 primary */
  gradient?: [string, string]
  /** 图片填充 data URL */
  fillImage?: string
  /** 二重描边：外粗内细两层，默认开启 */
  doubleOutline?: boolean
  /** 内描边颜色；留空由外描边与唱后色混合得到 */
  outlineInner?: string
  vertical: boolean
  rtl: boolean
  wipe: WipeMode
  rubyFontSize: number
  rubyColor?: string
  /** 下句预显 */
  nextPreview: boolean
  /** 按 line.page 分页显示；false 表示全部字符合并在单页 */
  pagination?: boolean
  /** 分页底色，null 表示透明 */
  background?: string | null
  /** 轻量粒子特效，默认关闭 */
  particles?: boolean
  /** 标题/逐行特效，默认 none；只对 effect=title 的行生效 */
  titleEffect?: 'none' | 'rise' | 'fade' | 'sparkle'
  /** 自定义导唱符 SVG data URL；对带 guide 标记的字符生效 */
  guideSvg?: string
}

export interface KBackground {
  type: 'color' | 'image' | 'video' | 'sequence' | 'none'
  value: string
}

export interface KFrame {
  timeMs: number
  track: KTrack
  style: KStyle
  background: KBackground
  width: number
  height: number
}

export const DEFAULT_STYLE: KStyle = {
  fontFamily: '"Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
  fontSize: 72,
  fontWeight: 700,
  primary: '#ffffff',
  secondary: '#8c8c96',
  outline: '#000000',
  outlineWidth: 3,
  glow: 0,
  doubleOutline: true,
  outlineInner: '',
  vertical: false,
  rtl: false,
  wipe: 'sweep',
  rubyFontSize: 24,
  rubyColor: '#ffd966',
  nextPreview: true,
  pagination: true,
  background: null,
  guideSvg: '',
}

export const DEFAULT_ROLES: KRole[] = [
  { id: 'T1', name: '主唱', color: '#ffffff', beforeColor: '#8c8c96', outline: '#000000' },
  { id: 'T2', name: '和声', color: '#ff8fb1', beforeColor: '#9a6075', outline: '#000000' },
]

/** 工程级时间线设置：字幕页导出参数与渲染尺寸都从这里恢复。 */
export interface KTimelineSettings {
  fps: number
  width: number
  height: number
  /** 可选：循环播放、前后留白（毫秒） */
  loop?: boolean
  leadInMs?: number
  leadOutMs?: number
}

/** .yurika 工程载荷：逐字时间轴 + 样式 + 背景 + 角色 + 时间线设置。 */
export interface KaraokeProject {
  version: number
  name: string
  track: KTrack
  style: KStyle
  background: KBackground
  roles: KRole[]
  timeline: KTimelineSettings
  /** 由持久化层写入，仅作展示用 */
  updatedAt?: string
}

export interface KaraokeValidation {
  valid: boolean
  errors: string[]
}

/** N3 .n3proj 基础解析结果；complete=false 表示仅覆盖通用结构。 */
export interface N3ImportResult {
  project: KaraokeProject | null
  complete: boolean
  warnings: string[]
}
