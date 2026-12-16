// 歌词检索页的纯函数：文件名→歌名、匹配字段明细、来源说明。
// 不依赖 Vue / Tauri，便于 node --test 直接覆盖。

/** 从文件名里剥掉音轨号、括号备注和扩展名，得到可直接搜索的歌名。 */
export function songNameFromFile(fileName: string): string {
  const stem = String(fileName || '').split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || ''
  return stem
    .replace(/^\s*\d{1,3}[\s._-]+/, '')
    .replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】/g, ' ')
    .replace(/_+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export interface MatchScoreRow {
  titleScore?: number
  artistScore?: number
  albumScore?: number
  lyricsScore?: number
  matchSource?: string
}

function score(value: unknown): number {
  const num = Number(value)
  return Number.isFinite(num) ? Math.round(num) : 0
}

/**
 * 匹配字段明细，与参考软件一致：
 * `匹配字段: 歌名；歌名 100 / 歌手 0 / 专辑 25 / 歌词 0`
 */
export function matchDetailText(row: MatchScoreRow | null | undefined): string {
  if (!row) return ''
  const source = row.matchSource ? `${row.matchSource}；` : ''
  return `匹配字段: ${source}歌名 ${score(row.titleScore)} / 歌手 ${score(row.artistScore)} / 专辑 ${score(row.albumScore)} / 歌词 ${score(row.lyricsScore)}`
}

export interface LyricsTracksLike {
  line?: string
  verbatim?: string
  plain?: string
  translation?: string
}

export type LyricsViewMode = 'original' | 'translation'
export type LyricsLrcMode = 'line' | 'word'

/**
 * 选当前要显示的歌词轨：译文优先 translation，逐字优先 verbatim。
 * 缺失时向下降级，避免界面出现空白。
 */
export function pickLyricsTrack(
  tracks: LyricsTracksLike | null | undefined,
  fallbackText: string,
  viewMode: LyricsViewMode,
  lrcMode: LyricsLrcMode,
): string {
  const t = tracks || {}
  if (viewMode === 'translation') return t.translation || ''
  if (lrcMode === 'word') return t.verbatim || t.line || t.plain || fallbackText || ''
  return t.line || fallbackText || t.plain || ''
}

/** 导入打轴始终用原文轨：译文只用于预览核对。 */
export function pickImportText(
  tracks: LyricsTracksLike | null | undefined,
  fallbackText: string,
  lrcMode: LyricsLrcMode,
): string {
  const t = tracks || {}
  if (lrcMode === 'word') return t.verbatim || t.line || fallbackText || ''
  return t.line || t.plain || fallbackText || ''
}

function lrcLineStamp(line: string): string {
  const m = String(line || '').match(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/)
  if (!m) return ''
  const frac = String(m[3] || '0').padEnd(2, '0').slice(0, 2)
  return `${Number(m[1]) * 60 + Number(m[2])}.${frac}`
}

function lrcLineBody(line: string): string {
  return String(line || '')
    .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '')
    .replace(/^\[[^\]]*\]\s*/, '')
    .replace(/\s+/g, '')
}

/**
 * 把后端保留但已剥掉的介绍行补回当前歌词轨。
 *
 * 「省略歌曲介绍」只决定介绍行要不要显示，不能把按字 LRC 换回按行文本：
 * 只取 rawText 中位于正文之前的行，正文始终用 activeText（当前选中的轨道）。
 * 找不到正文起点时原样返回 activeText，避免重复或误伤歌词。
 */
export function restoreIntroLines(rawText: string, cleanedText: string, activeText: string): string {
  const raw = String(rawText || '').trim()
  const cleaned = String(cleanedText || '').trim()
  const active = String(activeText || '').trim()
  if (!raw || !cleaned || !active || raw === cleaned) return active

  const anchor = cleaned.split(/\r?\n/).find(line => line.trim())
  if (!anchor) return active
  const rawLines = raw.split(/\r?\n/)
  const anchorStamp = lrcLineStamp(anchor)
  let cut = anchorStamp
    ? rawLines.findIndex(line => lrcLineStamp(line) === anchorStamp)
    : -1
  if (cut < 0) {
    const needle = lrcLineBody(anchor).slice(0, 8)
    if (needle) cut = rawLines.findIndex(line => lrcLineBody(line).startsWith(needle))
  }
  if (cut <= 0) return active

  const intro = rawLines.slice(0, cut).filter(line => line.trim())
  if (!intro.length) return active
  const activeLines = active.split(/\r?\n/)
  const firstActiveStamp = lrcLineStamp(activeLines[0] || '')
  if (firstActiveStamp && lrcLineStamp(intro[0]) === firstActiveStamp) return active
  return [...intro, ...activeLines].join('\n')
}

/** 来源说明：逐字 > 同步行级 > 纯文本。 */
export function sourceNoteText(label: string, tracks: LyricsTracksLike | null | undefined, hasAnyText: boolean): string {
  const t = tracks || {}
  if (t.verbatim) return `${label} 提供了逐字歌词，导入打轴后可直接获得字级时间轴。`
  if (t.line) return `${label} 提供了同步歌词，当前优先显示这个来源的字幕。`
  if (hasAnyText) return `${label} 只提供了纯文本歌词，导入后需要重新打轴。`
  return ''
}
