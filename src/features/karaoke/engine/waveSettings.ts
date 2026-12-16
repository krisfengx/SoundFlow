// 打轴页波形显示设置：默认值、归一化与本地持久化。
// 与 UI 组件解耦，便于单测与「恢复默认」。

export interface WaveSettings {
  /** waveform = 波形图；spectrum = 声谱图；both = 双语模式（上下并排） */
  displayMode: 'waveform' | 'spectrum' | 'both'
  doubleWave: boolean
  height: number
  playheadCenter: boolean
  timeGrid: boolean
  bpmGrid: boolean
  metronome: boolean
  bpm: number
  autoDetectBpm: boolean
  alignPitch: boolean
  autoDetectOnLoad: boolean
  gridWidth: number
  bpmOffsetMs: number
  timeSignature: '4/4' | '3/4' | '6/8' | '2/4'
  metronomeVolume: number
  /** 声谱图参数（参考 waveform_advanced_dialog 的 spectrum 页）。 */
  fftSize: number
  overlap: number
  scale: 'linear' | 'log'
  colormap: 'magma' | 'viridis' | 'gray'
  dynamicRange: number
  freqMin: number
  freqMax: number
  spectrumHeight: number
  /** 波形时间标签：拖拽编辑、显示字符、显示注音（与参考项目设置页同步）。 */
  tagEdit: boolean
  tagChar: boolean
  tagRuby: boolean
}

export const WAVE_SETTINGS_KEY = 'soundflow:karaoke:waveSettings'

export const DEFAULT_WAVE_SETTINGS: WaveSettings = {
  displayMode: 'both',
  doubleWave: true,
  height: 120,
  playheadCenter: true,
  timeGrid: true,
  bpmGrid: true,
  metronome: false,
  bpm: 120,
  autoDetectBpm: false,
  alignPitch: false,
  autoDetectOnLoad: false,
  gridWidth: 2,
  bpmOffsetMs: 0,
  timeSignature: '4/4',
  metronomeVolume: 100,
  fftSize: 1024,
  overlap: 0.75,
  scale: 'log',
  colormap: 'magma',
  dynamicRange: 70,
  freqMin: 80,
  freqMax: 8000,
  spectrumHeight: 160,
  tagEdit: true,
  tagChar: true,
  tagRuby: true,
}

const SIGNATURES: WaveSettings['timeSignature'][] = ['4/4', '3/4', '6/8', '2/4']

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

/** 任意输入 → 合法设置；未知字段回落到默认值，越界数值被夹住。 */
export function normalizeWaveSettings(raw: unknown): WaveSettings {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Partial<WaveSettings>
  const mode = source.displayMode === 'waveform' || source.displayMode === 'spectrum' || source.displayMode === 'both'
    ? source.displayMode
    : DEFAULT_WAVE_SETTINGS.displayMode
  const result: WaveSettings = {
    displayMode: mode,
    doubleWave: bool(source.doubleWave, DEFAULT_WAVE_SETTINGS.doubleWave),
    height: Math.round(num(source.height, DEFAULT_WAVE_SETTINGS.height, 60, 260)),
    playheadCenter: bool(source.playheadCenter, DEFAULT_WAVE_SETTINGS.playheadCenter),
    timeGrid: bool(source.timeGrid, DEFAULT_WAVE_SETTINGS.timeGrid),
    bpmGrid: bool(source.bpmGrid, DEFAULT_WAVE_SETTINGS.bpmGrid),
    metronome: bool(source.metronome, DEFAULT_WAVE_SETTINGS.metronome),
    bpm: Math.round(num(source.bpm, DEFAULT_WAVE_SETTINGS.bpm, 30, 300) * 10) / 10,
    autoDetectBpm: bool(source.autoDetectBpm, DEFAULT_WAVE_SETTINGS.autoDetectBpm),
    alignPitch: bool(source.alignPitch, DEFAULT_WAVE_SETTINGS.alignPitch),
    autoDetectOnLoad: bool(source.autoDetectOnLoad, DEFAULT_WAVE_SETTINGS.autoDetectOnLoad),
    gridWidth: Math.round(num(source.gridWidth, DEFAULT_WAVE_SETTINGS.gridWidth, 1, 8)),
    bpmOffsetMs: Math.round(num(source.bpmOffsetMs, DEFAULT_WAVE_SETTINGS.bpmOffsetMs, -500, 500)),
    timeSignature: SIGNATURES.includes(source.timeSignature as WaveSettings['timeSignature'])
      ? source.timeSignature as WaveSettings['timeSignature']
      : DEFAULT_WAVE_SETTINGS.timeSignature,
    metronomeVolume: Math.round(num(source.metronomeVolume, DEFAULT_WAVE_SETTINGS.metronomeVolume, 0, 100)),
    fftSize: [256, 512, 1024, 2048, 4096].includes(source.fftSize as number)
      ? source.fftSize as number
      : DEFAULT_WAVE_SETTINGS.fftSize,
    overlap: num(source.overlap, DEFAULT_WAVE_SETTINGS.overlap, 0, 0.9),
    scale: source.scale === 'linear' || source.scale === 'log' ? source.scale : DEFAULT_WAVE_SETTINGS.scale,
    colormap: source.colormap === 'viridis' || source.colormap === 'gray' || source.colormap === 'magma'
      ? source.colormap
      : DEFAULT_WAVE_SETTINGS.colormap,
    dynamicRange: Math.round(num(source.dynamicRange, DEFAULT_WAVE_SETTINGS.dynamicRange, 20, 120)),
    freqMin: Math.round(num(source.freqMin, DEFAULT_WAVE_SETTINGS.freqMin, 0, 4000)),
    freqMax: Math.round(num(source.freqMax, DEFAULT_WAVE_SETTINGS.freqMax, 1000, 20000)),
    spectrumHeight: Math.round(num(source.spectrumHeight, DEFAULT_WAVE_SETTINGS.spectrumHeight, 60, 300)),
    tagEdit: bool(source.tagEdit, DEFAULT_WAVE_SETTINGS.tagEdit),
    tagChar: bool(source.tagChar, DEFAULT_WAVE_SETTINGS.tagChar),
    tagRuby: bool(source.tagRuby, DEFAULT_WAVE_SETTINGS.tagRuby),
  }
  if (result.freqMax <= result.freqMin + 100) {
    result.freqMax = Math.min(20000, result.freqMin + 100)
  }
  return result
}

export function readWaveSettings(): WaveSettings {
  try {
    const raw = localStorage.getItem(WAVE_SETTINGS_KEY)
    return raw ? normalizeWaveSettings(JSON.parse(raw)) : { ...DEFAULT_WAVE_SETTINGS }
  } catch {
    return { ...DEFAULT_WAVE_SETTINGS }
  }
}

export function writeWaveSettings(settings: WaveSettings): void {
  try {
    localStorage.setItem(WAVE_SETTINGS_KEY, JSON.stringify(normalizeWaveSettings(settings)))
  } catch { /* 隐私模式或配额不足时只保留内存值 */ }
}

/** 拍号 → 每小节拍数。 */
export function beatsPerBar(signature: WaveSettings['timeSignature']): number {
  const [beats] = signature.split('/')
  const parsed = Number(beats)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 4
}

/** 第 index 拍是否小节重音（用于网格线加粗与节拍器重音）。 */
export function isDownbeat(index: number, signature: WaveSettings['timeSignature']): boolean {
  return index % beatsPerBar(signature) === 0
}
