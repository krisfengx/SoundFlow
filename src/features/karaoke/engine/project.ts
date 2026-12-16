// 卡拉OK工程模型：.yurika 纯函数序列化/校验 + worker 调用封装。
// 文件落盘由后台 worker 的 karaoke_project_save/load/list 完成，
// 前端不直接碰文件系统，也不需要 GUI 才能单测。
import { startKaraokeTask } from '../api.ts'
import type { ExportEncoder } from './exportOptions.ts'
import { normalizeTrack, parseLrc, parseNicokara } from './timing.ts'
import {
  DEFAULT_STYLE,
  type KBackground,
  type KaraokeProject,
  type KaraokeValidation,
  type KRole,
  type KStyle,
  type KTimelineSettings,
  type KTrack,
  type N3ImportResult,
} from './types.ts'

export const PROJECT_VERSION = 1
export const DEFAULT_TIMELINE: KTimelineSettings = { fps: 60, width: 1920, height: 1080 }
const BACKGROUND_TYPES: KBackground['type'][] = ['color', 'image', 'video', 'sequence', 'none']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function asText(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function finite(value: unknown, fallback: number, positive = false): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || (positive && parsed <= 0)) return fallback
  return parsed
}

function normalizeName(value: unknown, fallback = '未命名工程'): string {
  const cleaned = asText(value).replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().slice(0, 120)
  return cleaned || fallback
}

function asStyle(value: unknown): KStyle {
  const raw = isRecord(value) ? value : {}
  const gradient = Array.isArray(raw.gradient) && raw.gradient.length === 2
    ? [asText(raw.gradient[0]), asText(raw.gradient[1])] as [string, string]
    : undefined
  const titleEffect = raw.titleEffect
  return {
    ...DEFAULT_STYLE,
    ...raw,
    fontFamily: asText(raw.fontFamily, DEFAULT_STYLE.fontFamily),
    fontSize: finite(raw.fontSize, DEFAULT_STYLE.fontSize, true),
    fontWeight: finite(raw.fontWeight, DEFAULT_STYLE.fontWeight),
    outlineWidth: finite(raw.outlineWidth, DEFAULT_STYLE.outlineWidth),
    glow: Math.max(0, Math.min(3, Math.round(finite(raw.glow, 0)))),
    rubyFontSize: finite(raw.rubyFontSize, DEFAULT_STYLE.rubyFontSize, true),
    vertical: Boolean(raw.vertical ?? DEFAULT_STYLE.vertical),
    rtl: Boolean(raw.rtl ?? DEFAULT_STYLE.rtl),
    wipe: raw.wipe === 'instant' || raw.wipe === 'none' ? raw.wipe : 'sweep',
    nextPreview: Boolean(raw.nextPreview ?? DEFAULT_STYLE.nextPreview),
    ...(gradient ? { gradient } : { gradient: undefined }),
    fillImage: asText(raw.fillImage),
    doubleOutline: Boolean(raw.doubleOutline ?? true),
    outlineInner: asText(raw.outlineInner),
    pagination: Boolean(raw.pagination ?? true),
    guideSvg: asText(raw.guideSvg),
    particles: Boolean(raw.particles ?? DEFAULT_STYLE.particles),
    titleEffect: titleEffect === 'rise' || titleEffect === 'fade' || titleEffect === 'sparkle'
      ? titleEffect
      : 'none',
    background: raw.background === null || raw.background === undefined
      ? null
      : asText(raw.background),
  } as KStyle
}

function asBackground(value: unknown): KBackground {
  if (!isRecord(value)) return { type: 'none', value: '' }
  const type = asText(value.type) as KBackground['type']
  return BACKGROUND_TYPES.includes(type)
    ? { type, value: asText(value.value) }
    : { type: 'none', value: '' }
}

