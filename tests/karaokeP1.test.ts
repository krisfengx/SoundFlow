import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_ROLES,
  type KTrack,
} from '../src/features/karaoke/engine/types.ts'
import { parseLrc } from '../src/features/karaoke/engine/timing.ts'
import {
  TEMPO_HINTS,
  atempoChain,
  buildKeepRanges,
  buildMergePlan,
  buildSilenceRemoveFilter,
  buildTempoFilter,
  crossfadeDurationFor,
  dbToLinear,
  detectSilenceRanges,
  normalizeSegments,
  toAudioMergePayload,
  type AudioMergeOptions,
  type AudioSegment,
} from '../src/features/karaoke/engine/audioMerge.ts'
import {
  TIMING_EXPORT_OPTIONS,
  fromHaruhiRuby,
  fromKirakara,
  fromKra,
  fromRl,
  fromSrt,
  fromTxt2Ass,
  serializeTiming,
  toAss,
  toHaruhiRuby,
  toKirakara,
  toKra,
  toNicokara,
  toNicokaraShared,
  toRl,
  toRomaji,
  toSrt,
  toStandardLrc,
  toTxt2Ass,
  toWordPerLineLrc,
  toWordTimedLrc,
} from '../src/features/karaoke/engine/timingExport.ts'
import {
  appendLyricItems,
  emptyIncrementalState,
  hasLyricItem,
  lyricItemKey,
  mergeLyricPage,
  paginateItems,
  selectNewItems,
} from '../src/features/karaoke/engine/lyricsIncremental.ts'

function makeTrack(): KTrack {
  return {
    id: 'track',
    name: '测试曲',
    language: 'ja',
    roles: DEFAULT_ROLES.map(role => ({ ...role })),
    lines: [{
      id: 'L1',
      start: 1000,
      end: 2500,
      page: 1,
      row: 0,
      translation: 'hello',
      chars: [
        { char: 'あ', start: 1000, end: 1400, ruby: 'ア', role: 'T1' },
        { char: 'い', start: 1400, end: 1800, ruby: 'イ', role: 'T1' },
        { char: '^', start: 1800, end: 1800, pause: true },
        { char: 'う', start: 1800, end: 2500, ruby: 'ウ', role: 'T2' },
      ],
    }],
  }
}

