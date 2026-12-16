// 打轴结果的 13 种文本导出序列化（纯函数）。
// 使用 timing.ts 的 KTrack/KLine/KChar 结构；不写文件、不依赖 DOM。
// 部分小众格式（KRA/RL/春日向/Kirakara）采用项目内确定的文本表示，
// 目的是「可往返、可审阅」，不宣称与商业软件的私有二进制格式逐字节兼容。
import type { KChar, KLine, KTrack } from './types.ts'
import { DEFAULT_ROLES } from './types.ts'
import { cloneTrack, formatLrcTime, normalizeTrack, toEnhancedLrc } from './timing.ts'

export type TimingExportFormat =
  | 'lrc'
  | 'lrc-enhanced'
  | 'lrc-word'
  | 'kra'
  | 'txt'
  | 'srt'
  | 'txt2ass'
  | 'ass'
  | 'nicokara'
  | 'nicokara-shared'
  | 'rl'
  | 'haruhi-ruby'
  | 'kirakara'
  | 'ttml'

export interface TimingExportOption {
  key: TimingExportFormat
  label: string
  extension: string
  /** 导出对话框中展示的用途说明 */
  description: string
}

export const TIMING_EXPORT_OPTIONS: readonly TimingExportOption[] = [
  { key: 'lrc', label: 'LRC 标准', extension: 'lrc', description: '行级时间戳与译文，兼容大多数播放器。' },
  { key: 'lrc-enhanced', label: 'LRC 增强', extension: 'lrc', description: '<mm:ss.xx> 逐字时间标记，可回读到打轴内核。' },
  { key: 'lrc-word', label: 'LRC 逐字分行', extension: 'lrc', description: '每个字独占一行时间戳，兼容仅支持行级 LRC 的播放器。' },
  { key: 'kra', label: 'KRA 时间轴', extension: 'kra.json', description: '项目内 JSON 格式，含角色、分页与逐字信息，可完整往返。' },
  { key: 'txt', label: '纯文本歌词', extension: 'txt', description: '仅保留歌词分行与译行，不含时间。' },
  { key: 'srt', label: 'SRT 字幕', extension: 'srt', description: '标准字幕时间轴，含行级时间与译文。' },
  { key: 'txt2ass', label: 'txt2ass 时间表', extension: 'txt', description: '起始,结束,歌词三列表，便于外部 ASS 工具继续处理。' },
  { key: 'ass', label: 'ASS 卡拉OK', extension: 'ass', description: '带 {\\k} 逐字唱时标记的 ASS 字幕。' },
  { key: 'nicokara', label: 'Nicokara LRC', extension: 'lrc', description: '角色标签 + @Ruby 注音注释的 Nicokara 逐字 LRC。' },
  { key: 'nicokara-shared', label: 'Nicokara Shared', extension: 'lrc', description: '在和声字前标记 Shared，便于还原多角色分工。' },
  { key: 'rl', label: 'RL 注音表', extension: 'rl', description: '每行 起始,结束,字|注音，适合逐字校对。' },
  { key: 'haruhi-ruby', label: '春日向注音', extension: 'txt', description: '[时间]漢字（かんじ）形式，保留行级时间。' },
  { key: 'kirakara', label: 'Kirakara', extension: 'txt', description: 'KIRAKARA/1 文本表，含角色与字{注音}。' },
  { key: 'ttml', label: 'TTML (Beta)', extension: 'ttml', description: 'W3C TTML 逐字时间轴，便于接入字幕平台。' },
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function intOf(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? Math.round(num) : fallback
}

function sortedLines(track: KTrack): KLine[] {
  return [...track.lines].sort((left, right) => left.start - right.start || left.row - right.row)
}

function lineText(line: KLine): string {
  return line.chars.map(char => char.char).join('').trim()
}

function finish(text: string): string {
  return text ? `${text.replace(/\s+$/, '')}\n` : ''
}

/** SRT 时间：hh:mm:ss,mmm */
export function formatSrtTime(ms: number): string {
  const total = Math.max(0, intOf(ms))
  const hours = Math.floor(total / 3600000)
  const minutes = Math.floor((total % 3600000) / 60000)
  const seconds = Math.floor((total % 60000) / 1000)
  const milli = total % 1000
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(milli).padStart(3, '0')}`
}

/** ASS 时间：h:mm:ss.cc */
export function formatAssTime(ms: number): string {
  const total = Math.max(0, intOf(ms))
  const hours = Math.floor(total / 3600000)
  const minutes = Math.floor((total % 3600000) / 60000)
  const seconds = Math.floor((total % 60000) / 1000)
  const centi = Math.floor((total % 1000) / 10)
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centi).padStart(2, '0')}`
}