function asTimeline(value: unknown): KTimelineSettings {
  const raw = isRecord(value) ? value : {}
  return {
    fps: finite(raw.fps, DEFAULT_TIMELINE.fps, true),
    width: Math.round(finite(raw.width, DEFAULT_TIMELINE.width, true)),
    height: Math.round(finite(raw.height, DEFAULT_TIMELINE.height, true)),
    ...(raw.loop !== undefined ? { loop: Boolean(raw.loop) } : {}),
    ...(raw.leadInMs !== undefined ? { leadInMs: finite(raw.leadInMs, 0) } : {}),
    ...(raw.leadOutMs !== undefined ? { leadOutMs: finite(raw.leadOutMs, 0) } : {}),
  }
}

function asRoles(value: unknown, fallback: KRole[]): KRole[] {
  if (!Array.isArray(value)) return clone(fallback)
  const roles = value.filter(isRecord).map((role, index) => ({
    id: asText(role.id, `T${index + 1}`),
    name: asText(role.name, `角色${index + 1}`),
    color: asText(role.color, '#ffffff'),
    ...(role.beforeColor !== undefined ? { beforeColor: asText(role.beforeColor) } : {}),
    ...(role.outline !== undefined ? { outline: asText(role.outline) } : {}),
    ...(role.rubyColor !== undefined ? { rubyColor: asText(role.rubyColor) } : {}),
  }))
  return roles.length ? roles : clone(fallback)
}

/** 由界面当前状态构造完整工程载荷；不读写文件，可安全单测。 */
export function buildProjectPayload(
  track: KTrack,
  style: KStyle,
  background: KBackground,
  name: string,
  timeline?: Partial<KTimelineSettings>,
): KaraokeProject {
  const normalized = normalizeTrack(track)
  return {
    version: PROJECT_VERSION,
    name: normalizeName(name, normalized.name || '未命名工程'),
    track: normalized,
    style: asStyle(style),
    background: asBackground(background),
    roles: asRoles(normalized.roles, []),
    timeline: asTimeline({ ...DEFAULT_TIMELINE, ...(timeline ?? {}) }),
  }
}

/** 校验工程载荷，返回全部错误而不是在第一个错误处抛异常。 */
export function validateProject(value: unknown): KaraokeValidation {
  const errors: string[] = []
  if (!isRecord(value)) return { valid: false, errors: ['工程必须是对象'] }
  if (value.version !== PROJECT_VERSION) errors.push(`不支持的工程版本：${String(value.version)}`)
  if (typeof value.name !== 'string' || !value.name.trim()) errors.push('工程 name 不能为空')
  if (!isRecord(value.track)) {
    errors.push('缺少 track')
  } else {
    const track = value.track
    if (typeof track.id !== 'string' || !track.id) errors.push('track.id 不能为空')
    if (!Array.isArray(track.lines)) errors.push('track.lines 必须是数组')
    else track.lines.forEach((line, index) => {
      if (!isRecord(line)) return errors.push(`track.lines[${index}] 必须是对象`)
      if (typeof line.id !== 'string' || !line.id) errors.push(`track.lines[${index}].id 不能为空`)
      if (!Array.isArray(line.chars)) errors.push(`track.lines[${index}].chars 必须是数组`)
      else line.chars.forEach((char, charIndex) => {
        if (!isRecord(char) || typeof char.char !== 'string') {
          errors.push(`chars[${charIndex}] 缺少文本`)
          return
        }
        if (!Number.isFinite(char.start) || !Number.isFinite(char.end)) {
          errors.push(`chars[${charIndex}] 时间必须是有限数字`)
        }
      })
    })
    if (!Array.isArray(track.roles)) errors.push('track.roles 必须是数组')
  }
  if (!isRecord(value.style)) errors.push('缺少 style')
  else {
    if (typeof value.style.fontFamily !== 'string') errors.push('style.fontFamily 必须是字符串')
    if (!Number.isFinite(value.style.fontSize)) errors.push('style.fontSize 必须是数字')
  }
  if (!isRecord(value.background)) errors.push('缺少 background')
  else {
    if (!BACKGROUND_TYPES.includes(value.background.type as KBackground['type'])) {
      errors.push('background.type 无效')
    }
    if (typeof value.background.value !== 'string') errors.push('background.value 必须是字符串')
  }
  if (!Array.isArray(value.roles)) errors.push('roles 必须是数组')
  if (!isRecord(value.timeline)) errors.push('缺少 timeline')
  else {
    for (const key of ['fps', 'width', 'height'] as const) {
      if (!Number.isFinite(value.timeline[key]) || Number(value.timeline[key]) <= 0) {
        errors.push(`timeline.${key} 必须是正数`)
      }
    }
  }
  return { valid: errors.length === 0, errors }
}