describe('音频合成分隔符与计划', () => {
  const raw: AudioSegment[] = [
    { id: 'A', path: 'a.wav', endSec: 10 },
    { id: 'B', path: 'b.wav', startSec: 1, endSec: 6, crossfadeMs: 800, gainDb: -6 },
  ]

  it('规整段列表并过滤空路径', () => {
    const normalized = normalizeSegments([...raw, { id: 'bad', path: '' }])
    assert.equal(normalized.length, 2)
    assert.deepEqual(normalized[1], { id: 'B', path: 'b.wav', startSec: 1, endSec: 6, crossfadeMs: 800, gainDb: -6 })
    assert.equal(raw[1].path, 'b.wav')
  })

  it('按 dB 阈值检测静音并扩边取保留区间', () => {
    const levels = [0.8, 0.5, 0.001, 0.002, 0.001, 0.7, 0.9]
    const ranges = detectSilenceRanges(levels, { thresholdDb: -45, minSilenceMs: 200 }, 100)
    assert.deepEqual(ranges, [{ startMs: 200, endMs: 500 }])
    const keep = buildKeepRanges(ranges, 700, { padMs: 50 })
    assert.deepEqual(keep, [{ startMs: 0, endMs: 150 }, { startMs: 550, endMs: 700 }])
    assert.ok(dbToLinear(-45) < 0.01)
  })

  it('交叉淡化不超过较短段的一半', () => {
    const values = crossfadeDurationFor(raw, { crossfadeMs: 300 })
    assert.deepEqual(values, [800])
    const capped = crossfadeDurationFor([raw[0], { id: 'C', path: 'c.wav', endSec: 1 }], { crossfadeMs: 900 })
    assert.deepEqual(capped, [500])
  })

  it('生成静音/变速滤镜且说明依赖', () => {
    assert.match(buildSilenceRemoveFilter({ thresholdDb: -40, padMs: 80 }), /start_threshold=-40dB/)
    assert.equal(buildTempoFilter({ rate: 1 }), '')
    assert.equal(buildTempoFilter({ rate: 1.05, tempoMode: 'rubberband' }), 'rubberband=tempo=1.0500')
    assert.equal(buildTempoFilter({ rate: 1.05, tempoMode: 'asetrate' }), 'asetrate=48000*1.0500,aresample=48000')
    assert.match(atempoChain(3), /atempo=2\.0000,atempo=1\.5000/)
    assert.equal(TEMPO_HINTS.length, 3)
  })

  it('生成 ffmpeg 拼接参数且不修改输入', () => {
    const before = JSON.stringify(raw)
    const options: AudioMergeOptions = { thresholdDb: -45, crossfadeMs: 200, rate: 1.05, tempoMode: 'rubberband' }
    const plan = buildMergePlan(raw, options, 'out.wav')
    assert.equal(plan.args[0], 'ffmpeg')
    assert.equal(plan.args.filter(item => item === '-i').length, 2)
    assert.match(plan.filterComplex, /acrossfade=d=0\.800000/)
    assert.match(plan.filterComplex, /rubberband=tempo=1\.0500/)
    assert.match(plan.filterComplex, /volume=0\.501187/)
    assert.match(plan.filterComplex, /\[out\]/)
    assert.equal(plan.args[plan.args.length - 1], 'out.wav')
    assert.equal(JSON.stringify(raw), before)
    assert.equal(plan.crossfadesMs.length, 1)
    assert.ok(plan.estimatedDurationMs > 0)
    assert.equal(toAudioMergePayload(raw).action, 'audio_merge')
  })
})

describe('打轴 14 种导出', () => {
  const track = makeTrack()

  it('导出清单固定为 14 种', () => {
    assert.equal(TIMING_EXPORT_OPTIONS.length, 14)
    assert.deepEqual(TIMING_EXPORT_OPTIONS.map(item => item.key), [
      'lrc', 'lrc-enhanced', 'lrc-word', 'kra', 'txt', 'srt', 'txt2ass', 'ass',
      'nicokara', 'nicokara-shared', 'rl', 'haruhi-ruby', 'kirakara', 'ttml',
    ])
  })

  it('LRC 标准 / 增强 / 逐字分行', () => {
    assert.match(toStandardLrc(track), /\[00:01\.00\]あい\^う/)
    assert.match(toStandardLrc(track), /\[00:01\.00\]\/\/hello/)
    const enhanced = toWordTimedLrc(track)
    assert.match(enhanced, /<00:01\.00>あ/)
    const parsed = parseLrc(enhanced).lines[0].chars
    assert.deepEqual(parsed.slice(0, 3).map(char => char.start), [1000, 1400, 1800])
    assert.ok(parsed[3].start >= 1800)
    assert.equal(toWordPerLineLrc(track).trim().split('\n').length, 4)
    assert.match(toWordPerLineLrc(track), /\(ア\)/)
  })

  it('KRA JSON 往返完整保真', () => {
    assert.deepEqual(fromKra(toKra(track)), track)
  })

  it('TXT 与 SRT 保留行/译文字段', () => {
    assert.match(serializeTiming(track, 'txt'), /^あい\^う$/m)
    const srt = toSrt(track)
    assert.match(srt, /00:00:01,000 --> 00:00:02,500/)
    assert.equal(fromSrt(srt).lines[0].start, 1000)
    assert.equal(fromSrt(srt).lines[0].end, 2500)
    assert.equal(fromSrt(srt).lines[0].translation, 'hello')
  })

  it('txt2ass 与 ASS 关键字段', () => {
    const table = toTxt2Ass(track)
    assert.match(table, /0:00:01\.00,0:00:02\.50,あい\^う/)
    assert.equal(fromTxt2Ass(table).lines[0].start, 1000)
    const ass = toAss(track)
    assert.match(ass, /Dialogue: 0,0:00:01\.00,0:00:02\.50,Default/)
    assert.match(ass, /\{\\k40\}あ/)
    assert.match(ass, /\{\\k0\}\^/)
  })

  it('Nicokara 两种变体', () => {
    const plain = toNicokara(track)
    assert.match(plain, /\[T1\]\[00:01\.00\]/)
    assert.match(plain, /@Ruby あ=ア い=イ う=ウ/)
    assert.match(plain, /\^/)
    assert.match(toNicokaraShared(track), /Shared <00:01\.80>う/)
  })

  it('RL / 春日向 / Kirakara 往返', () => {
    const rl = fromRl(toRl(track))
    assert.equal(rl.lines[0].chars[0].ruby, 'ア')
    assert.equal(rl.lines[0].start, 1000)
    assert.match(toHaruhiRuby(track), /あ（ア）/)
    assert.equal(fromHaruhiRuby(toHaruhiRuby(track)).lines[0].chars[0].ruby, 'ア')
    const kira = fromKirakara(toKirakara(track))
    assert.equal(kira.lines[0].chars[3].ruby, 'ウ')
    assert.equal(kira.lines[0].chars[0].role, 'T1')
  })

  it('serializeTiming 统一入口覆盖全部格式', () => {
    for (const option of TIMING_EXPORT_OPTIONS) {
      assert.ok(serializeTiming(track, option.key).length > 0, option.key)
    }
  })

  it('罗马音映射：假名、拗音、促音、片假名与中文原样', () => {
    assert.equal(toRomaji('ありがとう'), 'a ri ga to u')
    assert.equal(toRomaji('きゃ'), 'kya')
    assert.equal(toRomaji('っし'), 'sshi')
    assert.equal(toRomaji('アイウ'), 'a i u')
    assert.equal(toRomaji('こー'), 'koo')
    assert.equal(toRomaji('你好Hello'), '你好Hello')
  })
})

