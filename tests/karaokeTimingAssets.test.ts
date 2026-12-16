import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  matchDetailText,
  pickImportText,
  pickLyricsTrack,
  songNameFromFile,
  sourceNoteText,
} from '../src/features/karaoke/engine/lyricsSearch.ts'
import {
  DEFAULT_WAVE_SETTINGS,
  beatsPerBar,
  isDownbeat,
  normalizeWaveSettings,
} from '../src/features/karaoke/engine/waveSettings.ts'
import { computeSpectrogram, fftInPlace, mixdownToMono, resampleLinear } from '../src/features/karaoke/engine/spectrogram.ts'

describe('歌词检索纯函数', () => {
  it('从歌词文件名提取歌名：去音轨号、括号备注与扩展名', () => {
    assert.equal(songNameFromFile('01 - 爱在西元前.lrc'), '爱在西元前')
    assert.equal(songNameFromFile('D:/music/周杰伦 - 爱在西元前 [官方MV].krc'), '周杰伦 - 爱在西元前')
    assert.equal(songNameFromFile('【测试】晴天_周杰伦.txt'), '晴天 周杰伦')
    assert.equal(songNameFromFile(''), '')
  })

  it('匹配字段明细包含四项得分与来源字段', () => {
    const text = matchDetailText({ titleScore: 100, artistScore: 0, albumScore: 25, lyricsScore: 0, matchSource: '歌名' })
    assert.equal(text, '匹配字段: 歌名；歌名 100 / 歌手 0 / 专辑 25 / 歌词 0')
    assert.equal(matchDetailText(null), '')
    assert.match(matchDetailText({ titleScore: 80 }), /歌名 80 \/ 歌手 0 \/ 专辑 0 \/ 歌词 0/)
  })

  it('歌词轨选择：译文优先 translation，逐字优先 verbatim', () => {
    const tracks = { line: '[00:01.00]原文', verbatim: '[00:01.00]<00:01.00>原<00:01.20>文', translation: '[00:01.00]译文' }
    assert.equal(pickLyricsTrack(tracks, '', 'translation', 'line'), '[00:01.00]译文')
    assert.equal(pickLyricsTrack(tracks, '', 'original', 'word'), tracks.verbatim)
    assert.equal(pickLyricsTrack(tracks, '', 'original', 'line'), tracks.line)
    // 缺译文时返回空串，由界面提示切换来源
    assert.equal(pickLyricsTrack({ line: 'x' }, '', 'translation', 'line'), '')
    // 缺逐字时降级到行级
    assert.equal(pickLyricsTrack({ line: 'x' }, 'fallback', 'original', 'word'), 'x')
  })

  it('导入打轴始终用原文轨', () => {
    const tracks = { line: 'LINE', verbatim: 'WORD', translation: 'TRANS' }
    assert.equal(pickImportText(tracks, '', 'line'), 'LINE')
    assert.equal(pickImportText(tracks, '', 'word'), 'WORD')
    assert.equal(pickImportText({}, 'RAW', 'line'), 'RAW')
  })

  it('来源说明按逐字 > 行级 > 纯文本排序', () => {
    assert.match(sourceNoteText('QQ音乐', { verbatim: 'v' }, true), /逐字歌词/)
    assert.match(sourceNoteText('QQ音乐', { line: 'l' }, true), /同步歌词/)
    assert.match(sourceNoteText('QQ音乐', {}, true), /纯文本/)
    assert.equal(sourceNoteText('QQ音乐', {}, false), '')
  })
})

describe('波形设置', () => {
  it('归一化越界值并保留合法值', () => {
    const settings = normalizeWaveSettings({
      displayMode: 'spectrum',
      height: 999,
      bpm: 12,
      gridWidth: 99,
      bpmOffsetMs: -9999,
      timeSignature: '6/8',
      metronomeVolume: 150,
    })
    assert.equal(settings.displayMode, 'spectrum')
    assert.equal(settings.height, 260)
    assert.equal(settings.bpm, 30)
    assert.equal(settings.gridWidth, 8)
    assert.equal(settings.bpmOffsetMs, -500)
    assert.equal(settings.timeSignature, '6/8')
    assert.equal(settings.metronomeVolume, 100)
  })

  it('非法输入回落到默认值', () => {
    assert.deepEqual(normalizeWaveSettings(null), DEFAULT_WAVE_SETTINGS)
    assert.equal(normalizeWaveSettings({ displayMode: 'nope' }).displayMode, DEFAULT_WAVE_SETTINGS.displayMode)
  })

  it('拍号决定每小节拍数与重音', () => {
    assert.equal(beatsPerBar('4/4'), 4)
    assert.equal(beatsPerBar('3/4'), 3)
    assert.equal(beatsPerBar('6/8'), 6)
    assert.equal(isDownbeat(0, '4/4'), true)
    assert.equal(isDownbeat(4, '4/4'), true)
    assert.equal(isDownbeat(3, '4/4'), false)
    assert.equal(isDownbeat(3, '3/4'), true)
  })
})

describe('声谱图', () => {
  it('FFT 能把单频信号的能量放到对应 bin', () => {
    const n = 64
    const re = new Float32Array(n)
    const im = new Float32Array(n)
    const bin = 8
    for (let index = 0; index < n; index += 1) {
      re[index] = Math.cos(2 * Math.PI * bin * index / n)
    }
    fftInPlace(re, im)
    let peakBin = 0
    let peak = 0
    for (let index = 0; index < n / 2; index += 1) {
      const magnitude = Math.hypot(re[index], im[index])
      if (magnitude > peak) { peak = magnitude; peakBin = index }
    }
    assert.equal(peakBin, bin)
  })

  it('输出列数受 maxColumns 限制且强度在 0-255', () => {
    const samples = new Float32Array(22050)
    for (let index = 0; index < samples.length; index += 1) {
      samples[index] = Math.sin(2 * Math.PI * 440 * index / 22050) * 0.5
    }
    const data = computeSpectrogram(samples, { sampleRate: 22050, windowSize: 512, bands: 32, maxColumns: 40 })
    assert.ok(data.columns.length > 0)
    assert.ok(data.columns.length <= 40)
    assert.equal(data.bands, 32)
    for (const column of data.columns) {
      for (const value of column) {
        assert.ok(value >= 0 && value <= 255)
      }
    }
  })

  it('单声道混合与线性重采样保持长度关系', () => {
    const buffer = {
      numberOfChannels: 2,
      length: 4,
      getChannelData: (channel: number) => (channel === 0 ? new Float32Array([1, 1, 1, 1]) : new Float32Array([0, 0, 0, 0])),
    } as unknown as AudioBuffer
    assert.deepEqual(Array.from(mixdownToMono(buffer)), [0.5, 0.5, 0.5, 0.5])
    // 100 个采样 @1000Hz = 0.1s，降到 500Hz 应得到 50 个采样
    assert.equal(resampleLinear(new Float32Array(100), 1000, 500).length, 50)
  })
})