/** 稳定可读的 .yurika 文本；非法工程不会被静默写盘。 */
export function serializeProject(project: KaraokeProject): string {
  const check = validateProject(project)
  if (!check.valid) throw new Error(`工程校验失败：${check.errors.join('；')}`)
  return JSON.stringify(project, null, 2)
}

export function deserializeProject(text: string): KaraokeProject {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new Error(`.yurika 不是合法 JSON：${String(error)}`)
  }
  const check = validateProject(raw)
  if (!check.valid) throw new Error(`工程校验失败：${check.errors.join('；')}`)
  const project = raw as KaraokeProject
  return {
    ...project,
    track: normalizeTrack(project.track),
    style: asStyle(project.style),
    background: asBackground(project.background),
    roles: asRoles(project.roles, project.track.roles),
    timeline: asTimeline(project.timeline),
  }
}

/** Nicokara 逐字 LRC 导入：复用 timing.ts 的既有解析器。 */
export function importNicokaraProject(
  text: string,
  name?: string,
  style?: KStyle,
  background?: KBackground,
  timeline?: Partial<KTimelineSettings>,
): KaraokeProject {
  const track = parseNicokara(String(text ?? ''))
  return buildProjectPayload(track, style ?? DEFAULT_STYLE, background ?? { type: 'none', value: '' },
    name ?? track.name, timeline)
}

/** .sug 兼容壳：JSON 载荷 + 明确标记，不伪装成原版 SUG 二进制工程。 */
export function serializeSugProject(project: KaraokeProject): string {
  const check = validateProject(project)
  if (!check.valid) throw new Error(`工程校验失败：${check.errors.join('；')}`)
  return JSON.stringify({
    format: 'soundflow-sug-json',
    version: PROJECT_VERSION,
    note: 'SoundFlow .sug JSON 兼容壳；不是原版 SUG 二进制工程。',
    name: project.name,
    style: project.style,
    background: project.background,
    roles: project.roles,
    timeline: project.timeline,
    lines: project.track.lines.map(line => ({
      id: line.id,
      start: line.start,
      end: line.end,
      page: line.page,
      row: line.row,
      chars: line.chars.map(char => ({ ...char })),
      ...(line.translation !== undefined ? { translation: line.translation } : {}),
    })),
  }, null, 2)
}

export function parseSugProject(text: string): KaraokeProject | null {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>
    if (raw.format !== 'soundflow-sug-json') return null
    return buildProjectPayload(
      normalizeTrack({ id: 'track', name: raw.name, lines: raw.lines, roles: raw.roles }),
      asStyle(raw.style),
      asBackground(raw.background),
      asText(raw.name, '导入的 SUG 工程'),
      asTimeline(raw.timeline),
    )
  } catch {
    return null
  }
}

