// 打轴页 14 格式导出面板 / 罗马音按钮 / 变速不变调所依赖的纯函数测试。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { KTrack } from '../src/features/karaoke/engine/types.ts'
import {
  TIMING_EXPORT_OPTIONS,
  applyRomajiRuby,
  buildTimingExportFileName,
  fromHaruhiRuby,
  fromKirakara,
  fromKra,
  fromRl,
  fromSrt,
  fromTxt2Ass,
  pitchPreservingPlayback,
  serializeTiming,
  toHaruhiRuby,
  toKirakara,
  toRl,
  toRomaji,
  toWordPerLineLrc,
} from '../src/features/karaoke/engine/timingExport.ts'

function makeTrack(): KTrack {
  return {
    id: 'track',
    name: '测试曲',
    language: 'ja',
    roles: [],
    lines: [
      {
        id: 'L1', start: 1000, end: 2500, page: 1, row: 0,
        chars: [
          { char: 'あ', start: 1000, end: 1200 },
          { char: 'い', start: 1200, end: 1400, ruby: 'イ' },
          { char: 'カ', start: 1400, end: 1600 },
          { char: '^', start: 1600, end: 1600, pause: true },
        ],
      },
      {
        id: 'L2', start: 3000, end: 4200, page: 1, row: 1,
        chars: [
          { char: 'きゃ', start: 3000, end: 3300 },
          { char: 'っ', start: 3300, end: 3400 },
          { char: 'し', start: 3400, end: 3600 },
          { char: '你', start: 3600, end: 3900 },
        ],
      },
    ],
  }
}

describe('打轴导出对话框的数据源', () => {
  const track = makeTrack()

  it('导出清单恰好 14 项且每项都有标签、说明与扩展名', () => {
    assert.equal(TIMING_EXPORT_OPTIONS.length, 14)
    assert.equal(new Set(TIMING_EXPORT_OPTIONS.map(item => item.key)).size, 14)
    for (const option of TIMING_EXPORT_OPTIONS) {
      assert.ok(option.label.trim(), option.key)
      assert.ok(option.description.trim(), option.key)
      assert.match(option.extension, /^[a-z0-9.]+$/, option.key)
    }
    assert.deepEqual(TIMING_EXPORT_OPTIONS.map(item => item.key), [
      'lrc', 'lrc-enhanced', 'lrc-word', 'kra', 'txt', 'srt', 'txt2ass', 'ass',
      'nicokara', 'nicokara-shared', 'rl', 'haruhi-ruby', 'kirakara', 'ttml',
    ])
  })

  it('统一入口可为全部 14 种格式生成非空文本', () => {
    for (const option of TIMING_EXPORT_OPTIONS) {
      const text = serializeTiming(track, option.key)
      assert.ok(text.length > 0, option.key)
      assert.match(text, /あ/, option.key)
    }
  })

  it('LRC 逐字分行覆盖所有非空白字与已有注音', () => {
    const text = toWordPerLineLrc(track)
    assert.equal(text.trim().split('\n').length, 8)
    assert.match(text, /\(イ\)/)
  })

  it('KRA 经统一入口导出后可完整往返', () => {
    assert.deepEqual(fromKra(serializeTiming(track, 'kra')), track)
  })

  it('SRT 与 txt2ass 经统一入口导出后行级时间可回读', () => {
    const srt = fromSrt(serializeTiming(track, 'srt'))
    assert.equal(srt.lines[0].start, 1000)
    assert.equal(srt.lines[0].end, 2500)
    const table = fromTxt2Ass(serializeTiming(track, 'txt2ass'))
    assert.equal(table.lines[1].start, 3000)
    assert.equal(table.lines[1].end, 4200)
  })

  it('RL / 春日向 / Kirakara 往返保留逐字注音', () => {
    assert.equal(fromRl(toRl(track)).lines[0].chars[1].ruby, 'イ')
    assert.equal(fromHaruhiRuby(toHaruhiRuby(track)).lines[0].chars[1].ruby, 'イ')
    assert.equal(fromKirakara(toKirakara(track)).lines[0].chars[1].ruby, 'イ')
  })
})

describe('罗马音注音按钮', () => {
  it('假名、拗音、促音、片假名与中文的确定性映射', () => {
    assert.equal(toRomaji('ありがとう'), 'a ri ga to u')
    assert.equal(toRomaji('きゃ'), 'kya')
    assert.equal(toRomaji('っし'), 'sshi')
    assert.equal(toRomaji('アイウ'), 'a i u')
    assert.equal(toRomaji('こー'), 'koo')
    assert.equal(toRomaji('你好Hello'), '你好Hello')
  })

  it('当前行注音只改目标行且不覆盖已有 ruby', () => {
    const source = makeTrack()
    const snapshot = JSON.stringify(source)
    const result = applyRomajiRuby(source, { lineIndex: 0 })
    assert.equal(result.added, 2)
    assert.equal(result.skipped, 2)
    assert.equal(result.track.lines[0].chars[0].ruby, 'a')
    assert.equal(result.track.lines[0].chars[1].ruby, 'イ')
    assert.equal(result.track.lines[0].chars[2].ruby, 'ka')
    assert.equal(result.track.lines[1].chars[0].ruby, undefined)
    assert.equal(JSON.stringify(source), snapshot)
  })

  it('全曲注音处理片假名与拗音，跳过促音和中文', () => {
    const result = applyRomajiRuby(makeTrack())
    assert.equal(result.added, 4)
    assert.equal(result.skipped, 4)
    assert.equal(result.track.lines[0].chars[2].ruby, 'ka')
    assert.equal(result.track.lines[1].chars[0].ruby, 'kya')
    assert.equal(result.track.lines[1].chars[2].ruby, 'shi')
    assert.equal(result.track.lines[1].chars[1].ruby, undefined)
    assert.equal(result.track.lines[1].chars[3].ruby, undefined)
  })

  it('自定义注音（含空假名字）一律保留', () => {
    const source = makeTrack()
    source.lines[0].chars[0].ruby = 'あーカスタム'
    source.lines[0].chars[2].ruby = 'ka'
    const result = applyRomajiRuby(source)
    assert.equal(result.track.lines[0].chars[0].ruby, 'あーカスタム')
    assert.equal(result.track.lines[0].chars[2].ruby, 'ka')
    assert.equal(result.added, 2)
  })
})

describe('下载文件名与变速不变调参数', () => {
  it('文件名清理非法路径字符并保留双扩展名', () => {
    assert.equal(buildTimingExportFileName('我的/歌:曲', 'kra.json'), '我的_歌_曲.kra.json')
    assert.equal(buildTimingExportFileName('   ', 'lrc'), '当前歌曲.lrc')
    assert.equal(buildTimingExportFileName('歌', '.ass'), '歌.ass')
  })

  it('回放参数只改变速率且始终请求保持音高', () => {
    assert.deepEqual(pitchPreservingPlayback(0.5), { playbackRate: 0.5, preservesPitch: true })
    assert.deepEqual(pitchPreservingPlayback(2), { playbackRate: 2, preservesPitch: true })
    assert.deepEqual(pitchPreservingPlayback(Number.NaN), { playbackRate: 1, preservesPitch: true })
    assert.equal(pitchPreservingPlayback(99).playbackRate, 4)
    assert.equal(pitchPreservingPlayback(0).playbackRate, 0.1)
  })
})
