// 步骤间交接确认的纯逻辑：把「上一步产物 -> 下一步卡槽」的选项构造为可直接渲染的数据。
// 与参考软件的「对齐导出后问要不要交成片、分离后问要不要交伴奏」语义一致。

export type HandoffTarget = 'subtitleBackground' | 'hiresOnVocal' | 'hiresInstrumental' | 'alignAudioSource'

export interface HandoffOption {
  target: HandoffTarget
  label: string
  detail: string
  step: number
}

export interface HandoffPrompt {
  title: string
  sourceName: string
  options: HandoffOption[]
}

/** 对齐导出完成后的交接：成片 -> 字幕背景 / Hi-Res 原唱音源。 */
export function alignedHandoffPrompt(name: string): HandoffPrompt {
  return {
    title: '对齐导出完成，是否交接产物？',
    sourceName: name,
    options: [
      {
        target: 'subtitleBackground',
        label: '作为字幕渲染背景',
        detail: '把对齐成片送入第 5 步作为字幕视频背景素材',
        step: 4,
      },
      {
        target: 'hiresOnVocal',
        label: '作为 Hi-Res 原唱音源',
        detail: '把对齐成片送入第 6 步作为保留原声的视频源',
        step: 5,
      },
    ],
  }
}

/** 对齐音频（WAV）导出后的交接：音源 -> 第 2 步的原唱音源槽。 */
export function alignedAudioHandoffPrompt(name: string): HandoffPrompt {
  return {
    title: '对齐音频导出完成，是否交接产物？',
    sourceName: name,
    options: [
      {
        target: 'alignAudioSource',
        label: '作为原唱音源',
        detail: '把对齐后的 WAV 送回第 2 步的「原唱音源」槽位，供后续对齐/分离使用',
        step: 1,
      },
    ],
  }
}

/** 分离完成后的交接：伴奏 -> 第 6 步伴奏卡。 */
export function separatedHandoffPrompt(name: string, stem: 'vocals' | 'instrumental'): HandoffPrompt {
  const options: HandoffOption[] = stem === 'instrumental'
    ? [{
        target: 'hiresInstrumental',
        label: '送入 Hi-Res 伴奏卡',
        detail: '把分离出的伴奏直接加到第 6 步的伴奏列表',
        step: 5,
      }]
    : [{
        target: 'hiresOnVocal',
        label: '作为 Hi-Res 原唱音源',
        detail: '把分离出的人声送入第 6 步（原唱音频）',
        step: 5,
      }]
  return { title: '分离完成，是否交接产物？', sourceName: name, options }
}