/** N3 .n3proj 基础结构解析：只认通用 JSON/纯文本时间轴，不覆盖字体模板与特效。 */
export function parseN3Project(text: string): N3ImportResult {
  const warnings = ['N3 .n3proj 仅做基础结构解析：未覆盖字体模板、特效与二进制段落']
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    const track = parseLrc(String(text ?? ''))
    if (!track.lines.length) return { project: null, complete: false, warnings: [...warnings, '未识别到行时间轴'] }
    return {
      project: buildProjectPayload(track, DEFAULT_STYLE, { type: 'none', value: '' }, track.name),
      complete: false,
      warnings,
    }
  }
  if (!isRecord(raw)) return { project: null, complete: false, warnings: [...warnings, '.n3proj 根节点必须是对象'] }
  const candidate = isRecord(raw.track) ? raw.track : raw
  const lines = candidate.lines ?? raw.lines ?? raw.subtitles
  if (!Array.isArray(lines)) {
    return { project: null, complete: false, warnings: [...warnings, '未找到 lines/subtitles 时间轴'] }
  }
  const track = normalizeTrack({
    id: asText(candidate.id, 'n3-track'),
    name: asText(raw.name ?? candidate.name, 'N3 导入工程'),
    lines,
    roles: candidate.roles ?? raw.roles,
  })
  return {
    project: buildProjectPayload(
      track,
      asStyle(raw.style ?? candidate.style),
      asBackground(raw.background ?? candidate.background),
      asText(raw.name, track.name),
      asTimeline(raw.timeline ?? raw.video),
    ),
    complete: false,
    warnings,
  }
}

// ---- 工程导入 UI 共用：格式识别 / 逐字角色保护 / 样式预设 -------------------

export type KaraokeProjectFormat = 'yurika' | 'sug' | 'lrc' | 'n3proj'
export type KaraokeCodec = 'h264' | 'h265'

export interface ParsedProjectImport {
  project: KaraokeProject
  format: KaraokeProjectFormat
  warnings: string[]
}

/** 兼容旧 subtitle_export 的编码器名映射；UI 与测试共用同一份表。 */
export const FFMPEG_ENCODERS: Record<KaraokeCodec, Record<ExportEncoder, string>> = {
  h264: {
    cpu: 'libx264', auto: 'libx264', nvenc: 'h264_nvenc',
    qsv: 'h264_qsv', amf: 'h264_amf', videotoolbox: 'h264_videotoolbox',
  },
  h265: {
    cpu: 'libx265', auto: 'libx265', nvenc: 'hevc_nvenc',
    qsv: 'hevc_qsv', amf: 'hevc_amf', videotoolbox: 'hevc_videotoolbox',
  },
}

export function ffmpegEncoderFor(codec: KaraokeCodec, encoder: ExportEncoder): string {
  return FFMPEG_ENCODERS[codec === 'h265' ? 'h265' : 'h264'][encoder] ?? FFMPEG_ENCODERS.h264.cpu
}

function baseName(fileName: string): string {
  return String(fileName ?? '').split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '').trim() || ''
}

function lrcTitle(text: string): string {
  return /\[ti:\s*([^\]]+)\]/i.exec(String(text ?? ''))?.[1]?.trim() || ''
}

/**
 * 按扩展名解析四种工程；内容嗅探只作为容错，不把未知格式伪装成受支持格式。
 * 返回 warnings 供导入对话框逐条展示，不在这里写 store 或落盘。
 */
