// 歌词搜索结果的分页与增量合并（纯函数）。
// 搜索服务返回的是扁平列表，这里把它切成页、跨页去重，并支持游标/页码续载。
// 所有函数返回新对象，不修改传入的数组或状态。

export interface LyricItem {
  id?: string
  songId?: number | string
  source?: string
  provider?: string
  trackId?: string
  name?: string
  artist?: string
  album?: string
  durationMs?: number
  sourceLabel?: string
  wordLevel?: boolean
  [key: string]: unknown
}

export interface LyricPage {
  items: readonly LyricItem[]
  page: number
  hasMore?: boolean
  nextPage?: number | null
  nextCursor?: string | null
  cursor?: string | null
  total?: number | null
}

export interface IncrementalLyricsState {
  items: LyricItem[]
  /** 去重键，保留首次出现顺序 */
  seenKeys: string[]
  loadedPages: number[]
  cursor: string | null
  nextPage: number | null
  hasMore: boolean
  total: number | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeKeyPart(value: unknown): string {
  return String(value ?? '').toLocaleLowerCase().replace(/\s+/g, ' ').trim()
}

/** 稳定去重键：优先 opaque token，其次 provider+trackId/songId，最后名称+歌手+时长。 */
export function lyricItemKey(item: LyricItem): string {
  const token = normalizeKeyPart(item.id)
  if (token && token.includes(':')) return `token:${token}`
  const provider = normalizeKeyPart(item.source ?? item.provider)
  const trackId = normalizeKeyPart(item.trackId ?? item.songId)
  if (provider && trackId) return `track:${provider}/${trackId}`
  if (trackId) return `id:${trackId}`
  const name = normalizeKeyPart(item.name)
  const artist = normalizeKeyPart(item.artist)
  const duration = Math.max(0, Number(item.durationMs) || 0)
  if (name || artist) return `meta:${name}|${artist}|${duration}`
  return `anon:${JSON.stringify(item)}`
}

export function emptyIncrementalState(): IncrementalLyricsState {
  return {
    items: [],
    seenKeys: [],
    loadedPages: [],
    cursor: null,
    nextPage: null,
    hasMore: false,
    total: null,
  }
}

/** 本地数组分页；page 从 1 开始。 */
export function paginateItems(items: readonly LyricItem[], page: number, pageSize: number): LyricPage {
  const size = Math.max(1, Math.floor(Number(pageSize) || 10))
  const index = Math.max(1, Math.floor(Number(page) || 1))
  const start = (index - 1) * size
  const slice = items.slice(start, start + size)
  return {
    items: slice,
    page: index,
    hasMore: start + slice.length < items.length,
    nextPage: start + slice.length < items.length ? index + 1 : null,
    nextCursor: start + slice.length < items.length ? String(start + slice.length) : null,
    total: items.length,
  }
}

/** 合并一页：保持首次出现顺序，重复项被丢弃；已加载页码去重。 */
export function mergeLyricPage(
  state: IncrementalLyricsState,
  page: LyricPage | null | undefined,
): IncrementalLyricsState {
  if (!page || !Array.isArray(page.items)) return { ...state, items: [...state.items], seenKeys: [...state.seenKeys], loadedPages: [...state.loadedPages] }
  const seen = new Set(state.seenKeys)
  const items = [...state.items]
  for (const raw of page.items) {
    if (!isRecord(raw)) continue
    const key = lyricItemKey(raw as LyricItem)
    if (seen.has(key)) continue
    seen.add(key)
    items.push({ ...(raw as LyricItem) })
  }
  const pageNumber = Math.max(1, Math.floor(Number(page.page) || 1))
  const loadedPages = state.loadedPages.includes(pageNumber)
    ? [...state.loadedPages]
    : [...state.loadedPages, pageNumber].sort((left, right) => left - right)
  const hasMore = page.hasMore !== undefined
    ? Boolean(page.hasMore)
    : Boolean(state.hasMore) || (page.nextPage !== null && page.nextPage !== undefined) || Boolean(page.nextCursor)
  const total = page.total === null || page.total === undefined ? state.total : Math.max(0, Math.floor(Number(page.total) || 0))
  const cursor = page.nextCursor !== undefined ? page.nextCursor
    : page.cursor !== undefined ? page.cursor
      : state.cursor
  const nextPage = page.nextPage !== undefined ? page.nextPage : state.nextPage
  return {
    items,
    seenKeys: [...seen],
    loadedPages,
    cursor: cursor ?? null,
    nextPage: nextPage ?? null,
    hasMore,
    total,
  }
}

/** 合并任意来源的增量条目（例如 fetch 后回填的歌词详情）。 */
export function appendLyricItems(
  state: IncrementalLyricsState,
  incoming: readonly LyricItem[],
): IncrementalLyricsState {
  return mergeLyricPage(state, { items: incoming, page: Math.max(1, ...state.loadedPages), hasMore: state.hasMore })
}

/** 判断某条是否已加载。 */
export function hasLyricItem(state: IncrementalLyricsState, item: LyricItem): boolean {
  return state.seenKeys.includes(lyricItemKey(item))
}

/** 返回尚未加载的条目，便于分批投递。 */
export function selectNewItems(state: IncrementalLyricsState, incoming: readonly LyricItem[]): LyricItem[] {
  const seen = new Set(state.seenKeys)
  return incoming.filter((item) => {
    if (!isRecord(item)) return false
    const key = lyricItemKey(item)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
