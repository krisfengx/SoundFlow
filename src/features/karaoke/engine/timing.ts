// 逐字打轴内核：纯函数、毫秒整数、所有函数返回新对象（便于 undo/redo）。
// 支持的输入：普通 LRC、增强 LRC（<mm:ss.xx> 逐字）、Nicokara LRC 变体。
import type { KChar, KLine, KRole, KTrack } from './types.ts'
import { DEFAULT_ROLES } from './types.ts'

const TIME_TAG_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
const WORD_TAG_RE = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g
const OFFSET_RE = /\[offset:\s*([+-]?\d+)\s*\]/i
const ROLE_TAG_RE = /\[(T\d+|v\d+|V\d+|Shared)\]/gi
const MIN_CHAR_MS = 1
const DEFAULT_LINE_MS = 5000
const PAUSE_CHARS = new Set(['^', '…', '—'])

interface WordMark {
  char: string
  start: number
  ruby?: string
  role?: string
  pause?: boolean
  guide?: string
}

interface ParsedRow {
  start: number
  marks: WordMark[]
  text: string
  role?: string
  translation?: string
  page: number
  row: number
}

interface ParseOptions {
  nicokara: boolean
  name: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toInt(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? Math.round(num) : fallback
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), high)
}

function fractionMs(fraction: string | undefined): number {
  if (!fraction) return 0
  if (fraction.length === 1) return Number(fraction) * 100
  if (fraction.length === 2) return Number(fraction) * 10
  return Number(fraction.slice(0, 3))
}

function clockMs(source: string): number {
  const match = /^(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?$/.exec(source)
  if (!match) return 0
  return (Number(match[1]) * 60 + Number(match[2])) * 1000 + fractionMs(match[3])
}

function scanTags(re: RegExp, text: string): Array<{ start: number; end: number; ms: number }> {
  re.lastIndex = 0
  const found: Array<{ start: number; end: number; ms: number }> = []
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    found.push({
      start: match.index,
      end: match.index + match[0].length,
      ms: clockMs(`${match[1]}:${match[2]}${match[3] ? `.${match[3]}` : ''}`),
    })
  }
  return found
}