export function parseProjectFile(fileName: string, text: string): ParsedProjectImport {
  const name = String(fileName ?? '').trim()
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''
  const source = String(text ?? '')
  if (ext === 'yurika') {
    return { project: deserializeProject(source), format: 'yurika', warnings: [] }
  }
  if (ext === 'sug') {
    const project = parseSugProject(source)
    if (!project) throw new Error('无法识别的 .sug：仅支持 SoundFlow JSON 兼容壳，不是原版 SUG 二进制工程')
    return {
      project,
      format: 'sug',
      warnings: ['已按 SoundFlow .sug JSON 兼容壳解析；原版 SUG 二进制特效未覆盖'],
    }
  }
  if (ext === 'lrc') {
    const project = importNicokaraProject(source, lrcTitle(source) || baseName(name) || undefined)
    if (!project.track.lines.length) throw new Error('.lrc 中没有可识别的时间轴行')
    return {
      project,
      format: 'lrc',
      warnings: ['已按 Nicokara 逐字 LRC 解析；[T1]/[v1] 角色与 @ruby 注音标记已保留'],
    }
  }
  if (ext === 'n3proj') {
    const result = parseN3Project(source)
    if (!result.project) throw new Error(`.n3proj 解析失败：${result.warnings.join('；')}`)
    return { project: result.project, format: 'n3proj', warnings: [...result.warnings] }
  }
  // 用户可能把文件重命名或后缀大小写混乱：只在内容特征明确时兜底识别。
  const sniffedRaw = parseSafe(source)
  const sniffed: Record<string, unknown> = isRecord(sniffedRaw) ? sniffedRaw : {}
  if (sniffed.format === 'soundflow-sug-json') {
    const project = parseSugProject(source)
    if (project) return { project, format: 'sug', warnings: ['扩展名未识别，已按 .sug JSON 兼容壳解析'] }
  }
  if (sniffed.version === PROJECT_VERSION && isRecord(sniffed.track)) {
    return { project: deserializeProject(source), format: 'yurika', warnings: ['扩展名未识别，已按 .yurika 工程解析'] }
  }
  if (/\[\d{1,3}:\d{1,2}[.:]\d{1,3}\]/.test(source)) {
    const project = importNicokaraProject(source, lrcTitle(source) || baseName(name) || undefined)
    return { project, format: 'lrc', warnings: ['扩展名未识别，已按 Nicokara 逐字 LRC 解析'] }
  }
  throw new Error('不支持的工程格式：请选择 .yurika / .sug / .lrc / .n3proj')
}