function escapeAss(value: string): string {
  return value.replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/,/g, '，').replace(/\n/g, ' ')
}

/* -------------------------------------------------------------------------- */
/* 1-3. LRC 三种                                                              */
/* -------------------------------------------------------------------------- */

/** 标准 LRC：只保留行级时间戳。 */
export function toStandardLrc(track: KTrack): string {
  const rows: string[] = []
  if (track.name) rows.push(`[ti:${track.name}]`)
  if (track.language) rows.push(`[la:${track.language}]`)
  for (const line of sortedLines(track)) {
    const text = lineText(line)
    if (!text) continue
    rows.push(`[${formatLrcTime(line.start)}]${text}`)
    if (line.translation) rows.push(`[${formatLrcTime(line.start)}]//${line.translation}`)
  }
  return finish(rows.join('\n'))
}

/** 增强 LRC：复用打轴内核的 <mm:ss.xx> 逐字标记。 */
export function toWordTimedLrc(track: KTrack): string {
  return toEnhancedLrc(track)
}

/** 逐字分行 LRC：每个字独占一行时间戳，兼容只支持行级 LRC 的播放器。 */
export function toWordPerLineLrc(track: KTrack): string {
  const rows: string[] = []
  for (const line of sortedLines(track)) {
    for (const char of line.chars) {
      if (!char.char.trim()) continue
      const ruby = char.ruby ? `(${char.ruby})` : ''
      rows.push(`[${formatLrcTime(char.start)}]${char.char}${ruby}`)
    }
  }
  return finish(rows.join('\n'))
}

/* -------------------------------------------------------------------------- */
/* 4. KRA（项目内 JSON  interchange）                                         */
/* -------------------------------------------------------------------------- */

export interface KraLine {
  id: string
  start: number
  end: number
  page: number
  row: number
  translation?: string
  effect?: string
  chars: KChar[]
}