/** LRC 时间戳格式：mm:ss.xx（两位厘秒），负数按 0 处理。 */
export function formatLrcTime(ms: number): string {
  const total = Math.max(0, toInt(ms))
  const minutes = Math.floor(total / 60000)
  const seconds = Math.floor((total % 60000) / 1000)
  const centis = Math.floor((total % 1000) / 10)
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centis).padStart(2, '0')}`
}

function cloneRole(role: KRole): KRole {
  return { ...role }
}

/** 由任意来源规整为 KTrack；保留已有字段，只补缺失字段。 */
export function normalizeTrack(raw: unknown): KTrack {
  const source = isRecord(raw) ? raw : {}
  const roles = Array.isArray(source.roles)
    ? source.roles.filter(isRecord).map((role) => ({
        id: String(role.id ?? ''),
        name: String(role.name ?? ''),
        color: String(role.color ?? '#ffffff'),
        ...(role.beforeColor !== undefined ? { beforeColor: String(role.beforeColor) } : {}),
        ...(role.outline !== undefined ? { outline: String(role.outline) } : {}),
        ...(role.rubyColor !== undefined ? { rubyColor: String(role.rubyColor) } : {}),
        ...(role.group !== undefined ? { group: String(role.group) } : {}),
        ...(role.enabled !== undefined ? { enabled: Boolean(role.enabled) } : {}),
      }))
    : DEFAULT_ROLES.map(cloneRole)
  const lines = Array.isArray(source.lines)
    ? source.lines.filter(isRecord).map((line, index) => normalizeLine(line, index))
    : []
  return {
    id: String(source.id ?? 'track'),
    name: String(source.name ?? ''),
    ...(source.language !== undefined ? { language: String(source.language) } : {}),
    lines,
    roles,
  }
}

function normalizeChar(raw: Record<string, unknown>): KChar {
  const start = Math.max(0, toInt(raw.start))
  const pause = Boolean(raw.pause)
  const end = Math.max(pause ? start : start + MIN_CHAR_MS, toInt(raw.end, start + MIN_CHAR_MS))
  return {
    char: String(raw.char ?? raw.text ?? ''),
    start,
    end,
    ...(raw.ruby !== undefined && raw.ruby !== null ? { ruby: String(raw.ruby) } : {}),
    ...(raw.role !== undefined && raw.role !== null ? { role: String(raw.role) } : {}),
    ...(raw.pause ? { pause: true } : {}),
    ...(raw.guide !== undefined && raw.guide !== null ? { guide: String(raw.guide) } : {}),
    ...(Array.isArray(raw.checkpoints)
      ? { checkpoints: [...new Set(raw.checkpoints.map(value => Math.max(0, toInt(value))).filter(value => value > 0))].sort((a, b) => a - b) }
      : {}),
    ...(raw.sentenceEnd ? { sentenceEnd: true } : {}),
    ...(raw.wordJoin ? { wordJoin: true } : {}),
    ...(raw.needsGuide ? { needsGuide: true } : {}),
  }
}

function normalizeLine(raw: Record<string, unknown>, index: number): KLine {
  const chars = Array.isArray(raw.chars)
    ? raw.chars.filter(isRecord).map(normalizeChar)
    : []
  const start = Math.max(0, toInt(raw.start))
  const end = Math.max(start + MIN_CHAR_MS, toInt(raw.end, start + MIN_CHAR_MS))
  return {
    id: String(raw.id ?? `L${index + 1}`),
    chars,
    start,
    end,
    page: Math.max(1, toInt(raw.page, 1)),
    row: Math.max(0, toInt(raw.row)),
    ...(raw.translation !== undefined && raw.translation !== null ? { translation: String(raw.translation) } : {}),
    ...(raw.effect !== undefined && raw.effect !== null ? { effect: String(raw.effect) } : {}),
  }
}

/** 深拷贝（走一遍规整，不共享任何嵌套引用）。 */
export function cloneTrack(track: KTrack): KTrack {
  return normalizeTrack(track)
}

export function makeEmptyTrack(name = ''): KTrack {
  return { id: 'track', name, lines: [], roles: DEFAULT_ROLES.map(cloneRole) }
}

function addRubyPairs(dict: Record<string, string>, spec: string): void {
  const pairs = /(\S)\s*(?:=>|=|→)\s*([^\s,;]+)/g
  let match: RegExpExecArray | null
  while ((match = pairs.exec(spec)) !== null) dict[match[1]] = match[2]
}

function collectAnnotations(text: string, dict: Record<string, string>): void {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!/^@ruby/i.test(line)) continue
    addRubyPairs(dict, line.replace(/^@ruby\s*:?\s*/i, ''))
  }
}

function normalizeRoleTag(tag: string): string {
  const upper = tag.replace(/^\[|\]$/g, '').toUpperCase()
  if (upper === 'SHARED') return 'T2'
  if (/^V\d+$/.test(upper)) return `T${upper.slice(1)}`
  return upper
}

interface CleanedBody {
  body: string
  role?: string
  ruby: Record<string, string>
  sharedAfter: number
}

/** 剥离 Nicokara 的演唱者标签、@Ruby 注音、Shared 共享块标记。 */
function cleanNicokaraBody(body: string): CleanedBody {
  const ruby: Record<string, string> = {}
  let role: string | undefined
  let cleaned = body.replace(ROLE_TAG_RE, (_match, tag: string) => {
    role = normalizeRoleTag(tag)
    return ''
  })
  cleaned = cleaned.replace(/@ruby\s*:?\s*([^\[<]+)/gi, (_match, spec: string) => {
    addRubyPairs(ruby, spec)
    return ''
  })
  const shared = /\bshared\b/i.exec(cleaned)
  let sharedAfter = -1
  if (shared) {
    const prefix = cleaned.slice(0, shared.index).replace(WORD_TAG_RE, '')
    sharedAfter = Array.from(prefix).filter(ch => !/\s/u.test(ch)).length
    cleaned = cleaned.slice(0, shared.index) + cleaned.slice(shared.index + shared[0].length)
  }
  return { body: cleaned, role, ruby, sharedAfter }
}

function pushMark(marks: WordMark[], text: string, start: number, rubyDict: Record<string, string>): void {
  for (const ch of Array.from(text)) {
    if (/\s/u.test(ch)) continue
    const mark: WordMark = { char: ch, start }
    if (PAUSE_CHARS.has(ch)) mark.pause = true
    const ruby = rubyDict[ch]
    if (ruby) mark.ruby = ruby
    marks.push(mark)
  }
}

/** 从行体中收集 <mm:ss.xx> 逐字标记；标记前的文本归到 defaultStart。 */
function collectWordMarks(body: string, defaultStart: number, rubyDict: Record<string, string>): WordMark[] {
  const tags = scanTags(WORD_TAG_RE, body)
  if (!tags.length) {
    const marks: WordMark[] = []
    pushMark(marks, body, defaultStart, rubyDict)
    return marks
  }
  const marks: WordMark[] = []
  let position = 0
  let currentStart: number | null = null
  for (const tag of tags) {
    const before = body.slice(position, tag.start)
    if (currentStart === null) pushMark(marks, before, defaultStart, rubyDict)
    else pushMark(marks, before, currentStart, rubyDict)
    currentStart = tag.ms
    position = tag.end
  }
  if (currentStart !== null) pushMark(marks, body.slice(position), currentStart, rubyDict)
  return marks
}

function stripWordTags(body: string): string {
  WORD_TAG_RE.lastIndex = 0
  return body.replace(WORD_TAG_RE, '').trim()
}

/** 把行区间均摊到非 pause 字符；pause 字符落在当前推进点且不推进。 */
function spreadMarks(marks: WordMark[], start: number, end: number): KChar[] {
  const active = marks.filter(mark => !mark.pause)
  const count = Math.max(active.length, 1)
  const span = Math.max(end - start, count * MIN_CHAR_MS)
  const step = span / count
  const activeEnds = new Map<WordMark, number>()
  active.forEach((mark, index) => activeEnds.set(mark, start + Math.round((index + 1) * step)))
  let nextActive = 0
  return marks.map((mark) => {
    const charStart = activeEnds.has(mark)
      ? start + Math.round(nextActive++ * step)
      : start + Math.round(Math.min(nextActive, active.length) * step)
    const charEnd = activeEnds.has(mark)
      ? Math.max(charStart + MIN_CHAR_MS, activeEnds.get(mark) ?? charStart + MIN_CHAR_MS)
      : charStart
    const out: KChar = { char: mark.char, start: charStart, end: charEnd }
    if (mark.ruby) out.ruby = mark.ruby
    if (mark.role) out.role = mark.role
    if (mark.pause) out.pause = true
    if (mark.guide) out.guide = mark.guide
    return out
  })
}

/** 有显式字时间时：钳到行区间内，保证 start/end 单调不倒退。 */
function normalizeMarkedChars(marks: WordMark[], start: number, end: number): KChar[] {
  if (!marks.length) return []
  const working = marks.map(mark => ({ ...mark, start: clamp(mark.start, start, end - MIN_CHAR_MS) }))
  let cursor = start
  for (const mark of working) {
    if (mark.start < cursor) mark.start = cursor
    cursor = mark.start
  }
  const starts: number[] = new Array(working.length)
  for (let index = 0; index < working.length;) {
    let next = index + 1
    while (next < working.length && working[next].start === working[index].start) next += 1
    const groupStart = working[index].start
    const afterGroup = working[next]
    const groupEnd = afterGroup ? afterGroup.start : end
    const span = Math.max(groupEnd - groupStart, (next - index) * MIN_CHAR_MS)
    const step = span / (next - index)
    for (let cursor = index; cursor < next; cursor += 1) {
      starts[cursor] = groupStart + Math.round((cursor - index) * step)
    }
    index = next
  }
  const chars: KChar[] = []
  for (let index = 0; index < working.length; index += 1) {
    const mark = working[index]
    const charStart = starts[index]
    const charEnd = Math.max(charStart + MIN_CHAR_MS, index + 1 < working.length ? starts[index + 1] : end)
    const out: KChar = { char: mark.char, start: charStart, end: charEnd }
    if (mark.ruby) out.ruby = mark.ruby
    if (mark.role) out.role = mark.role
    if (mark.pause) out.pause = true
    if (mark.guide) out.guide = mark.guide
    chars.push(out)
  }
  return chars
}

function parseLrcLike(text: string, options: ParseOptions): KTrack {
  const source = String(text ?? '')
  const offsetMatch = OFFSET_RE.exec(source)
  const offset = offsetMatch ? toInt(offsetMatch[1]) : 0
  const titleMatch = /\[ti:\s*([^\]]+)\]/i.exec(source)
  const languageMatch = /\[(?:la|language):\s*([^\]]+)\]/i.exec(source)
  const rubyDict: Record<string, string> = {}
  collectAnnotations(source, rubyDict)

  const rows: ParsedRow[] = []
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const tags = scanTags(TIME_TAG_RE, line)
    if (!tags.length) continue
    let body = line.slice(tags[tags.length - 1].end).trim()
    if (!body) continue
    // @Ruby 注释行（带或不带时间标签）只贡献注音，不生成歌词行。
    if (/^@ruby/i.test(body)) {
      addRubyPairs(rubyDict, body.replace(/^@ruby\s*:?\s*/i, ''))
      continue
    }
    let role: string | undefined
    let sharedAfter = -1
    let localRuby: Record<string, string> = {}
    if (options.nicokara) {
      ROLE_TAG_RE.lastIndex = 0
      const inlineRoles = line.match(ROLE_TAG_RE)
      if (inlineRoles?.length) role = normalizeRoleTag(inlineRoles[inlineRoles.length - 1])
      const cleaned = cleanNicokaraBody(body)
      body = cleaned.body
      role = cleaned.role ?? role
      sharedAfter = cleaned.sharedAfter
      localRuby = cleaned.ruby
    }
    const plain = stripWordTags(body)
    WORD_TAG_RE.lastIndex = 0
    const hasWordTags = WORD_TAG_RE.test(body)
    WORD_TAG_RE.lastIndex = 0
    const marks = hasWordTags
      ? collectWordMarks(body, Math.max(0, tags[0].ms - offset), { ...rubyDict, ...localRuby })
      : []
    marks.forEach((mark, index) => {
      if (role) mark.role = role
      if (sharedAfter >= 0 && index >= sharedAfter && !mark.role) mark.role = 'T2'
    })
    const translation = plain.startsWith('//') ? plain.slice(2).trim() : undefined
    const textValue = translation ? '' : plain
    if (!marks.length && !textValue) continue
    for (const tag of tags) {
      rows.push({
        start: Math.max(0, tag.ms - offset),
        marks: translation ? [] : marks.map(mark => ({ ...mark })),
        text: textValue,
        ...(translation ? { translation } : {}),
        ...(role ? { role } : {}),
        page: 1,
        row: 0,
      })
    }
  }

  rows.sort((left, right) => left.start - right.start)
  const starts = Array.from(new Set(rows.map(row => row.start)))
  const endForStart = new Map<number, number>()
  starts.forEach((value, index) => {
    const next = starts[index + 1]
    endForStart.set(value, next !== undefined ? Math.max(next, value + MIN_CHAR_MS) : value + DEFAULT_LINE_MS)
  })

  const lines: KLine[] = rows.map((row, index) => {
    const start = row.start
    let end = Math.max(endForStart.get(start) ?? start + DEFAULT_LINE_MS, start + MIN_CHAR_MS)
    const lastExplicit = row.marks.length ? row.marks[row.marks.length - 1].start : 0
    end = Math.max(end, lastExplicit + MIN_CHAR_MS)
    const chars = row.marks.length
      ? normalizeMarkedChars(row.marks, start, end)
      : spreadMarks(Array.from(row.text).filter(ch => !/\s/u.test(ch)).map(ch => ({ char: ch, start })), start, end)
    if (row.role) for (const char of chars) if (!char.role) char.role = row.role
    if (chars.length) end = Math.max(end, chars[chars.length - 1].end)
    const line: KLine = {
      id: `L${index + 1}`,
      chars,
      start,
      end,
      page: row.page,
      row: row.row,
    }
    if (row.translation) line.translation = row.translation
    return line
  })

  return {
    id: 'track',
    name: titleMatch ? titleMatch[1].trim() : options.name,
    ...(languageMatch ? { language: languageMatch[1].trim() } : {}),
    lines,
    roles: DEFAULT_ROLES.map(cloneRole),
  }
}

/** 解析普通/增强 LRC。多时间戳行展开，[offset:±N] 全局生效，无逐字时间则均摊。 */
export function parseLrc(text: string): KTrack {
  return parseLrcLike(text, { nicokara: false, name: 'LRC 歌词' })
}

/** 解析 Nicokara 逐字 LRC 变体（[T1]/[v1] 角色、Shared 共享块、@Ruby 注音、停顿符）。 */
export function parseNicokara(text: string): KTrack {
  return parseLrcLike(text, { nicokara: true, name: 'Nicokara 歌词' })
}

/**
 * 解析「搜索歌词导出的逐字 LRC」：每行 `[mm:ss.xxx]字[mm:ss.xxx]字…`。
 * 同时兼容 `字@注音` 与 `[ti:...]` 标题元数据。
 */
export function parseBracketWordLrc(text: string): KTrack {
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  const stampRe = /\[(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?\]/g
  const metadata = /^\[(?:ti|tt|ar|al|by|offset|length|re|ve|aj|tool):/i
  const lines: KLine[] = []
  let name = '逐字 LRC 歌词'
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || metadata.test(line)) {
      const title = /^\[(?:ti|tt):([^\]]+)\]/i.exec(line)
      if (title?.[1]?.trim()) name = title[1].trim()
      continue
    }
    stampRe.lastIndex = 0
    const matches = [...line.matchAll(stampRe)]
    if (matches.length < 2) continue
    const chars: KChar[] = []
    for (let index = 0; index < matches.length; index += 1) {
      const match = matches[index]
      const from = (match.index ?? 0) + match[0].length
      const to = index + 1 < matches.length ? matches[index + 1].index ?? line.length : line.length
      const segment = line.slice(from, to).trim()
      if (!segment) continue
      const [body, ruby] = segment.split('@', 2)
      const start = toInt(match[1]) * 60000 + toInt(match[2]) * 1000
        + Math.round(toInt(match[3]) / Math.max(1, Math.pow(10, match[3]?.length ?? 3)) * 1000)
      const end = index + 1 < matches.length
        ? toInt(matches[index + 1][1]) * 60000 + toInt(matches[index + 1][2]) * 1000
          + Math.round(toInt(matches[index + 1][3]) / Math.max(1, Math.pow(10, matches[index + 1][3]?.length ?? 3)) * 1000)
        : start + MIN_CHAR_MS
      for (const char of Array.from(body)) {
        chars.push({ char, start, end: Math.max(start + MIN_CHAR_MS, end), ...(ruby ? { ruby } : {}) })
      }
    }
    if (!chars.length) continue
    const start = chars[0].start
    const end = Math.max(...chars.map(char => char.end))
    lines.push({
      id: `L${lines.length + 1}`,
      chars,
      start,
      end,
      page: 1,
      row: 0,
    })
  }
  return normalizeTrack({ id: 'track', name, lines, roles: DEFAULT_ROLES })
}

/** 导出增强 LRC：每行 `[mm:ss.xx]<mm:ss.xx>字<...>字`。 */
export function toEnhancedLrc(track: KTrack): string {
  const lines = [...track.lines].sort((left, right) => left.start - right.start)
  return lines.map((line) => {
    const body = line.chars.map(char => `<${formatLrcTime(char.start)}>${char.char}`).join('')
    return `[${formatLrcTime(line.start)}]${body}`
  }).join('\n') + (lines.length ? '\n' : '')
}

/** 完整保真序列化。 */
export function toJson(track: KTrack): string {
  return JSON.stringify(normalizeTrack(track), null, 2)
}

/** 从 JSON 还原；字段缺失时补默认值。 */
export function fromJson(text: string): KTrack {
  try {
    return normalizeTrack(JSON.parse(String(text ?? '')))
  } catch {
    return makeEmptyTrack()
  }
}

function normalizeLineTimes(line: KLine): void {
  for (let index = 0; index < line.chars.length; index += 1) {
    const char = line.chars[index]
    char.start = Math.max(0, char.start)
    const minimum = char.pause ? char.start : char.start + MIN_CHAR_MS
    char.end = Math.max(minimum, char.end)
    if (index > 0) {
      const previous = line.chars[index - 1]
      if (char.start < previous.end) char.start = previous.end
      char.end = Math.max(char.pause ? char.start : char.start + MIN_CHAR_MS, char.end)
    }
  }
  if (line.chars.length) {
    line.start = line.chars[0].start
    line.end = Math.max(line.end, line.chars[line.chars.length - 1].end)
  }
}

/** 给某字打时间点：同步相邻字边界，并保持行内时间单调不倒退。 */
export function punchChar(track: KTrack, lineId: string, charIndex: number, timeMs: number): KTrack {
  const next = cloneTrack(track)
  const line = next.lines.find(item => item.id === lineId)
  if (!line || !line.chars.length) return next
  const index = clamp(toInt(charIndex), 0, line.chars.length - 1)
  const target = line.chars[index]
  const previous = line.chars[index - 1]
  const following = line.chars[index + 1]
  const value = Math.max(previous ? previous.start + MIN_CHAR_MS : 0, Math.max(0, toInt(timeMs)))
  target.start = value
  if (previous) previous.end = Math.max(previous.start + MIN_CHAR_MS, Math.min(previous.end, value))
  const upperEnd = following ? Math.max(following.start, value + MIN_CHAR_MS) : Number.MAX_SAFE_INTEGER
  target.end = clamp(Math.max(target.end, value + MIN_CHAR_MS), value + MIN_CHAR_MS, upperEnd)
  normalizeLineTimes(line)
  return next
}

/** 拖动字边界：0=行首，n=行尾，中间 i=第 i-1 字与第 i 字之间。 */
export function moveBoundary(track: KTrack, lineId: string, boundaryIndex: number, deltaMs: number): KTrack {
  const next = cloneTrack(track)
  const line = next.lines.find(item => item.id === lineId)
  if (!line || !line.chars.length) return next
  const count = line.chars.length
  const boundary = clamp(toInt(boundaryIndex), 0, count)
  const delta = toInt(deltaMs)
  if (boundary === 0) {
    const first = line.chars[0]
    first.start = clamp(first.start + delta, 0, Math.max(0, first.end - MIN_CHAR_MS))
  } else if (boundary === count) {
    const last = line.chars[count - 1]
    last.end = Math.max(last.start + MIN_CHAR_MS, last.end + delta)
  } else {
    const left = line.chars[boundary - 1]
    const right = line.chars[boundary]
    const low = left.start + MIN_CHAR_MS
    const high = Math.max(low, right.end - MIN_CHAR_MS)
    const value = clamp(right.start + delta, low, high)
    left.end = value
    right.start = value
  }
  normalizeLineTimes(line)
  return next
}

/** 把一行时间均摊到所有非 pause 字符。 */
export function evenLine(track: KTrack, lineId: string): KTrack {
  const next = cloneTrack(track)
  const line = next.lines.find(item => item.id === lineId)
  if (!line || !line.chars.length) return next
  const active = line.chars.filter(char => !char.pause)
  const count = Math.max(active.length, 1)
  const start = line.start
  const span = Math.max(line.end - start, count * MIN_CHAR_MS)
  const step = span / count
  let index = 0
  for (const char of line.chars) {
    if (char.pause) {
      const point = start + Math.round(Math.min(index, active.length) * step)
      char.start = point
      char.end = point
      continue
    }
    char.start = start + Math.round(index * step)
    char.end = Math.max(char.start + MIN_CHAR_MS, start + Math.round((index + 1) * step))
    index += 1
  }
  normalizeLineTimes(line)
  return next
}

/** 整轨平移（毫秒），不允许出现负时间。 */
export function shiftTrack(track: KTrack, deltaMs: number): KTrack {
  const next = cloneTrack(track)
  const delta = toInt(deltaMs)
  for (const line of next.lines) {
    line.start = Math.max(0, line.start + delta)
    line.end = Math.max(line.start + MIN_CHAR_MS, line.end + delta)
    for (const char of line.chars) {
      char.start = Math.max(0, char.start + delta)
      char.end = Math.max(char.start + MIN_CHAR_MS, char.end + delta)
    }
  }
  return next
}

/** 把全角/半角括号内的字符指派给指定角色，不覆盖已有显式角色。 */
export function assignRoleByParentheses(track: KTrack, roleId: string): KTrack {
  const next = cloneTrack(track)
  for (const line of next.lines) {
    let inside = false
    for (const char of line.chars) {
      if (char.char === '（' || char.char === '(') {
        inside = true
        continue
      }
      if (char.char === '）' || char.char === ')') {
        inside = false
        continue
      }
      if (inside && !char.role) char.role = roleId
    }
  }
  return next
}

const DEFAULT_KANA_RUBY: Record<string, string> = {
  '愛': 'あい', '秋': 'あき', '音': 'おと', '歌': 'うた', '花': 'はな', '国': 'こく',
  '心': 'こころ', '春': 'はる', '夏': 'なつ', '冬': 'ふゆ', '人': 'ひと', '日': 'ひ',
  '詞': 'ことば', '声': 'こえ', '世界': 'せかい', '世': 'よ', '空': 'そら', '題': 'だい',
  '夢': 'ゆめ', '語': 'ご', '月': 'つき', '中': 'ちゅう', '涙': 'なみだ', '風': 'かぜ',
}

/** 基于字典（优先）或内置假名映射补注音，不改动已有 ruby。 */
export function autoRuby(
  track: KTrack,
  dict?: Record<string, string>,
  onProgress?: (done: number, total: number) => void,
): KTrack {
  const next = cloneTrack(track)
  const table = { ...DEFAULT_KANA_RUBY, ...(dict ?? {}) }
  const all = next.lines.flatMap(line => line.chars)
  let done = 0
  for (const char of all) {
    done += 1
    if (!char.ruby) {
      const ruby = table[char.char]
      if (ruby) char.ruby = ruby
    }
    onProgress?.(done, all.length)
  }
  return next
}

/** 插入行：兼容 (track, index, line) 与 (track, line, index) 两种调用。 */
export function insertLine(track: KTrack, indexOrLine: number | KLine, lineOrIndex?: KLine | number): KTrack {
  const next = cloneTrack(track)
  const line = typeof indexOrLine === 'number' ? (lineOrIndex as KLine | undefined) : indexOrLine
  if (!line) return next
  const requested = typeof indexOrLine === 'number' ? indexOrLine : (lineOrIndex as number | undefined)
  const index = clamp(toInt(requested ?? next.lines.length), 0, next.lines.length)
  const used = new Set(next.lines.map(item => item.id))
  const inserted = normalizeLine(line as unknown as Record<string, unknown>, index)
  if (!inserted.id || used.has(inserted.id)) {
    let serial = next.lines.length + 1
    while (used.has(`L${serial}`)) serial += 1
    inserted.id = `L${serial}`
  }
  next.lines.splice(index, 0, inserted)
  return next
}

/** 按 id 删除行。 */
export function removeLine(track: KTrack, lineId: string): KTrack {
  const next = cloneTrack(track)
  next.lines = next.lines.filter(line => line.id !== lineId)
  return next
}

/** 在 charIndex 处拆成两行；第二行从该字开始。 */
export function splitLine(track: KTrack, lineId: string, charIndex: number): KTrack {
  const next = cloneTrack(track)
  const position = next.lines.findIndex(line => line.id === lineId)
  if (position < 0) return next
  const line = next.lines[position]
  const index = clamp(toInt(charIndex), 0, Math.max(0, line.chars.length - 1))
  const head = line.chars.slice(0, index)
  const tail = line.chars.slice(index)
  if (!head.length || !tail.length) return next
  const used = new Set(next.lines.map(item => item.id))
  let suffix = 2
  while (used.has(`${line.id}_${suffix}`)) suffix += 1
  const secondId = `${line.id}_${suffix}`
  line.chars = head
  line.end = Math.max(line.start, head[head.length - 1].end)
  const second: KLine = {
    ...line,
    id: secondId,
    chars: tail,
    start: tail[0].start,
    end: Math.max(line.end, tail[tail.length - 1].end),
  }
  next.lines.splice(position + 1, 0, second)
  return next
}

/** 在当前字前/后插入空格，时间取相邻字的中点，不打乱单调性。 */
export function insertSpace(track: KTrack, lineId: string, charIndex: number, before: boolean): KTrack {
  const next = cloneTrack(track)
  const line = next.lines.find(item => item.id === lineId)
  if (!line?.chars.length) return next
  const index = clamp(toInt(charIndex), 0, line.chars.length - 1)
  const target = line.chars[index]
  const neighbor = before ? line.chars[index - 1] : line.chars[index + 1]
  const anchor = before ? target.start : target.end
  const time = neighbor
    ? Math.round((before ? neighbor.end + anchor : anchor + neighbor.start) / 2)
    : anchor
  const space: KChar = {
    char: ' ',
    start: Math.max(0, time),
    end: Math.max(0, time) + MIN_CHAR_MS,
    pause: true,
  }
  line.chars.splice(before ? index : index + 1, 0, space)
  normalizeLineTimes(line)
  return next
}

/** 在当前行之前/之后插入空行（参考项目 insert_blank_line）。 */
export function insertBlankLine(track: KTrack, lineIndex: number, before: boolean): KTrack {
  const next = cloneTrack(track)
  const index = clamp(toInt(lineIndex) + (before ? 0 : 1), 0, next.lines.length)
  const blank: KLine = {
    id: `L${Date.now()}`,
    chars: [],
    start: 0,
    end: 0,
    page: next.lines[index]?.page ?? 1,
    row: next.lines[index]?.row ?? 0,
  }
  return insertLine(next, index, blank)
}

/** 把该行与上一行合并（参考项目 merge_line_up）。 */
export function mergeLineUp(track: KTrack, lineId: string): KTrack {
  const next = cloneTrack(track)
  const position = next.lines.findIndex(line => line.id === lineId)
  if (position <= 0) return next
  return mergeLine(next, next.lines[position - 1].id)
}

/** 把该行与下一行合并（优先同页同行）。 */
export function mergeLine(track: KTrack, lineId: string): KTrack {
  const next = cloneTrack(track)
  const position = next.lines.findIndex(line => line.id === lineId)
  if (position < 0 || position + 1 >= next.lines.length) return next
  const line = next.lines[position]
  const following = next.lines[position + 1]
  line.chars = [...line.chars, ...following.chars]
  line.start = Math.min(line.start, following.start)
  line.end = Math.max(line.end, following.end)
  normalizeLineTimes(line)
  next.lines.splice(position + 1, 1)
  return next
}