describe('歌词增量合并', () => {
  const items = [
    { id: 'utaten:AAA', name: '歌一', artist: '甲', source: 'utaten' },
    { id: 'utaten:BBB', name: '歌二', artist: '乙', source: 'utaten' },
    { id: 'utaten:CCC', name: '歌三', artist: '丙', source: 'utaten' },
  ]

  it('分页、去重与游标更新', () => {
    const state = emptyIncrementalState()
    const first = paginateItems(items, 1, 2)
    const second = paginateItems(items, 2, 2)
    const merged = mergeLyricPage(mergeLyricPage(state, first), second)
    assert.deepEqual(merged.items.map(item => item.name), ['歌一', '歌二', '歌三'])
    assert.deepEqual(merged.loadedPages, [1, 2])
    assert.equal(merged.cursor, null)
    assert.equal(merged.total, 3)
    assert.equal(hasLyricItem(merged, items[0]), true)
  })

  it('去重键优先 token，其次来源+ID，最后元数据', () => {
    assert.equal(lyricItemKey({ id: 'QQ:abc' }), 'token:qq:abc')
    assert.equal(lyricItemKey({ source: 'utaten', trackId: 'x1', name: '甲' }), 'track:utaten/x1')
    assert.equal(lyricItemKey({ name: '同名', artist: '歌手' }), 'meta:同名|歌手|0')
  })

  it('不修改原状态且可筛选新增项', () => {
    const initial = mergeLyricPage(emptyIncrementalState(), { items: [items[0]], page: 1, hasMore: true, nextCursor: '1' })
    const snapshot = JSON.stringify(initial)
    const next = appendLyricItems(initial, [items[0], items[1]])
    assert.notEqual(next, initial)
    assert.equal(JSON.stringify(initial), snapshot)
    assert.equal(next.items.length, 2)
    assert.equal(next.cursor, '1')
    assert.deepEqual(selectNewItems(initial, [items[0], items[2]]), [items[2]])
  })
})
