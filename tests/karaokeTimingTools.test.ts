import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { KTrack } from '../src/features/karaoke/engine/types.ts'
import {
  adjustRawTimestamps,
  appendTrack,
  applyRuby,
  applySinger,
  assignSingersByLine,
  autoInsertGuideChars,
  batchReplace,
  convertRubyToRomaji,
  deleteRuby,
  deleteTimestamps,
  fillMissingTimestamps,
  insertGuideChars,
  insertInterludeGuides,
  replaceChar,
  replaceLineText,
  separateSymbolTimestamps,
  timingStats,
} from '../src/features/karaoke/engine/timingTools.ts'

function makeTrack(): KTrack {
  return {
    id: 'track',
    name: '测试',
    roles: [
      { id: 'T1', name: '主唱', color: '#ffffff' },
      { id: 'T2', name: '和声', color: '#ff8fb1' },
    ],
    lines: [
      {
        id: 'L1',
        start: 1000,
        end: 3000,
        page: 1,
        row: 0,
        chars: [
          { char: '故', start: 1000, end: 1500 },
          { char: '事', start: 1500, end: 2000 },
          { char: '，', start: 2000, end: 2500 },
        ],
      },
      {
        id: 'L2',
        start: 9000,
        end: 11000,
        page: 1,
        row: 0,
        chars: [
          { char: '小', start: 9000, end: 9500 },
          { char: '黄', start: 9500, end: 10000 },
        ],
      },
    ],
  }
}

describe('时间戳工具', () => {
  it('补全时间戳：整行未打轴时按行区间均摊', () => {
    const track: KTrack = {
      id: 'track',
      name: '',
      roles: [],
      lines: [{
        id: 'L1',
        start: 0,
        end: 400,
        page: 1,
        row: 0,
        chars: [
          { char: '一', start: 0, end: 400 },
          { char: '二', start: 0, end: 400 },
        ],
      }],
    }
    const result = fillMissingTimestamps(track)
    assert.equal(result.filled, 2)
    assert.deepEqual(result.track.lines[0].chars.map(char => char.start), [0, 200])
    assert.equal(result.track.lines[0].chars[1].end, 400)
  })

  it('分离符号时间戳：标点变成零长度停顿点', () => {
    const result = separateSymbolTimestamps(makeTrack())
    const symbol = result.track.lines[0].chars[2]
    assert.equal(result.moved, 1)
    assert.equal(symbol.start, 2000)
    assert.equal(symbol.end, 2000)
    assert.equal(symbol.pause, true)
  })

  it('调整原始时间戳：全轨 / 单行 / 所选字符起', () => {
    const all = adjustRawTimestamps(makeTrack(), 500, 'all')
    assert.equal(all.lines[0].start, 1500)
    assert.equal(all.lines[1].start, 9500)

    const line = adjustRawTimestamps(makeTrack(), 500, 'line', 1)
    assert.equal(line.lines[1].start, 9500)
    assert.equal(line.lines[0].start, 1000)

    const char = adjustRawTimestamps(makeTrack(), 200, 'selected', 0, 1)
    assert.equal(char.lines[0].chars[1].start, 1700)
    assert.equal(char.lines[0].chars[0].start, 1000)
  })

  it('删除时间戳：全部 / 保留行首 / 范围', () => {
    const all = deleteTimestamps(makeTrack(), 'all')
    assert.ok(all.lines[0].chars.every(char => char.start === 1000 && char.end === 3000))

    const keep = deleteTimestamps(makeTrack(), 'keepFirst')
    assert.equal(keep.lines[0].chars[0].start, 1000)
    assert.equal(keep.lines[0].chars[1].start, 1000)

    const range = deleteTimestamps(makeTrack(), 'range', { fromMs: 1400, toMs: 2100 })
    assert.equal(range.lines[0].chars[1].start, 1000)
    assert.equal(range.lines[0].chars[2].start, 1000)
    assert.equal(range.lines[1].chars[0].start, 9000)
  })

  it('自动生成间奏指引：≥4 秒间隙插入 ♪ 停顿行', () => {
    const result = insertInterludeGuides(makeTrack(), 4000)
    assert.equal(result.inserted, 1)
    const inserted = result.track.lines[1]
    assert.equal(inserted.chars[0].char, '♪')
    assert.equal(inserted.chars[0].pause, true)
    assert.equal(inserted.start, 3000)
    assert.equal(inserted.end, 9000)
  })

  it('导唱符：指定行与自动（间奏后首行）', () => {
    const single = insertGuideChars(makeTrack(), 'line', 1)
    assert.equal(single.inserted, 1)
    assert.equal(single.track.lines[1].chars[0].guide, 'note')

    const auto = autoInsertGuideChars(makeTrack())
    assert.equal(auto.inserted, 1)
    assert.equal(auto.track.lines[1].chars[0].guide, 'note')
  })
})

