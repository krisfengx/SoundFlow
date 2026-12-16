import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ALIGN_AUDIO_TEMPLATE_KEY,
  ALIGN_AUDIO_TEMPLATE_RULE,
  ALIGN_CUSTOM_DIR_KEY,
  ALIGN_OUTPUT_DIR_MODE_KEY,
  ALIGN_VIDEO_TEMPLATE_KEY,
  ALIGN_VIDEO_TEMPLATE_RULE,
  DEFAULT_ALIGNED_AUDIO_NAME_TEMPLATE,
  DEFAULT_ALIGNED_VIDEO_NAME_TEMPLATE,
  normalizeOutputDirMode,
  readAlignSettings,
  stripTemplateExtension,
  validateAlignTemplate,
  validateCustomDir,
  writeAlignSettings,
} from '../src/features/karaoke/engine/alignSettings.ts'
import type { StorageLike } from '../src/features/karaoke/engine/exportOptions.ts'

function memoryStorage(seed: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data: Record<string, string> = { ...seed }
  return {
    data,
    getItem: (key: string) => (key in data ? data[key] : null),
    setItem: (key: string, value: string) => { data[key] = value },
    removeItem: (key: string) => { delete data[key] },
  }
}

describe('对齐命名模板校验', () => {
  it('默认模板通过并原样返回', () => {
    const video = validateAlignTemplate(DEFAULT_ALIGNED_VIDEO_NAME_TEMPLATE, ALIGN_VIDEO_TEMPLATE_RULE)
    assert.equal(video.ok, true)
    assert.equal(video.value, '{video_name}_aligned')
    const audio = validateAlignTemplate(DEFAULT_ALIGNED_AUDIO_NAME_TEMPLATE, ALIGN_AUDIO_TEMPLATE_RULE)
    assert.equal(audio.ok, true)
    assert.equal(audio.value, '{audio_name}_aligned')
  })

  it('用户多写的扩展名被剥掉', () => {
    assert.equal(validateAlignTemplate('{video_name}_aligned.mp4', ALIGN_VIDEO_TEMPLATE_RULE).value, '{video_name}_aligned')
    assert.equal(validateAlignTemplate('{video_name}_aligned.MKV', ALIGN_VIDEO_TEMPLATE_RULE).value, '{video_name}_aligned')
    assert.equal(validateAlignTemplate('{audio_name}_aligned.wav', ALIGN_AUDIO_TEMPLATE_RULE).value, '{audio_name}_aligned')
    assert.equal(stripTemplateExtension('  x  ', ['.wav']), 'x')
  })

  it('空模板报错', () => {
    const result = validateAlignTemplate('   ', ALIGN_VIDEO_TEMPLATE_RULE)
    assert.equal(result.ok, false)
    assert.match(result.error, /不能为空/)
  })

  it('Windows 非法字符报错并列出', () => {
    const result = validateAlignTemplate('a/b:c', ALIGN_VIDEO_TEMPLATE_RULE)
    assert.equal(result.ok, false)
    assert.match(result.error, /非法字符/)
    assert.match(result.error, /\/ :/)
  })

  it('大括号不配对报错', () => {
    for (const bad of ['{video_name', 'video_name}', '{video_name}}']) {
      const result = validateAlignTemplate(bad, ALIGN_VIDEO_TEMPLATE_RULE)
      assert.equal(result.ok, false, bad)
      assert.match(result.error, /大括号不配对/)
    }
  })

  it('占位符白名单：视频模板不认 audio_name，音频模板两者都认', () => {
    const video = validateAlignTemplate('{audio_name}_aligned', ALIGN_VIDEO_TEMPLATE_RULE)
    assert.equal(video.ok, false)
    assert.match(video.error, /不支持的占位符 \{audio_name\}/)
    assert.match(video.error, /\{video_name\}/)

    const audio = validateAlignTemplate('{video_name}_{audio_name}', ALIGN_AUDIO_TEMPLATE_RULE)
    assert.equal(audio.ok, true)
  })
})

describe('对齐导出位置校验', () => {
  it('只有指定目录模式才要求填目录', () => {
    assert.equal(validateCustomDir('source-video', ''), '')
    assert.match(validateCustomDir('custom', '  '), /请选择/)
    assert.equal(validateCustomDir('custom', 'D:/out'), '')
  })

  it('未知模式回落到跟随视频目录', () => {
    assert.equal(normalizeOutputDirMode('custom'), 'custom')
    assert.equal(normalizeOutputDirMode('CUSTOM'), 'source-video')
    assert.equal(normalizeOutputDirMode(undefined), 'source-video')
    assert.equal(normalizeOutputDirMode('source-video'), 'source-video')
  })
})

describe('对齐设置读写', () => {
  it('空存储给出默认值', () => {
    assert.deepEqual(readAlignSettings(memoryStorage()), {
      videoTemplate: DEFAULT_ALIGNED_VIDEO_NAME_TEMPLATE,
      audioTemplate: DEFAULT_ALIGNED_AUDIO_NAME_TEMPLATE,
      outputDirMode: 'source-video',
      customDir: '',
    })
  })

  it('写入后能读回，键名与约定一致', () => {
    const storage = memoryStorage()
    writeAlignSettings({
      videoTemplate: '{video_name}_对齐',
      audioTemplate: '{audio_name}_对齐',
      outputDirMode: 'custom',
      customDir: 'D:/karaoke',
    }, storage)
    assert.equal(storage.data[ALIGN_VIDEO_TEMPLATE_KEY], '{video_name}_对齐')
    assert.equal(storage.data[ALIGN_AUDIO_TEMPLATE_KEY], '{audio_name}_对齐')
    assert.equal(storage.data[ALIGN_OUTPUT_DIR_MODE_KEY], 'custom')
    assert.equal(storage.data[ALIGN_CUSTOM_DIR_KEY], 'D:/karaoke')
    assert.deepEqual(readAlignSettings(storage), {
      videoTemplate: '{video_name}_对齐',
      audioTemplate: '{audio_name}_对齐',
      outputDirMode: 'custom',
      customDir: 'D:/karaoke',
    })
  })

  it('空模板回落到默认值，避免存成空串', () => {
    const storage = memoryStorage({ [ALIGN_VIDEO_TEMPLATE_KEY]: '   ' })
    assert.equal(readAlignSettings(storage).videoTemplate, DEFAULT_ALIGNED_VIDEO_NAME_TEMPLATE)
  })

  it('只写一个字段不影响其它键', () => {
    const storage = memoryStorage({ [ALIGN_CUSTOM_DIR_KEY]: 'D:/keep' })
    writeAlignSettings({ videoTemplate: '{video_name}_x' }, storage)
    assert.equal(readAlignSettings(storage).customDir, 'D:/keep')
  })
})