export function toKra(track: KTrack): string {
  const payload = {
    format: 'kra',
    version: 1,
    id: track.id,
    name: track.name,
    ...(track.language ? { language: track.language } : {}),
    roles: track.roles.map(role => ({ ...role })),
    lines: sortedLines(track).map((line): KraLine => ({
      id: line.id,
      start: intOf(line.start),
      end: intOf(line.end),
      page: intOf(line.page, 1),
      row: intOf(line.row),
      ...(line.translation ? { translation: line.translation } : {}),
      ...(line.effect ? { effect: line.effect } : {}),
      chars: line.chars.map(char => ({ ...char, start: intOf(char.start), end: intOf(char.end) })),
    })),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

export function fromKra(text: string): KTrack {
  try {
    const payload: unknown = JSON.parse(String(text ?? ''))
    if (!isRecord(payload) || payload.format !== 'kra' || !Array.isArray(payload.lines)) {
      throw new Error('not kra')
    }
    return {
      id: String(payload.id ?? 'track'),
      name: String(payload.name ?? ''),
      ...(payload.language ? { language: String(payload.language) } : {}),
      lines: payload.lines.filter(isRecord).map((line, index) => ({
        id: String(line.id ?? `L${index + 1}`),
        start: intOf(line.start),
        end: intOf(line.end),
        page: intOf(line.page, 1),
        row: intOf(line.row),
        ...(line.translation ? { translation: String(line.translation) } : {}),
        ...(line.effect ? { effect: String(line.effect) } : {}),
        chars: Array.isArray(line.chars) ? line.chars.filter(isRecord).map((char): KChar => ({
          char: String(char.char ?? ''),
          start: intOf(char.start),
          end: intOf(char.end),
          ...(char.ruby ? { ruby: String(char.ruby) } : {}),
          ...(char.role ? { role: String(char.role) } : {}),
          ...(char.pause ? { pause: true } : {}),
          ...(char.guide ? { guide: String(char.guide) } : {}),
        })) : [],
      })),
      roles: Array.isArray(payload.roles) ? payload.roles.filter(isRecord).map(role => ({
        id: String(role.id ?? ''),
        name: String(role.name ?? ''),
        color: String(role.color ?? '#ffffff'),
        ...(role.beforeColor ? { beforeColor: String(role.beforeColor) } : {}),
        ...(role.outline ? { outline: String(role.outline) } : {}),
        ...(role.rubyColor ? { rubyColor: String(role.rubyColor) } : {}),
      })) : [],
    }
  } catch {
    return { id: 'track', name: '', lines: [], roles: [] }
  }
}

/* -------------------------------------------------------------------------- */
/* 5-6. TXT / SRT                                                             */
/* -------------------------------------------------------------------------- */

/** 纯文本：保留分行与译行，不含时间。 */
export function toPlainTxt(track: KTrack): string {
  const rows: string[] = []
  for (const line of sortedLines(track)) {
    const text = lineText(line)
    if (text) rows.push(text)
    if (line.translation) rows.push(`//${line.translation}`)
  }
  return finish(rows.join('\n'))
}

export function toSrt(track: KTrack): string {
  const blocks: string[] = []
  sortedLines(track).forEach((line, index) => {
    const text = lineText(line)
    if (!text) return
    blocks.push([
      String(index + 1),
      `${formatSrtTime(line.start)} --> ${formatSrtTime(line.end)}`,
      text + (line.translation ? `\n${line.translation}` : ''),
    ].join('\n'))
  })
  return blocks.length ? `${blocks.join('\n\n')}\n` : ''
}

function parseSrtTime(value: string): number {
  const match = /(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(value)
  if (!match) return 0
  return intOf(match[1]) * 3600000 + intOf(match[2]) * 60000 + intOf(match[3]) * 1000
    + intOf(String(match[4]).padEnd(3, '0').slice(0, 3))
}

/** SRT 回读：只恢复行级时间与文本（逐字信息不可逆向）。 */
export function fromSrt(text: string): KTrack {
  const blocks = String(text ?? '').replace(/\r/g, '').split(/\n{2,}/)
  const lines: KLine[] = []
  blocks.forEach((block, index) => {
    const rows = block.split('\n').filter(row => row.trim())
    if (rows.length < 2 || !rows[1].includes('-->')) return
    const [start, end] = rows[1].split('-->')
    const body = rows.slice(2)
    const chars = (body[0] ?? '').split('').filter(ch => ch.trim()).map((char, charIndex) => ({
      char,
      start: intOf(start && parseSrtTime(start)) + charIndex,
      end: intOf(start && parseSrtTime(start)) + charIndex + 1,
    }))
    lines.push({
      id: `L${index + 1}`,
      chars,
      start: parseSrtTime(start ?? ''),
      end: parseSrtTime(end ?? ''),
      page: 1,
      row: 0,
      ...(body[1] ? { translation: body[1] } : {}),
    })
  })
  return { id: 'track', name: '', lines, roles: [] }
}

/* -------------------------------------------------------------------------- */
/* 7-8. txt2ass / ASS                                                         */
/* -------------------------------------------------------------------------- */

/** txt2ass 时间表：起始,结束,文本（时间用 ASS 的 h:mm:ss.cc）。 */
export function toTxt2Ass(track: KTrack): string {
  const rows: string[] = ['# txt2ass 时间表：起始,结束,歌词']
  for (const line of sortedLines(track)) {
    const text = lineText(line).replace(/,/g, '，')
    if (!text) continue
    rows.push(`${formatAssTime(line.start)},${formatAssTime(line.end)},${text}`)
  }
  return finish(rows.join('\n'))
}

export function fromTxt2Ass(text: string): KTrack {
  const lines: KLine[] = []
  String(text ?? '').split(/\r?\n/).forEach((row, index) => {
    if (!row.trim() || row.startsWith('#')) return
    const [start, end, ...body] = row.split(',')
    if (!start || !end) return
    const raw = body.join(',')
    const chars = Array.from(raw).filter(ch => ch.trim()).map((char, charIndex) => ({
      char,
      start: parseSrtTime(start.replace('.', ',')) + charIndex,
      end: parseSrtTime(start.replace('.', ',')) + charIndex + 1,
    }))
    lines.push({ id: `L${index + 1}`, chars, start: parseSrtTime(start.replace('.', ',')), end: parseSrtTime(end.replace('.', ',')), page: 1, row: 0 })
  })
  return { id: 'track', name: '', lines, roles: [] }
}

/** ASS 卡拉OK：用 {\kCS} 标记每字时长（百分之一秒）。 */
export function toAss(track: KTrack): string {
  const header = [
    '[Script Info]',
    `Title: ${track.name.replace(/\r?\n/g, ' ')}`,
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Microsoft YaHei,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,3,0,2,20,20,40,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]
  for (const line of sortedLines(track)) {
    const text = line.chars.map((char) => {
      const cs = Math.max(0, Math.round((char.end - char.start) / 10))
      return `{\\k${cs}}${escapeAss(char.char)}${char.ruby ? `(${escapeAss(char.ruby)})` : ''}`
    }).join('')
    if (!text) continue
    header.push(`Dialogue: 0,${formatAssTime(line.start)},${formatAssTime(line.end)},Default,,0,0,0,,${text}`)
    if (line.translation) {
      header.push(`Dialogue: 0,${formatAssTime(line.start)},${formatAssTime(line.end)},Default,,0,0,0,,${escapeAss(line.translation)}`)
    }
  }
  return finish(header.join('\n'))
}

/* -------------------------------------------------------------------------- */
/* 9-10. Nicokara 两种                                                        */
/* -------------------------------------------------------------------------- */

function roleTag(role?: string): string {
  if (!role) return ''
  const upper = role.toUpperCase()
  if (upper === 'T1') return '[T1]'
  if (upper === 'T2' || upper === 'SHARED') return '[v2]'
  const digits = /^T(\d+)$/.exec(upper)
  return digits ? `[v${digits[1]}]` : `[${role}]`
}

function collectRuby(track: KTrack): Record<string, string> {
  const dict: Record<string, string> = {}
  for (const line of track.lines) {
    for (const char of line.chars) {
      if (char.char && char.ruby && !dict[char.char]) dict[char.char] = char.ruby
    }
  }
  return dict
}

function rubyHeader(track: KTrack): string[] {
  const dict = collectRuby(track)
  const entries = Object.entries(dict).map(([char, ruby]) => `${char}=${ruby}`)
  return entries.length ? [`@Ruby ${entries.join(' ')}`] : []
}

/** Nicokara 常见逐字 LRC：角色标签 + <时间>字 + @Ruby 注释。 */
export function toNicokara(track: KTrack): string {
  const rows = rubyHeader(track)
  for (const line of sortedLines(track)) {
    const body = line.chars.map(char =>
      `<${formatLrcTime(char.start)}>${char.pause ? '^' : char.char}`).join('')
    if (!body) continue
    rows.push(`${roleTag(line.chars.find(char => char.role)?.role)}[${formatLrcTime(line.start)}]${body}`)
  }
  return finish(rows.join('\n'))
}

/** Nicokara Shared 变体：第二个角色前插入 Shared 标记，便于 parseNicokara 还原角色。 */
export function toNicokaraShared(track: KTrack): string {
  const rows = rubyHeader(track)
  for (const line of sortedLines(track)) {
    let shared = false
    const body = line.chars.map((char) => {
      const prefix = !shared && char.role && char.role.toUpperCase() !== 'T1' ? 'Shared ' : ''
      if (prefix) shared = true
      return `${prefix}<${formatLrcTime(char.start)}>${char.pause ? '^' : char.char}`
    }).join('')
    if (!body) continue
    rows.push(`[${formatLrcTime(line.start)}]${body}`)
  }
  return finish(rows.join('\n'))
}

/* -------------------------------------------------------------------------- */
/* 11. RL 注音表                                                              */
/* -------------------------------------------------------------------------- */

/** RL：每行 `起始毫秒,结束毫秒,字|注音,字|注音…`，适合逐字校对。 */
export function toRl(track: KTrack): string {
  const rows = ['RL/1']
  for (const line of sortedLines(track)) {
    const chars = line.chars.map(char => `${char.char}${char.ruby ? `|${char.ruby}` : ''}`).join(',')
    rows.push(`${intOf(line.start)},${intOf(line.end)},${chars}`)
  }
  return finish(rows.join('\n'))
}

export function fromRl(text: string): KTrack {
  const rows = String(text ?? '').split(/\r?\n/).filter(row => row.trim() && row !== 'RL/1')
  const lines: KLine[] = rows.map((row, index) => {
    const [rawStart, rawEnd, ...items] = row.split(',')
    const start = intOf(rawStart)
    const end = Math.max(start + 1, intOf(rawEnd, start + 1))
    const chars: KChar[] = items.flatMap((item, charIndex) => item.split('|').length
      ? [{
          char: item.split('|')[0],
          start: start + charIndex,
          end: start + charIndex + 1,
          ...(item.split('|')[1] ? { ruby: item.split('|')[1] } : {}),
        }]
      : [])
    return { id: `L${index + 1}`, chars, start, end, page: 1, row: 0 }
  })
  return { id: 'track', name: '', lines, roles: [] }
}

/* -------------------------------------------------------------------------- */
/* 12. 春日向注音                                                             */
/* -------------------------------------------------------------------------- */

/** 春日向注音：`[时间]漢字(かんじ)…`，无字时间，保留行级时间。 */
export function toHaruhiRuby(track: KTrack): string {
  const rows: string[] = []
  for (const line of sortedLines(track)) {
    const body = line.chars.map(char => `${char.char}${char.ruby ? `（${char.ruby}）` : ''}`).join('')
    if (!body.trim()) continue
    rows.push(`[${formatLrcTime(line.start)}]${body}`)
  }
  return finish(rows.join('\n'))
}

export function fromHaruhiRuby(text: string): KTrack {
  const lines: KLine[] = []
  String(text ?? '').split(/\r?\n/).forEach((row, index) => {
    const match = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\](.*)$/.exec(row.trim())
    if (!match) return
    const start = intOf(match[1]) * 60000 + intOf(match[2]) * 1000
      + intOf(String(match[3] ?? '').padEnd(2, '0').slice(0, 2)) * 10
    const body = match[4]
    const chars: KChar[] = []
    const re = /([^（]+)（([^）]+)）|([^（）]+)/g
    let cursor: RegExpExecArray | null
    let charIndex = 0
    while ((cursor = re.exec(body)) !== null) {
      const char = cursor[1] ?? cursor[3] ?? ''
      const ruby = cursor[2]
      for (const single of Array.from(char)) {
        if (!single.trim()) continue
        chars.push({ char: single, start: start + charIndex, end: start + charIndex + 1, ...(ruby ? { ruby } : {}) })
        charIndex += 1
      }
    }
    lines.push({ id: `L${index + 1}`, chars, start, end: start + Math.max(chars.length, 1) * 200, page: 1, row: 0 })
  })
  return { id: 'track', name: '', lines, roles: [] }
}

/* -------------------------------------------------------------------------- */
/* 13. Kirakara                                                               */
/* -------------------------------------------------------------------------- */

/** Kirakara：首行 `KIRAKARA/1`，每行 `起始|结束|角色|字{注音}…`。 */
export function toKirakara(track: KTrack): string {
  const rows = ['KIRAKARA/1']
  for (const line of sortedLines(track)) {
    const role = line.chars.find(char => char.role)?.role ?? ''
    const body = line.chars.map(char => `${char.char}${char.ruby ? `{${char.ruby}}` : ''}`).join('')
    rows.push(`${intOf(line.start)}|${intOf(line.end)}|${role}|${body}`)
  }
  return finish(rows.join('\n'))
}

export function fromKirakara(text: string): KTrack {
  const rows = String(text ?? '').split(/\r?\n/).filter(row => row.trim() && row !== 'KIRAKARA/1')
  const lines: KLine[] = rows.map((row, index) => {
    const [rawStart, rawEnd, role, body = ''] = row.split('|')
    const start = intOf(rawStart)
    const end = Math.max(start + 1, intOf(rawEnd, start + 1))
    const chars: KChar[] = []
    const re = /([^{}]+)(?:\{([^{}]*)\})?/g
    let cursor: RegExpExecArray | null
    let charIndex = 0
    while ((cursor = re.exec(body)) !== null) {
      for (const single of Array.from(cursor[1])) {
        if (!single.trim()) continue
        chars.push({
          char: single,
          start: start + charIndex,
          end: start + charIndex + 1,
          ...(cursor[2] ? { ruby: cursor[2] } : {}),
          ...(role ? { role } : {}),
        })
        charIndex += 1
      }
    }
    return { id: `L${index + 1}`, chars, start, end, page: 1, row: 0 }
  })
  return { id: 'track', name: '', lines, roles: [] }
}

/* -------------------------------------------------------------------------- */
/* 罗马音：常用假名 + 拗音的确定性映射                                         */
/* -------------------------------------------------------------------------- */

// 覆盖：常用清音/浊音/半浊音、小型ゃゅょ、っ、ー。
// 不覆盖：全部变体假名、汉字读音推断、助词「は/え」的语义读音。
// 汉字与拉丁字母原样保留；输出用空格分隔每个假名单元，便于逐字跟唱。
const KANA_TO_ROMAJI: Record<string, string> = {
  'あ': 'a', 'い': 'i', 'う': 'u', 'え': 'e', 'お': 'o',
  'か': 'ka', 'き': 'ki', 'く': 'ku', 'け': 'ke', 'こ': 'ko',
  'さ': 'sa', 'し': 'shi', 'す': 'su', 'せ': 'se', 'そ': 'so',
  'た': 'ta', 'ち': 'chi', 'つ': 'tsu', 'て': 'te', 'と': 'to',
  'な': 'na', 'に': 'ni', 'ぬ': 'nu', 'ね': 'ne', 'の': 'no',
  'は': 'ha', 'ひ': 'hi', 'ふ': 'fu', 'へ': 'he', 'ほ': 'ho',
  'ま': 'ma', 'み': 'mi', 'む': 'mu', 'め': 'me', 'も': 'mo',
  'や': 'ya', 'ゆ': 'yu', 'よ': 'yo',
  'ら': 'ra', 'り': 'ri', 'る': 'ru', 'れ': 're', 'ろ': 'ro',
  'わ': 'wa', 'を': 'wo', 'ん': 'n',
  'が': 'ga', 'ぎ': 'gi', 'ぐ': 'gu', 'げ': 'ge', 'ご': 'go',
  'ざ': 'za', 'じ': 'ji', 'ず': 'zu', 'ぜ': 'ze', 'ぞ': 'zo',
  'だ': 'da', 'ぢ': 'ji', 'づ': 'zu', 'で': 'de', 'ど': 'do',
  'ば': 'ba', 'び': 'bi', 'ぶ': 'bu', 'べ': 'be', 'ぼ': 'bo',
  'ぱ': 'pa', 'ぴ': 'pi', 'ぷ': 'pu', 'ぺ': 'pe', 'ぽ': 'po',
  'ゔ': 'vu',
}

function katakanaToHiragana(char: string): string {
  const code = char.codePointAt(0) ?? 0
  return code >= 0x30a1 && code <= 0x30f6 ? String.fromCodePoint(code - 0x60) : char
}

function doubleConsonant(value: string): string {
  if (value.startsWith('ch')) return `tch${value.slice(2)}`
  if (value.startsWith('sh')) return `ssh${value.slice(2)}`
  if (value.startsWith('ts')) return `tts${value.slice(2)}`
  if (/^[bcdfghjklmnpqrstvwxyz]/i.test(value)) return `${value[0]}${value}`
  return value
}

function appendYouon(last: string, suffix: string): string {
  const stem = last.endsWith('i') ? last.slice(0, -1) : last
  const palatal: Record<string, string> = {
    k: 'ky', s: 'sh', z: 'j', t: 'ch', d: 'j', n: 'ny',
    h: 'hy', b: 'by', p: 'py', m: 'my', r: 'ry', g: 'gy', v: 'vy',
  }
  return `${palatal[stem] ?? stem}${suffix}`
}

/** 日文假名 → 罗马音（空格分隔）。中文/英文等非假名字符原样保留。 */
export function toRomaji(text: string): string {
  const chars = Array.from(String(text ?? ''))
  const out: string[] = []
  let sokuon = false
  for (const raw of chars) {
    const kana = katakanaToHiragana(raw)
    if (kana === 'っ') { sokuon = true; continue }
    if (kana === 'ゃ' || kana === 'ゅ' || kana === 'ょ') {
      if (out.length) out[out.length - 1] = appendYouon(out[out.length - 1], kana === 'ゃ' ? 'a' : kana === 'ゅ' ? 'u' : 'o')
      sokuon = false
      continue
    }
    if (kana === 'ー') {
      const last = out[out.length - 1]
      if (last) {
        const vowel = /[aeiou]$/.exec(last)
        out[out.length - 1] = vowel ? `${last}${vowel[0]}` : `${last}-`
      }
      sokuon = false
      continue
    }
    const romaji = KANA_TO_ROMAJI[kana]
    if (!romaji) {
      // 非假名（中文/英文/标点）原样延续到上一个片段，不被拆成单字符。
      if (out.length) out[out.length - 1] += raw
      else out.push(raw)
      sokuon = false
      continue
    }
    out.push(sokuon ? doubleConsonant(romaji) : romaji)
    sokuon = false
  }
  return out.join(' ')
}

/* -------------------------------------------------------------------------- */

/** TTML 导入：行级 <p> + 字级 <span>，兼容秒/毫秒与 hh:mm:ss 写法。 */
export function fromTtml(text: string): KTrack {
  const source = String(text ?? '')
  const decodeXml = (value: string) => value
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
  const parseTime = (value: string | null): number => {
    if (!value) return 0
    const trimmed = value.trim()
    if (trimmed.endsWith('ms')) return Math.max(0, Math.round(Number.parseFloat(trimmed) || 0))
    if (trimmed.endsWith('s')) return Math.max(0, Math.round((Number.parseFloat(trimmed) || 0) * 1000))
    const parts = trimmed.split(':').map(Number)
    if (parts.some(part => !Number.isFinite(part))) return 0
    const seconds = parts.reduce((total, part) => total * 60 + part, 0)
    return Math.max(0, Math.round(seconds * 1000))
  }
  const attr = (tag: string, name: string): string | null => {
    const match = new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`).exec(tag)
    return match ? match[1] : null
  }
  const lines: KLine[] = []
  const paragraphRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi
  let paragraph: RegExpExecArray | null
  while ((paragraph = paragraphRe.exec(source)) !== null) {
    const start = parseTime(attr(paragraph[1], 'begin'))
    const end = parseTime(attr(paragraph[1], 'end'))
    const body = paragraph[2]
    const chars: KChar[] = []
    const pushPlain = (fragment: string) => {
      const text = decodeXml(fragment.replace(/<[^>]+>/g, '')).trim()
      Array.from(text).forEach(char => {
        chars.push({ char, start: cursor, end: cursor + 1 })
        cursor += 1
      })
    }
    const spanRe = /<span\b([^>]*)>([\s\S]*?)<\/span>/gi
    let span: RegExpExecArray | null
    let cursor = start
    let lastIndex = 0
    let matched = false
    while ((span = spanRe.exec(body)) !== null) {
      matched = true
      pushPlain(body.slice(lastIndex, span.index))
      const spanStart = parseTime(attr(span[1], 'begin'))
      const spanEnd = parseTime(attr(span[1], 'end'))
      const text = decodeXml(span[2].replace(/<[^>]+>/g, ''))
      Array.from(text).forEach((char, index, all) => {
        const charStart = spanStart || cursor
        chars.push({
          char,
          start: charStart + index * 10,
          end: index === all.length - 1 ? Math.max(charStart + index * 10 + 1, spanEnd) : charStart + (index + 1) * 10,
        })
      })
      cursor = Math.max(cursor, spanEnd || spanStart || cursor)
      lastIndex = span.index + span[0].length
    }
    if (matched) {
      pushPlain(body.slice(lastIndex))
    } else {
      const text = decodeXml(body.replace(/<[^>]+>/g, '')).trim()
      Array.from(text).forEach((char, index, all) => {
        const time = start + index * 100
        chars.push({ char, start: time, end: index === all.length - 1 ? Math.max(time + 1, end) : time + 100 })
      })
    }
    if (!chars.length) continue
    lines.push({
      id: `L${lines.length + 1}`,
      chars,
      start,
      end: Math.max(end, chars[chars.length - 1].end),
      page: 1,
      row: 0,
    })
  }
  return normalizeTrack({ id: 'track', name: 'ttml', lines, roles: DEFAULT_ROLES })
}

function ttmlTime(ms: number): string {
  return `${(Math.max(0, intOf(ms)) / 1000).toFixed(3)}s`
}

function escapeXml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** TTML（Beta）：行级 <p> + 字级 <span>，时间单位秒。 */
export function toTtml(track: KTrack): string {
  const rows = sortedLines(track)
    .filter(line => lineText(line))
    .map(line => {
      const spans = line.chars
        .filter(char => char.char.trim())
        .flatMap(char => {
          const end = char.end || char.start + 200
          const points = [...new Set([char.start, ...(char.checkpoints || []), end])].sort((a, b) => a - b)
          if (points.length <= 2) {
            return [`<span begin="${ttmlTime(char.start)}" end="${ttmlTime(end)}">${escapeXml(char.char)}</span>`]
          }
          // 检查点把同一个字拆成多段 span，保留字内时间轴。
          return points.slice(0, -1).map((start, index) => (
            `<span begin="${ttmlTime(start)}" end="${ttmlTime(points[index + 1])}">${escapeXml(char.char)}</span>`
          ))
        })
        .join('')
      return `    <p begin="${ttmlTime(line.start)}" end="${ttmlTime(line.end)}">${spans || escapeXml(lineText(line))}</p>`
    })
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<tt xmlns="http://www.w3.org/ns/ttml">',
    '  <body>',
    '    <div>',
    ...rows,
    '    </div>',
    '  </body>',
    '</tt>',
    '',
  ].join('\n')
}

export function serializeTiming(track: KTrack, format: TimingExportFormat): string {
  switch (format) {
    case 'lrc': return toStandardLrc(track)
    case 'lrc-enhanced': return toWordTimedLrc(track)
    case 'lrc-word': return toWordPerLineLrc(track)
    case 'kra': return toKra(track)
    case 'txt': return toPlainTxt(track)
    case 'srt': return toSrt(track)
    case 'txt2ass': return toTxt2Ass(track)
    case 'ass': return toAss(track)
    case 'nicokara': return toNicokara(track)
    case 'nicokara-shared': return toNicokaraShared(track)
    case 'rl': return toRl(track)
    case 'haruhi-ruby': return toHaruhiRuby(track)
    case 'kirakara': return toKirakara(track)
    case 'ttml': return toTtml(track)
    default: throw new Error(`不支持的打轴导出格式：${String(format)}`)
  }
}

/** 下载文件名：清理非法路径字符，保留 kra.json 这类双扩展名。 */
export function buildTimingExportFileName(name: string, extension: string): string {
  const base = String(name ?? '').trim().replace(/[\\/:*?"<>|]/g, '_') || '当前歌曲'
  const ext = String(extension ?? '').trim().replace(/^\.+/, '') || 'txt'
  return `${base}.${ext}`
}

export interface RomajiRubyResult {
  track: KTrack
  added: number
  skipped: number
}

/**
 * 给假名字逐字补罗马音 ruby（不覆盖已有注音），返回新 track 供撤销栈保存旧值。
 * lineIndex 省略时处理全曲；非假名字符（汉字/中文/英文）与停顿标记保持原样。
 */
export function applyRomajiRuby(source: KTrack, options: { lineIndex?: number } = {}): RomajiRubyResult {
  const track = cloneTrack(source)
  const { lineIndex } = options
  const targets = lineIndex === undefined
    ? track.lines
    : track.lines.slice(Math.max(0, Math.floor(lineIndex)), Math.max(0, Math.floor(lineIndex)) + 1)
  let added = 0
  let skipped = 0
  for (const line of targets) {
    for (const char of line.chars) {
      if (char.ruby || char.pause) { skipped++; continue }
      const romaji = toRomaji(char.char)
      if (romaji && romaji !== char.char) {
        char.ruby = romaji
        added++
      } else {
        skipped++
      }
    }
  }
  return { track, added, skipped }
}

export interface PlaybackSettings {
  playbackRate: number
  /** true = 变速时保持音高（不变调） */
  preservesPitch: true
}

/** 打轴回放的变速参数：仅调整播放速率，始终请求保持音高。 */
export function pitchPreservingPlayback(speed: number): PlaybackSettings {
  const value = Number(speed)
  return {
    playbackRate: Number.isFinite(value) ? Math.min(4, Math.max(0.1, value)) : 1,
    preservesPitch: true,
  }
}