describe('注音与编辑', () => {
  it('批量注音：拼音只覆盖词典内字符，已有注音不覆盖', () => {
    const result = applyRuby(makeTrack(), 'pinyin', 'all')
    assert.ok(result.added >= 2)
    const chars = result.track.lines[0].chars
    assert.equal(chars[0].ruby, 'gu')
    assert.equal(chars[1].ruby, 'shi')

    const again = applyRuby(result.track, 'pinyin', 'all')
    assert.equal(again.added, 0)
  })

  it('罗马字转写与删除', () => {
    const withRuby = applyRuby(makeTrack(), 'pinyin', 'all').track
    // 罗马字转写只处理假名注音，拼音/韩文注音原样保留
    withRuby.lines[0].chars[0].ruby = 'こ'
    const romaji = convertRubyToRomaji(withRuby)
    assert.equal(romaji.track.lines[0].chars[0].ruby, 'ko')

    const removed = deleteRuby(withRuby, 'line', 'any', 0)
    assert.equal(removed.removed, 2)
    assert.equal(removed.track.lines[0].chars[0].ruby, undefined)
    assert.equal(removed.track.lines[1].chars[0].ruby, 'xiao')
  })

  it('修改字符 / 批量替换 / 整行替换', () => {
    const char = replaceChar(makeTrack(), 0, 0, '往')
    assert.equal(char.changed, true)
    assert.equal(char.track.lines[0].chars[0].char, '往')
    assert.equal(char.track.lines[0].chars[0].start, 1000)

    const batch = batchReplace(makeTrack(), '故', '往', 'all')
    assert.equal(batch.replaced, 1)

    const line = replaceLineText(makeTrack(), 1, '新的歌词')
    assert.equal(line.changed, true)
    assert.equal(line.track.lines[1].chars.length, 4)
    assert.equal(line.track.lines[1].start, 9000)
  })
})

describe('演唱者与拼接', () => {
  it('按行应用角色并把 T2 放到副行', () => {
    const result = applySinger(makeTrack(), 'T2', 'all')
    assert.equal(result.applied, 2)
    assert.equal(result.track.lines[0].row, 1)
    assert.equal(result.track.lines[0].chars[0].role, 'T2')
  })

  it('逐行指派角色时循环使用角色列表', () => {
    const result = assignSingersByLine(makeTrack(), ['T1', 'T2'])
    assert.equal(result.lines[0].chars[0].role, 'T1')
    assert.equal(result.lines[1].chars[0].role, 'T2')
  })

  it('拼接项目按累计时长偏移并去重行 id', () => {
    const merged = appendTrack(makeTrack(), makeTrack(), 1000)
    assert.equal(merged.lines.length, 4)
    assert.equal(merged.lines[2].id, 'L1_2')
    assert.equal(merged.lines[2].start, 13000)
  })

  it('打轴统计按行是否已打轴计算覆盖率', () => {
    const stats = timingStats(makeTrack())
    assert.equal(stats.total, 5)
    assert.equal(stats.marked, 5)
    assert.equal(stats.percent, 100)

    const untimed = deleteTimestamps(makeTrack(), 'all')
    assert.equal(timingStats(untimed).marked, 0)
  })
})