/** JSON 解析的安全包装；无法解析时返回 null，供格式嗅探复用。 */
function parseSafe(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

/**
 * 导入工程时保留用户已分配的逐字角色：按行 id + 字序匹配，已有 role 优先。
 * 只改写时间轴副本，不修改传入对象；未匹配的行保持导入结果。
 */
export function preserveAssignedRoles(current: KTrack | null | undefined, imported: KTrack): KTrack {
  const next = normalizeTrack(imported)
  if (!current?.lines?.length) return next
  const byId = new Map(current.lines.map(line => [line.id, line]))
  for (const line of next.lines) {
    const previous = byId.get(line.id)
    if (!previous) continue
    line.chars.forEach((char, index) => {
      const assigned = previous.chars[index]?.role
      if (assigned) char.role = assigned
    })
  }
  return next
}

export const STYLE_PRESETS_KEY = 'soundflow:karaoke:style-presets'

export interface StylePreset {
  id: string
  name: string
  style: KStyle
  builtin?: boolean
}

export const DEFAULT_STYLE_PRESETS: StylePreset[] = [
  { id: 'default', name: '全局默认', style: { ...DEFAULT_STYLE }, builtin: true },
  { id: 'lead', name: '主唱样式', style: { ...DEFAULT_STYLE, glow: 1, outlineWidth: 4 }, builtin: true },
  { id: 'harmony', name: '和声样式', style: { ...DEFAULT_STYLE, primary: '#ff8fb1', glow: 0 }, builtin: true },
  { id: 'ruby', name: '注音样式', style: { ...DEFAULT_STYLE, rubyFontSize: 36, rubyColor: '#ffd1e0' }, builtin: true },
]

function cloneStyle(style: KStyle): KStyle {
  return {
    ...style,
    ...(Array.isArray(style.gradient) ? { gradient: [...style.gradient] as [string, string] } : {}),
  }
}

function clonePresets(presets: StylePreset[]): StylePreset[] {
  return presets.map(item => ({ ...item, style: cloneStyle(item.style) }))
}

export function cloneDefaultPresets(): StylePreset[] {
  return clonePresets(DEFAULT_STYLE_PRESETS)
}

/** 从 localStorage 原始字符串恢复预设；任何异常都回退到内置预设，不丢界面。 */
export function parseStylePresets(raw: string | null | undefined): StylePreset[] {
  if (!raw) return cloneDefaultPresets()
  try {
    const value = JSON.parse(raw) as unknown
    if (!Array.isArray(value)) return cloneDefaultPresets()
    const seen = new Set<string>()
    const presets = value.flatMap((item): StylePreset[] => {
      if (!isRecord(item)) return []
      const id = asText(item.id).trim()
      const name = asText(item.name).trim()
      if (!id || !name || seen.has(id)) return []
      seen.add(id)
      return [{
        id,
        name: name.slice(0, 40),
        style: asStyle(item.style),
        ...(item.builtin === true ? { builtin: true } : {}),
      }]
    })
    return presets.length ? presets : cloneDefaultPresets()
  } catch {
    return cloneDefaultPresets()
  }
}

export function serializeStylePresets(presets: StylePreset[]): string {
  return JSON.stringify(clonePresets(presets))
}

function uniquePresetId(presets: StylePreset[], base: string): string {
  const ids = new Set(presets.map(item => item.id))
  if (!ids.has(base)) return base
  let serial = 2
  while (ids.has(`${base}-${serial}`)) serial += 1
  return `${base}-${serial}`
}

/** 保存当前样式为新预设（传 id 时覆盖同名项）；内置预设不会被覆盖。 */
export function saveStylePreset(
  presets: StylePreset[],
  style: KStyle,
  name: string,
  id?: string,
): StylePreset[] {
  const clean = String(name ?? '').trim().slice(0, 40)
  if (!clean) return clonePresets(presets)
  const target = id ? presets.find(item => item.id === id) : undefined
  if (id && (!target || target.builtin)) return clonePresets(presets)
  if (target) {
    return clonePresets(presets.map(item => item.id === id ? { ...item, name: clean, style: cloneStyle(style) } : item))
  }
  const created: StylePreset = {
    id: uniquePresetId(presets, `preset-${Date.now().toString(36)}`),
    name: clean,
    style: cloneStyle(style),
  }
  return clonePresets([...presets, created])
}

export function renameStylePreset(presets: StylePreset[], id: string, name: string): StylePreset[] {
  const clean = String(name ?? '').trim().slice(0, 40)
  if (!clean || !presets.some(item => item.id === id)) return clonePresets(presets)
  return clonePresets(presets.map(item => item.id === id ? { ...item, name: clean } : item))
}

export function duplicateStylePreset(presets: StylePreset[], id: string): { presets: StylePreset[]; copy: StylePreset | null } {
  const source = presets.find(item => item.id === id)
  if (!source) return { presets: clonePresets(presets), copy: null }
  const copy: StylePreset = {
    id: uniquePresetId(presets, `${source.id}-copy`),
    name: `${source.name} 副本`.slice(0, 40),
    style: cloneStyle(source.style),
  }
  return { presets: clonePresets([...presets, copy]), copy }
}

/** 内置预设不可删除；删除自定义预设只改预设列表，不触碰任何逐字角色。 */
export function deleteStylePreset(presets: StylePreset[], id: string): StylePreset[] {
  const target = presets.find(item => item.id === id)
  if (!target || target.builtin) return clonePresets(presets)
  return clonePresets(presets.filter(item => item.id !== id))
}

export function findStylePreset(presets: StylePreset[], nameOrId: string): StylePreset | undefined {
  return presets.find(item => item.id === nameOrId || item.name === nameOrId)
}

export function applyStylePreset(style: KStyle, preset: StylePreset | undefined): KStyle {
  return preset ? cloneStyle(preset.style) : cloneStyle(style)
}

// ---- worker 调用封装 -------------------------------------------------------

export type ProjectTransport = (
  action: string,
  payload: Record<string, unknown>,
) => Promise<Record<string, unknown>>

/** 默认通道：startKaraokeTask 的 task_done / error 事件。测试可注入 mock transport。 */
const defaultTransport: ProjectTransport = (action, payload) => new Promise((resolve, reject) => {
  let task: { stop: () => void } | null = null
  let settled = false
  const finish = (callback: (value: Record<string, unknown>) => void, value: Record<string, unknown>) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    task?.stop()
    callback(value)
  }
  const fail = (error: unknown) => finish(() => reject(error), {})
  const timer = setTimeout(() => fail(new Error(`工程操作 ${action} 超时`)), 30000)
  startKaraokeTask(action, payload, event => {
    if (event.type === 'task_done') finish(resolve, event.payload ?? {})
    else if (event.type === 'error') {
      fail(new Error(String(event.payload?.message ?? event.payload?.error ?? '工程操作失败')))
    }
  }).then(handle => {
    task = handle
    if (settled) handle.stop()
  }, fail)
})

