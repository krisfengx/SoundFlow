// 波形对齐设置（命名模板 + 导出位置）的纯逻辑与本地存储。
//
// 对应参考软件 krok_helper/alignment/export_naming.py + settings_fragment.py：
// 校验只吃字符串，不碰 DOM；界面把不合法输入变成一行提示，而不是抛异常。

import {
  browserStorage,
  KARAOKE_NAME_TEMPLATE_KEY,
  readStoredString,
  writeStoredString,
  type StorageLike,
} from './exportOptions.ts'

/** 视频/音频模板默认值，与参考软件 DEFAULT_ALIGNED_*_NAME_TEMPLATE 一致。 */
export const DEFAULT_ALIGNED_VIDEO_NAME_TEMPLATE = '{video_name}_aligned'
export const DEFAULT_ALIGNED_AUDIO_NAME_TEMPLATE = '{audio_name}_aligned'

export const ALIGN_VIDEO_TEMPLATE_KEY = 'soundflow:karaoke:alignVideoTemplate'
export const ALIGN_AUDIO_TEMPLATE_KEY = 'soundflow:karaoke:alignAudioTemplate'
export const ALIGN_OUTPUT_DIR_MODE_KEY = 'soundflow:karaoke:alignOutputDirMode'
export const ALIGN_CUSTOM_DIR_KEY = 'soundflow:karaoke:alignCustomDir'

/** Windows 不允许出现在文件名里的字符（不含扩展名前的点）。 */
export const WINDOWS_INVALID_FILENAME_CHARS = '<>:"/\\|?*'

export type AlignOutputDirMode = 'source-video' | 'custom'

export interface AlignTemplateRule {
  /** 允许出现的占位符，参考软件分别限制视频只认 video_name。 */
  allowedFields: readonly string[]
  /** 用户习惯性写上的扩展名，保存时剥掉。 */
  extensions: readonly string[]
  /** 报错文案里的主语，例如「对齐后视频」。 */
  label: string
}

export const ALIGN_VIDEO_TEMPLATE_RULE: AlignTemplateRule = {
  allowedFields: ['video_name'],
  extensions: ['.mp4', '.mkv'],
  label: '对齐后视频',
}

export const ALIGN_AUDIO_TEMPLATE_RULE: AlignTemplateRule = {
  allowedFields: ['audio_name', 'video_name'],
  extensions: ['.wav'],
  label: '对齐后音频',
}

export interface AlignSettings {
  videoTemplate: string
  audioTemplate: string
  outputDirMode: AlignOutputDirMode
  customDir: string
}

export function defaultAlignSettings(): AlignSettings {
  return {
    videoTemplate: DEFAULT_ALIGNED_VIDEO_NAME_TEMPLATE,
    audioTemplate: DEFAULT_ALIGNED_AUDIO_NAME_TEMPLATE,
    outputDirMode: 'source-video',
    customDir: '',
  }
}

export function normalizeOutputDirMode(value: unknown): AlignOutputDirMode {
  return String(value || '').trim() === 'custom' ? 'custom' : 'source-video'
}

export function readAlignSettings(storage?: StorageLike | null): AlignSettings {
  const store = storage ?? browserStorage()
  const read = (key: string) => readStoredString(key, store)
  return {
    // 早期版本只有一条共用模板（KARAOKE_NAME_TEMPLATE_KEY），升级后把它当作视频模板读，
    // 免得用户已经调好的命名规则在设置弹窗里变回默认值。
    videoTemplate: read(ALIGN_VIDEO_TEMPLATE_KEY).trim()
      || read(KARAOKE_NAME_TEMPLATE_KEY).trim()
      || DEFAULT_ALIGNED_VIDEO_NAME_TEMPLATE,
    audioTemplate: read(ALIGN_AUDIO_TEMPLATE_KEY).trim() || DEFAULT_ALIGNED_AUDIO_NAME_TEMPLATE,
    outputDirMode: normalizeOutputDirMode(read(ALIGN_OUTPUT_DIR_MODE_KEY)),
    customDir: read(ALIGN_CUSTOM_DIR_KEY).trim(),
  }
}

export function writeAlignSettings(patch: Partial<AlignSettings>, storage?: StorageLike | null): void {
  const store = storage ?? browserStorage()
  const write = (key: string, value: string) => writeStoredString(key, value, store)
  if (patch.videoTemplate !== undefined) write(ALIGN_VIDEO_TEMPLATE_KEY, patch.videoTemplate.trim())
  if (patch.audioTemplate !== undefined) write(ALIGN_AUDIO_TEMPLATE_KEY, patch.audioTemplate.trim())
  if (patch.outputDirMode !== undefined) write(ALIGN_OUTPUT_DIR_MODE_KEY, normalizeOutputDirMode(patch.outputDirMode))
  if (patch.customDir !== undefined) write(ALIGN_CUSTOM_DIR_KEY, patch.customDir.trim())
}

/** 剥掉用户多写的扩展名（`.MP4` 也算）。 */
export function stripTemplateExtension(template: string, extensions: readonly string[]): string {
  const trimmed = String(template || '').trim()
  const lower = trimmed.toLowerCase()
  for (const extension of extensions) {
    if (lower.endsWith(extension.toLowerCase())) return trimmed.slice(0, -extension.length).trim()
  }
  return trimmed
}

export interface TemplateValidation {
  ok: boolean
  /** 校验通过时是剥掉扩展名、可直接落盘的模板；否则为空串。 */
  value: string
  /** 校验失败时给界面显示的一句话。 */
  error: string
}

/**
 * 校验一条命名模板。规则与参考软件 validate_name_template 对齐：
 * 非空 → 无 Windows 非法字符 → 大括号配对 → 占位符在白名单内。
 */
export function validateAlignTemplate(template: string, rule: AlignTemplateRule): TemplateValidation {
  const normalized = stripTemplateExtension(template, rule.extensions)
  if (!normalized) return { ok: false, value: '', error: `${rule.label}模板不能为空` }

  const invalid = Array.from(new Set(
    Array.from(normalized).filter(char => WINDOWS_INVALID_FILENAME_CHARS.includes(char)),
  )).sort()
  if (invalid.length) {
    return { ok: false, value: '', error: `${rule.label}模板包含非法字符: ${invalid.join(' ')}` }
  }

  // 只认 {name} 形式；落单的 { 或 } 视为写坏，避免拼文件名时才炸。
  const placeholder = /\{([^{}]*)\}/g
  const outside = normalized.replace(placeholder, '')
  if (outside.includes('{') || outside.includes('}')) {
    return { ok: false, value: '', error: `${rule.label}模板的大括号不配对，请检查占位符是否写完整` }
  }

  const fields = Array.from(normalized.matchAll(placeholder), match => match[1].trim()).filter(Boolean)
  const unknown = Array.from(new Set(fields.filter(field => !rule.allowedFields.includes(field))))
  if (unknown.length) {
    const supported = rule.allowedFields.map(field => `{${field}}`).join('、')
    return {
      ok: false,
      value: '',
      error: `${rule.label}模板包含不支持的占位符 {${unknown[0]}}。当前支持 ${supported}`,
    }
  }
  return { ok: true, value: normalized, error: '' }
}

/** 「指定目录」模式下目录必须真实存在；返回一句提示，空串表示没问题。 */
export function validateCustomDir(mode: AlignOutputDirMode, customDir: string): string {
  if (mode !== 'custom') return ''
  if (!String(customDir || '').trim()) return '请选择对齐导出的保存目录'
  return ''
}
