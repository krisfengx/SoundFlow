// 打轴页的批量工具内核：纯函数、返回新 KTrack，便于撤销与单元测试。
// 与 timing.ts 的分工：timing.ts 负责解析/打点/边界；这里负责「菜单里的批量操作」。
import type { KChar, KLine, KTrack } from './types.ts'
import { cloneTrack, shiftTrack } from './timing.ts'

const MIN_CHAR_MS = 1

/* -------------------------------------------------------------------------- */
/* 通用                                                                       */
/* -------------------------------------------------------------------------- */

export type TrackScope = 'all' | 'line' | 'selected'

export interface CharRef {
  lineIndex: number
  charIndex: number
}

function lineChars(line: KLine): KChar[] {
  return line.chars
}

function isSymbol(char: string): boolean {
  return /^[\s，。、！？；：…—·「」『』（）()《》〈〉【】“”‘’"'!?,.;:~\-—+*/\\|<>[\]{}%&@#$^*_=]$/u.test(char)
}

/** 行内时间重排：保证 start 单调、end ≥ start。 */
function reflowLine(line: KLine): void {
  let cursor = line.chars.length ? line.chars[0].start : line.start
  for (const char of line.chars) {
    if (char.start < cursor) char.start = cursor
    char.end = Math.max(char.pause ? char.start : char.start + MIN_CHAR_MS, char.end)
    cursor = char.end
  }
  if (line.chars.length) {
    line.start = line.chars[0].start
    line.end = Math.max(line.end, line.chars[line.chars.length - 1].end)
  }
}

function selectedLines(track: KTrack, scope: TrackScope, lineIndex: number): number[] {
  if (scope === 'all') return track.lines.map((_, index) => index)
  return track.lines[lineIndex] ? [lineIndex] : []
}

/* -------------------------------------------------------------------------- */
/* 时间戳工具                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * 补全时间戳：整行没有真实字级时间（所有字同起点）时按行区间均摊；
 * 个别零长度字补到下一个字起点。返回补了多少个字。
 */
export function fillMissingTimestamps(track: KTrack): { track: KTrack; filled: number } {
  const next = cloneTrack(track)
  let filled = 0
  for (const line of next.lines) {
    if (!line.chars.length) continue
    const starts = new Set(line.chars.map(char => char.start))
    const untimed = starts.size === 1
    if (untimed) {
      const active = line.chars.filter(char => !char.pause)
      const span = Math.max(line.end - line.start, Math.max(active.length, 1) * MIN_CHAR_MS)
      const step = span / Math.max(active.length, 1)
      let index = 0
      for (const char of line.chars) {
        if (char.pause) {
          char.start = line.start + Math.round(Math.min(index, active.length) * step)
          char.end = char.start
          continue
        }
        char.start = line.start + Math.round(index * step)
        char.end = Math.max(char.start + MIN_CHAR_MS, line.start + Math.round((index + 1) * step))
        index += 1
        filled += 1
      }
    } else {
      line.chars.forEach((char, index) => {
        if (char.end > char.start) return
        const following = line.chars[index + 1]
        if (!following) return
        if (char.pause) return
        char.end = Math.max(char.start + MIN_CHAR_MS, following.start)
        filled += 1
      })
    }
    reflowLine(line)
  }
  return { track: next, filled }
}

export interface CompleteTimestampOptions {
  /** 参考项目 CompleteTimestampDialog 的字符类型勾选项。 */
  scopeTypes: string[]
  excludeLinked: boolean
  headOffsetMs: number
  tailOffsetMs: number
}

export const DEFAULT_COMPLETE_OPTIONS: CompleteTimestampOptions = {
  scopeTypes: [
    'kanji', 'hiragana', 'katakana', 'sokuon', 'long_vowel',
    'alphabet', 'hangul', 'number', 'symbol', 'chisai_kana', 'chon',
  ],
  excludeLinked: true,
  headOffsetMs: 150,
  tailOffsetMs: 150,
}

const SMALL_KANA = new Set('ぁぃぅぇぉゃゅょゎァィゥェォャュョヮゕゖ')
const CHON_KANA = new Set('んン')

/** 按参考项目 CharType 的字符分类规则，返回该字命中的类型 key。 */
export function charTypeKeys(char: string): string[] {
  const keys: string[] = []
  if (/[\u4e00-\u9fff]/u.test(char)) keys.push('kanji')
  if (/[\u3041-\u309f]/u.test(char)) keys.push('hiragana')
  if (/[\u30a1-\u30ff]/u.test(char)) keys.push('katakana')
  if (/[っッ]/u.test(char)) keys.push('sokuon')
  if (char === 'ー') keys.push('long_vowel')
  if (/[a-z]/i.test(char)) keys.push('alphabet')
  if (/[\uac00-\ud7af]/u.test(char)) keys.push('hangul')
  if (/[0-9]/u.test(char)) keys.push('number')
  if (isSymbol(char)) keys.push('symbol')
  if (SMALL_KANA.has(char)) keys.push('chisai_kana')
  if (CHON_KANA.has(char)) keys.push('chon')
  return keys
}

/**
 * 可配置补全时间戳（参考项目 `_execute_complete_timestamp`）：
 * 只补勾选类型、可选排除连词，行首用 headOffset 向前推、行尾用 tailOffset 向后推。
 */
export function completeTimestamps(
  track: KTrack,
  options: CompleteTimestampOptions = DEFAULT_COMPLETE_OPTIONS,
): { track: KTrack; filled: number } {
  const next = cloneTrack(track)
  const scope = new Set(options.scopeTypes)
  const head = Math.max(0, Math.round(options.headOffsetMs))
  const tail = Math.max(0, Math.round(options.tailOffsetMs))
  let filled = 0
  for (const line of next.lines) {
    if (!line.chars.length) continue
    const timed = line.chars
      .map((char, index) => (char.start > 0 ? index : -1))
      .filter(index => index >= 0)
    const targets = line.chars
      .map((char, index) => ({ char, index }))
      .filter(({ char, index }) => {
        if (char.start > 0 || char.pause) return false
        if (!charTypeKeys(char.char).some(key => scope.has(key))) return false
        if (options.excludeLinked && (
          char.wordJoin || (index > 0 && line.chars[index - 1].wordJoin)
        )) return false
        return true
      })
    if (!targets.length) continue
    if (!timed.length) {
      const step = Math.max(MIN_CHAR_MS, Math.round((line.end - line.start) / Math.max(1, line.chars.length)))
      targets.forEach(({ char }, order) => {
        char.start = line.start + order * step
        char.end = char.start + step
        filled += 1
      })
      reflowLine(line)
      continue
    }
    for (const { char, index } of targets) {
      const previous = [...timed].reverse().find(anchor => anchor < index)
      const following = timed.find(anchor => anchor > index)
      let time: number
      if (previous !== undefined && following !== undefined) {
        const span = following - previous
        time = line.chars[previous].start
          + Math.round((line.chars[following].start - line.chars[previous].start) * (index - previous) / span)
      } else if (following !== undefined) {
        time = Math.max(0, line.chars[following].start - head * (following - index))
      } else if (previous !== undefined) {
        time = line.chars[previous].end + tail * (index - previous)
      } else {
        time = line.start
      }
      char.start = Math.max(0, Math.round(time))
      char.end = char.start + MIN_CHAR_MS
      filled += 1
    }
    reflowLine(line)
  }
  return { track: next, filled }
}

/**
 * 分离符号时间戳：把标点/符号从相邻字的时间段里剥离成零长度点，
 * 让它们不再占用走字时长。返回处理了多少个符号。
 */
export interface SeparateSymbolOptions {
  preCompMs: number
  postCompMs: number
  forceCopy: boolean
  symbols?: string
}

export const DEFAULT_SEPARATE_OPTIONS: SeparateSymbolOptions = {
  preCompMs: 0,
  postCompMs: 0,
  forceCopy: false,
}

export function separateSymbolTimestamps(
  track: KTrack,
  options: SeparateSymbolOptions = DEFAULT_SEPARATE_OPTIONS,
): { track: KTrack; moved: number } {
  const next = cloneTrack(track)
  const symbols = options.symbols ? new Set(Array.from(options.symbols)) : null
  const isTarget = (value: string) => symbols ? symbols.has(value) : isSymbol(value)
  const pre = Math.max(0, Math.round(options.preCompMs))
  const post = Math.max(0, Math.round(options.postCompMs))
  let moved = 0
  for (const line of next.lines) {
    for (let index = 0; index < line.chars.length; index += 1) {
      const char = line.chars[index]
      if (!isTarget(char.char)) continue
      const previous = [...line.chars.slice(0, index)].reverse().find(item => item.start > 0 && !isTarget(item.char))
      const following = line.chars.slice(index + 1).find(item => item.start > 0 && !isTarget(item.char))
      let point = index > 0 ? line.chars[index - 1].end : char.start
      if (options.forceCopy && previous) {
        point = Math.max(0, previous.end - pre)
      } else if (!following && post) {
        point = Math.max(0, char.start + post)
      } else if (previous && pre) {
        point = Math.max(0, point - pre)
      }
      // 前补偿把前字终点一起收紧，否则 reflowLine 会把符号时间又推回去。
      if (previous && point < previous.end) {
        previous.end = Math.max(previous.start + MIN_CHAR_MS, point)
      }
      if (char.start === point && char.end === point && char.pause) continue
      char.start = point
      char.end = point
      char.pause = true
      moved += 1
    }
    reflowLine(line)
  }
  return { track: next, moved }
}

/** 调整原始时间戳：全轨平移或只平移某行 / 某个字之后的行内时间。 */
export function adjustRawTimestamps(
  track: KTrack,
  deltaMs: number,
  scope: TrackScope,
  lineIndex = 0,
  charIndex = 0,
): KTrack {
  const delta = Math.round(deltaMs)
  if (!delta) return cloneTrack(track)
  if (scope === 'all') return shiftTrack(track, delta)
  const next = cloneTrack(track)
  const line = next.lines[lineIndex]
  if (!line) return next
  const startAt = scope === 'selected' ? Math.max(0, charIndex) : 0
  for (let index = startAt; index < line.chars.length; index += 1) {
    const char = line.chars[index]
    char.start = Math.max(0, char.start + delta)
    char.end = Math.max(char.start + MIN_CHAR_MS, char.end + delta)
  }
  if (startAt === 0) {
    line.start = Math.max(0, line.start + delta)
    line.end = Math.max(line.start + MIN_CHAR_MS, line.end + delta)
  }
  reflowLine(line)
  return next
}

/** 删除时间戳：全部 / 保留行首 / 指定时间范围。 */
export function deleteTimestamps(
  track: KTrack,
  mode: 'all' | 'keepFirst' | 'range',
  range?: { fromMs: number; toMs: number },
): KTrack {
  const next = cloneTrack(track)
  for (const line of next.lines) {
    const from = range ? Math.min(range.fromMs, range.toMs) : Number.NEGATIVE_INFINITY
    const to = range ? Math.max(range.fromMs, range.toMs) : Number.POSITIVE_INFINITY
    line.chars.forEach((char, index) => {
      if (mode === 'keepFirst' && index === 0) return
      if (mode === 'range' && (char.start < from || char.start > to)) return
      char.start = line.start
      char.end = line.end
    })
    if (mode === 'all') {
      line.chars.forEach(char => {
        char.start = line.start
        char.end = line.end
      })
    }
  }
  return next
}

/**
 * 自动生成间奏指引：在相邻两行间隙 ≥ minGapMs 处插入一个 ♪ 停顿行，
 * 让渲染在间奏里显示导唱符号而不是留空。返回插入了多少段。
 */
export function insertInterludeGuides(track: KTrack, minGapMs = 4000): { track: KTrack; inserted: number } {
  const next = cloneTrack(track)
  const result: KLine[] = []
  let inserted = 0
  const sorted = [...next.lines].sort((left, right) => left.start - right.start)
  sorted.forEach((line, index) => {
    result.push(line)
    const following = sorted[index + 1]
    if (!following) return
    const gap = following.start - line.end
    if (gap < minGapMs) return
    inserted += 1
    result.push({
      id: `I${inserted}`,
      chars: [{ char: '♪', start: line.end, end: line.end, guide: 'note', pause: true }],
      start: line.end,
      end: following.start,
      page: line.page,
      row: line.row,
      effect: 'interlude',
    })
  })
  next.lines = result
  return { track: next, inserted }
}

/* -------------------------------------------------------------------------- */
/* 导唱符                                                                     */
/* -------------------------------------------------------------------------- */

/** 给指定范围的行首插导唱符（不改动已有导唱符）。 */
export function insertGuideChars(
  track: KTrack,
  scope: TrackScope,
  lineIndex = 0,
  guide = 'note',
): { track: KTrack; inserted: number } {
  const next = cloneTrack(track)
  let inserted = 0
  for (const index of selectedLines(next, scope, lineIndex)) {
    const line = next.lines[index]
    const first = line.chars.find(char => !char.pause)
    if (!first || first.guide) continue
    first.guide = guide
    inserted += 1
  }
  return { track: next, inserted }
}

/** 自动插入导唱符：在间奏后的第一行行首插导唱符。 */
export function autoInsertGuideChars(track: KTrack, guide = 'note'): { track: KTrack; inserted: number } {
  const next = cloneTrack(track)
  const lines = [...next.lines].sort((left, right) => left.start - right.start)
  let inserted = 0
  lines.forEach((line, index) => {
    const previous = lines[index - 1]
    if (!previous) return
    if (line.start - previous.end < 3000) return
    const first = line.chars.find(char => !char.pause)
    if (!first || first.guide) return
    first.guide = guide
    inserted += 1
  })
  return { track: next, inserted }
}

/* -------------------------------------------------------------------------- */
/* 注音                                                                       */
/* -------------------------------------------------------------------------- */

export type RubyKind = 'kana' | 'romaji' | 'pinyin' | 'katakana' | 'korean'

const KANA_ROMAJI: Record<string, string> = {
  あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o',
  か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko',
  さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so',
  た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
  な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no',
  は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
  ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo',
  や: 'ya', ゆ: 'yu', よ: 'yo',
  ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro',
  わ: 'wa', を: 'o', ん: 'n',
  が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go',
  ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo',
  だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do',
  ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo',
  ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po',
  ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o', っ: '', ゃ: 'ya', ゅ: 'yu', ょ: 'yo', ー: '-',
}

const PINYIN: Record<string, string> = {
  爱: 'ai', 在: 'zai', 西: 'xi', 元: 'yuan', 前: 'qian', 古: 'gu', 巴: 'ba', 比: 'bi', 伦: 'lun',
  王: 'wang', 颁: 'ban', 布: 'bu', 了: 'le', 汉: 'han', 摩: 'mo', 拉: 'la', 法: 'fa', 典: 'dian',
  刻: 'ke', 黑: 'hei', 色: 'se', 玄: 'xuan', 武: 'wu', 岩: 'yan', 距: 'ju', 今: 'jin', 已: 'yi',
  经: 'jing', 三: 'san', 千: 'qian', 七: 'qi', 百: 'bai', 多: 'duo', 年: 'nian', 你: 'ni', 橱: 'chu',
  窗: 'chuang', 凝: 'ning', 视: 'shi', 碑: 'bei', 文: 'wen', 的: 'de', 字: 'zi', 眼: 'yan', 我: 'wo',
  却: 'que', 旁: 'pang', 静: 'jing', 欣: 'xin', 赏: 'shang', 那: 'na', 张: 'zhang', 深: 'shen', 脸: 'lian',
  祭: 'ji', 司: 'si', 神: 'shen', 殿: 'dian', 征: 'zheng', 战: 'zhan', 一: 'yi', 二: 'er', 四: 'si',
  五: 'wu', 六: 'liu', 八: 'ba', 九: 'jiu', 十: 'shi', 心: 'xin', 花: 'hua', 风: 'feng', 月: 'yue',
  梦: 'meng', 空: 'kong', 声: 'sheng', 歌: 'ge', 春: 'chun', 夏: 'xia', 秋: 'qiu', 冬: 'dong', 人: 'ren',
  故: 'gu', 事: 'shi', 小: 'xiao', 黄: 'huang', 往: 'wang', 新: 'xin', 们: 'men',
}

const KOREAN: Record<string, string> = {
  사: 'sa', 랑: 'rang', 해: 'hae', 요: 'yo', 안: 'an', 녕: 'nyeong', 하: 'ha', 세: 'se',
  나: 'na', 는: 'neun', 너: 'neo', 를: 'reul',
}

/** 参考项目 dict_candidate_dialog 的本地候补：优先假名/拼音/韩文词典。 */
export function rubyCandidates(text: string): string {
  return Array.from(String(text ?? ''))
    .map(char => KANA_ROMAJI[char] || PINYIN[char] || KOREAN[char] || '')
    .filter(Boolean)
    .join(',')
}

function toKatakana(text: string): string {
  return Array.from(text).map((char) => {
    const code = char.codePointAt(0) ?? 0
    // 平假名 U+3041–U+3096 → 片假名 +0x60
    if (code >= 0x3041 && code <= 0x3096) return String.fromCodePoint(code + 0x60)
    return char
  }).join('')
}

function toRomaji(kana: string): string {
  return Array.from(kana).map(char => KANA_ROMAJI[char] ?? '').join('')
}

export interface RubyOptions {
  /** 含节奏点：也给 pause 字符加注音 */
  withBeat?: boolean
  lineIndex?: number
  charIndex?: number
}

/**
 * 批量注音：kana 用内置假名词典，romaji 由假名转写，拼音/片假名/韩文走内置常用表。
 * 已有注音不覆盖，返回新增数量与被跳过的数量。
 */
export function applyRuby(
  track: KTrack,
  kind: RubyKind,
  scope: TrackScope,
  options: RubyOptions = {},
): { track: KTrack; added: number; skipped: number } {
  const next = cloneTrack(track)
  let added = 0
  let skipped = 0
  const withBeat = options.withBeat === true
  const targets = scope === 'selected' && options.charIndex !== undefined
    ? [{ lineIndex: options.lineIndex ?? 0, charIndex: options.charIndex }]
    : selectedLines(next, scope, options.lineIndex ?? 0).map(lineIndex => ({ lineIndex, charIndex: -1 }))

  for (const target of targets) {
    const line = next.lines[target.lineIndex]
    if (!line) continue
    const chars = target.charIndex >= 0 ? line.chars.slice(target.charIndex, target.charIndex + 1) : line.chars
    for (const char of chars) {
      if (char.pause && !withBeat) { skipped += 1; continue }
      if (char.ruby) { skipped += 1; continue }
      let ruby = ''
      if (kind === 'kana') ruby = KANA_ROMAJI[char.char] ? char.char : ''
      else if (kind === 'romaji') ruby = toRomaji(char.ruby || char.char)
      else if (kind === 'pinyin') ruby = PINYIN[char.char] || ''
      else if (kind === 'katakana') ruby = toKatakana(char.ruby || (KANA_ROMAJI[char.char] ? char.char : ''))
      else if (kind === 'korean') ruby = KOREAN[char.char] || ''
      if (!ruby) { skipped += 1; continue }
      char.ruby = ruby
      added += 1
    }
  }
  return { track: next, added, skipped }
}

/** 删除注音：按类型 / 选中行 / 所选字符。kind 为 any 时删除全部。 */
export function deleteRuby(
  track: KTrack,
  mode: 'kind' | 'line' | 'char',
  kind: RubyKind | 'any' = 'any',
  lineIndex = 0,
  charIndex = 0,
): { track: KTrack; removed: number } {
  const next = cloneTrack(track)
  let removed = 0
  const matches = (char: KChar) => {
    if (!char.ruby) return false
    if (kind === 'any') return true
    if (kind === 'romaji') return /^[a-z\-]+$/i.test(char.ruby)
    if (kind === 'pinyin') return /^[a-z]+$/i.test(char.ruby) && Boolean(PINYIN[char.char])
    if (kind === 'katakana') return /^[\u30A0-\u30FFー]+$/u.test(char.ruby)
    if (kind === 'korean') return /^[a-z]+$/i.test(char.ruby) && Boolean(KOREAN[char.char])
    return /^[\u3040-\u309Fー]+$/u.test(char.ruby)
  }
  const targets = mode === 'line'
    ? [{ lineIndex, charIndex: -1 }]
    : mode === 'char'
      ? [{ lineIndex, charIndex }]
      : next.lines.map((_, index) => ({ lineIndex: index, charIndex: -1 }))
  for (const target of targets) {
    const line = next.lines[target.lineIndex]
    if (!line) continue
    const chars = target.charIndex >= 0 ? line.chars.slice(target.charIndex, target.charIndex + 1) : line.chars
    for (const char of chars) {
      if (!matches(char)) continue
      delete char.ruby
      removed += 1
    }
  }
  return { track: next, removed }
}

/** 全部转为罗马字：把已有假名注音转写成罗马音，没有注音的假名词按词典补。 */
export function convertRubyToRomaji(track: KTrack): { track: KTrack; converted: number } {
  const next = cloneTrack(track)
  let converted = 0
  for (const line of next.lines) {
    for (const char of line.chars) {
      const source = char.ruby || (KANA_ROMAJI[char.char] ? char.char : '')
      if (!source) continue
      const romaji = toRomaji(source)
      if (!romaji) continue
      char.ruby = romaji
      converted += 1
    }
  }
  return { track: next, converted }
}

/* -------------------------------------------------------------------------- */
/* 编辑管理                                                                   */
/* -------------------------------------------------------------------------- */

/** 修改所选字符文本（保留时间与注音）。 */
export function replaceChar(
  track: KTrack,
  lineIndex: number,
  charIndex: number,
  text: string,
): { track: KTrack; changed: boolean } {
  const next = cloneTrack(track)
  const line = next.lines[lineIndex]
  const char = line?.chars[charIndex]
  const value = String(text ?? '')
  if (!char || !value) return { track: next, changed: false }
  if (char.char === value) return { track: next, changed: false }
  char.char = value
  return { track: next, changed: true }
}

/** 批量变更：在范围内把 from 替换成 to（可跨行）。 */
export interface BatchCharEdit {
  ruby?: string
  checkpoints?: number[]
  wordJoin?: boolean
  sentenceEnd?: boolean
}

/** 批量变更：支持多字搜索，等长替换保留时间，不等长替换重排该词区间。 */
export function batchReplace(
  track: KTrack,
  from: string,
  to: string,
  scope: TrackScope,
  lineIndex = 0,
  edits: BatchCharEdit[] = [],
): { track: KTrack; replaced: number } {
  const next = cloneTrack(track)
  const fromUnits = Array.from(String(from ?? ''))
  if (!fromUnits.length) return { track: next, replaced: 0 }
  const toUnits = Array.from(String(to ?? from ?? ''))
  const applyDetail = (char: KChar, detail: BatchCharEdit | undefined) => {
    if (!detail) return
    if (detail.ruby !== undefined) {
      if (detail.ruby) char.ruby = detail.ruby
      else delete char.ruby
    }
    if (detail.checkpoints !== undefined) char.checkpoints = [...new Set(detail.checkpoints.filter(value => value > 0))].sort((a, b) => a - b)
    if (detail.wordJoin !== undefined) {
      if (detail.wordJoin) char.wordJoin = true
      else delete char.wordJoin
    }
    if (detail.sentenceEnd !== undefined) {
      if (detail.sentenceEnd) char.sentenceEnd = true
      else delete char.sentenceEnd
    }
  }
  let replaced = 0
  for (const index of selectedLines(next, scope, lineIndex)) {
    const chars = next.lines[index].chars
    for (let position = 0; position < chars.length;) {
      const matched = fromUnits.every((unit, offset) => chars[position + offset]?.char === unit)
      if (!matched) {
        position += 1
        continue
      }
      const start = chars[position].start
      const end = chars[position + fromUnits.length - 1].end
      if (toUnits.length === fromUnits.length) {
        toUnits.forEach((unit, offset) => {
          const char = chars[position + offset]
          char.char = unit
          applyDetail(char, edits[offset])
        })
        position += toUnits.length
      } else {
        const span = Math.max(MIN_CHAR_MS, end - start)
        const step = span / toUnits.length
        const inserted = toUnits.map((unit, offset) => {
          const charStart = start + Math.round(offset * step)
          const char: KChar = {
            char: unit,
            start: charStart,
            end: Math.max(charStart + MIN_CHAR_MS, start + Math.round((offset + 1) * step)),
          }
          applyDetail(char, edits[offset])
          return char
        })
        chars.splice(position, fromUnits.length, ...inserted)
        position += inserted.length
      }
      replaced += 1
    }
    reflowLine(next.lines[index])
  }
  return { track: next, replaced }
}

/** 修改选中行：整行文本替换，时间按字数重新均摊。 */
export function replaceLineText(
  track: KTrack,
  lineIndex: number,
  text: string,
): { track: KTrack; changed: boolean } {
  const next = cloneTrack(track)
  const line = next.lines[lineIndex]
  const units = Array.from(String(text ?? '')).filter(char => !/\s/u.test(char))
  if (!line || !units.length) return { track: next, changed: false }
  const span = Math.max(line.end - line.start, units.length * MIN_CHAR_MS)
  const step = span / units.length
  line.chars = units.map((char, index) => ({
    char,
    start: line.start + Math.round(index * step),
    end: Math.max(line.start + Math.round(index * step) + MIN_CHAR_MS, line.start + Math.round((index + 1) * step)),
  }))
  return { track: next, changed: true }
}

/* -------------------------------------------------------------------------- */
/* 演唱者                                                                     */
/* -------------------------------------------------------------------------- */

/** 给指定行应用演唱者角色；row 决定渲染在 T1 行还是 T2 行。 */
export function applySinger(
  track: KTrack,
  roleId: string,
  scope: TrackScope,
  lineIndex = 0,
): { track: KTrack; applied: number } {
  const next = cloneTrack(track)
  let applied = 0
  for (const index of selectedLines(next, scope, lineIndex)) {
    const line = next.lines[index]
    line.row = roleId === 'T2' ? 1 : 0
    for (const char of line.chars) {
      char.role = roleId
    }
    applied += 1
  }
  return { track: next, applied }
}

/** 按行设置演唱者：用角色 id 数组逐行指派，越界时循环。 */
export function assignSingersByLine(track: KTrack, roleIds: string[]): KTrack {
  const next = cloneTrack(track)
  if (!roleIds.length) return next
  next.lines.forEach((line, index) => {
    const roleId = roleIds[index % roleIds.length]
    line.row = roleId === 'T2' ? 1 : 0
    for (const char of line.chars) {
      char.role = roleId
    }
  })
  return next
}

/** 把某个角色的行首时间戳序列化成间奏指引需要的行号列表（供 UI 提示）。 */
export function linesWithRole(track: KTrack, roleId: string): number[] {
  return track.lines
    .map((line, index) => (line.chars[0]?.role === roleId ? index : -1))
    .filter(index => index >= 0)
}

/** 多项目拼接：把另一条 track 的行追加到末尾，并按累计时长偏移时间。 */
export function appendTrack(base: KTrack, extra: KTrack, gapMs = 0): KTrack {
  const next = cloneTrack(base)
  const tail = next.lines.reduce((max, line) => Math.max(max, line.end), 0)
  const offset = tail + Math.max(0, Math.round(gapMs))
  const used = new Set(next.lines.map(line => line.id))
  for (const line of extra.lines) {
    let id = line.id
    let serial = 2
    while (used.has(id)) {
      id = `${line.id}_${serial}`
      serial += 1
    }
    used.add(id)
    next.lines.push({
      ...line,
      id,
      start: line.start + offset,
      end: line.end + offset,
      chars: line.chars.map(char => ({ ...char, start: char.start + offset, end: char.end + offset })),
    })
  }
  return next
}

/** 统计：已打轴字数 / 总字数 / 覆盖率，状态栏与进度条共用。 */
export function timingStats(track: KTrack): { marked: number; total: number; percent: number } {
  let total = 0
  let marked = 0
  for (const line of track.lines) {
    const starts = new Set(line.chars.map(char => char.start))
    const untimed = starts.size <= 1
    for (const char of line.chars) {
      total += 1
      if (!untimed && char.end > char.start) marked += 1
    }
  }
  return { marked, total, percent: total ? Math.round(marked / total * 100) : 0 }
}

export { isSymbol as isSymbolChar, lineChars }