export interface SaveProjectOptions {
  transport?: ProjectTransport
  /** 手动保存可留备份；自动保存默认不留，避免刷屏 */
  backup?: boolean
}

export async function saveKaraokeProject(
  project: KaraokeProject,
  options: SaveProjectOptions = {},
): Promise<{ path: string; project: KaraokeProject }> {
  const check = validateProject(project)
  if (!check.valid) throw new Error(`工程校验失败：${check.errors.join('；')}`)
  const result = await (options.transport ?? defaultTransport)('karaoke_project_save', {
    name: project.name,
    project: serializeProject(project),
    backup: options.backup ?? true,
  })
  return { path: asText(result.path), project }
}

export async function loadKaraokeProject(
  nameOrPath: string,
  transport: ProjectTransport = defaultTransport,
): Promise<KaraokeProject> {
  const key = String(nameOrPath ?? '').trim()
  if (!key) throw new Error('工程名不能为空')
  const payload = key.toLowerCase().endsWith('.yurika') ? { path: key } : { name: key }
  const result = await transport('karaoke_project_load', payload)
  const raw = result.project ?? result
  if (typeof raw === 'string') return deserializeProject(raw)
  const check = validateProject(raw)
  if (!check.valid) throw new Error(`载入的工程校验失败：${check.errors.join('；')}`)
  return deserializeProject(JSON.stringify(raw))
}

export interface ProjectListItem {
  name: string
  path: string
  file: string
  size?: number
  mtime?: number
  valid: boolean
}

export async function listKaraokeProjects(
  transport: ProjectTransport = defaultTransport,
): Promise<ProjectListItem[]> {
  const result = await transport('karaoke_project_list', {})
  const projects = Array.isArray(result.projects)
    ? result.projects
    : Array.isArray(result.results) ? result.results : []
  return projects.filter(isRecord).map(item => ({
    name: asText(item.name),
    path: asText(item.path),
    file: asText(item.file),
    ...(typeof item.size === 'number' ? { size: item.size } : {}),
    ...(typeof item.mtime === 'number' ? { mtime: item.mtime } : {}),
    valid: Boolean(item.valid),
  }))
}

/** 防抖 + 定时兜底的自动保存；失败只回调 onError，不阻断编辑。 */
export function createProjectAutosaver(options: {
  getProject: () => KaraokeProject | null | undefined
  save: (project: KaraokeProject) => Promise<unknown>
  onError?: (error: unknown) => void
  debounceMs?: number
  intervalMs?: number
}): { schedule: () => void; flush: () => Promise<boolean>; stop: () => void } {
  const debounceMs = Math.max(0, options.debounceMs ?? 1500)
  const intervalMs = Math.max(1000, options.intervalMs ?? 30000)
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let intervalTimer: ReturnType<typeof setInterval> | null = null
  let inFlight: Promise<boolean> | null = null

  const flush = (): Promise<boolean> => {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (inFlight) return inFlight
    const project = options.getProject()
    if (!project) return Promise.resolve(false)
    inFlight = Promise.resolve()
      .then(() => options.save(project))
      .then(() => true)
      .catch(error => {
        options.onError?.(error)
        return false
      })
      .finally(() => { inFlight = null })
    return inFlight
  }

  const schedule = () => {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void flush()
    }, debounceMs)
  }

  intervalTimer = setInterval(schedule, intervalMs)
  return {
    schedule,
    flush,
    stop: () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = null
      if (intervalTimer) clearInterval(intervalTimer)
      intervalTimer = null
    },
  }
}
