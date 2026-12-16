<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, ref } from 'vue'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { startKaraokeTask, eventMessage, eventResults, type KaraokeEvent, type KaraokeTask } from '@/features/karaoke/api'
import { karaokeStore } from '@/features/karaoke/store'
import { buildProjectPayload, saveKaraokeProject } from '@/features/karaoke/engine/project'
import { timingHasExistingProject, type TimingImportChoice } from '@/features/karaoke/engine/timingImport'
import KaraokeCard from '@/features/karaoke/components/KaraokeCard.vue'
import TimingImportConflictDialog from '@/features/karaoke/components/TimingImportConflictDialog.vue'

// KeepAlive 的 include 按组件名匹配；缓存本页，切到打轴再切回时保留检索结果。
defineOptions({ name: 'LyricsSearchStep' })
import {
  matchDetailText,
  pickImportText,
  pickLyricsTrack,
  restoreIntroLines,
  songNameFromFile,
  sourceNoteText,
  type LyricsLrcMode,
  type LyricsTracksLike,
  type LyricsViewMode,
} from '@/features/karaoke/engine/lyricsSearch.ts'

interface SearchResult {
  songId?: number | string
  id?: string
  name: string
  artist: string
  album?: string
  durationMs?: number
  source?: string
  sourceLabel?: string
  wordLevel?: boolean
  titleScore?: number
  artistScore?: number
  albumScore?: number
  lyricsScore?: number
  matchSource?: string
}

/** 后端 fetch_lyrics 会同时回行级 / 逐字 / 纯文本 / 译文四轨，这里只做展示选择。 */
interface LyricsTracks {
  line: string
  verbatim: string
  plain: string
  translation: string
  annotation: string
}

const SOURCE_OPTIONS = [
  { label: '聚合', value: 'all' },
  { label: 'QQ音乐', value: 'qq' },
  { label: '酷狗音乐', value: 'kugou' },
  { label: '网易云音乐', value: 'netease' },
  { label: 'LRCLIB', value: 'lrclib' },
  { label: 'UtaTen', value: 'utaten' },
]

const SOURCE_LABEL: Record<string, string> = {
  netease: '网易云音乐',
  qq: 'QQ音乐',
  kugou: '酷狗音乐',
  lrclib: 'LRCLIB',
  utaten: 'UtaTen',
}

const query = ref('')
const source = ref('all')
const results = ref<SearchResult[]>([])
const selected = ref<SearchResult | null>(null)
const lyricsText = ref('')
/** 后端保留的「含介绍」原文；仅在 omitIntro 关闭时用于预览/导入。 */
const rawLyricsText = ref('')
/** 同一份含介绍文本的字级版本：介绍行也带逐字时间戳，对齐参考项目。 */
const rawVerbatimLyrics = ref('')
const lyricsFormat = ref('lrc')
const lyricsSource = ref('')
const fetchedSongName = ref('')
const searching = ref(false)
const progress = ref(0)
const message = ref('')
const omitIntro = ref(true)
/** 原文 / 中文译文 */
const viewMode = ref<'original' | 'translation'>('original')
/** 按行 LRC / 按字 LRC */
const lrcMode = ref<'line' | 'word'>('line')
const copied = ref(false)
const dropActive = ref(false)
const importConflictOpen = ref(false)
const savingProject = ref(false)
const pendingImport = ref<{ name: string; text: string; format: string; source: string } | null>(null)
const existingProjectName = computed(() => (
  karaokeStore.track?.name?.trim() || (karaokeStore.track?.lines?.length ? '未命名打轴项目' : '')
))
const tracks = ref<LyricsTracks>({ line: '', verbatim: '', plain: '', translation: '', annotation: '' })

const SEARCH_PAGE_SIZE = 25
const hasMore = ref(false)
const loadingMore = ref(false)
const pendingResults = ref<SearchResult[]>([])
const nextProviderPages = ref<Record<string, number>>({})
const appending = ref(false)

let task: KaraokeTask | null = null
let messageTimer: ReturnType<typeof setTimeout> | null = null

/** 一次性提示（错误 / 已停止）：短暂显示后自动收起任务条。 */
function flashMessage(text: string, ms = 4000): void {
  if (messageTimer) clearTimeout(messageTimer)
  message.value = text
  messageTimer = setTimeout(() => {
    message.value = ''
    messageTimer = null
  }, ms)
}

function clearMessage(): void {
  if (messageTimer) clearTimeout(messageTimer)
  messageTimer = null
  message.value = ''
}

function labelOf(row: SearchResult): string {
  return row.sourceLabel || SOURCE_LABEL[row.source || ''] || row.source || '未知来源'
}

function durationText(ms?: number): string {
  if (!ms || ms <= 0) return '-'
  const total = Math.floor(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  const milli = Math.floor((ms % 1000) / 10)
  return `${m}:${String(s).padStart(2, '0')}.${String(milli).padStart(2, '0')}`
}

/** 当前选中的歌词轨：译文优先看 translation，逐字优先看 verbatim。 */
const activeTrackText = computed(() => pickLyricsTrack(
  tracks.value as LyricsTracksLike,
  lyricsText.value,
  viewMode.value as LyricsViewMode,
  lrcMode.value as LyricsLrcMode,
))

/**
 * 「省略歌曲介绍」只切换介绍行的显隐：正文仍取当前轨道，
 * 取消勾选时把后端保留的介绍行补回来，不把逐字轨换成原始按行文本。
 * 译文轨本身没有对应的原文介绍，不混用两种语言。
 */
const withOptionalIntro = (text: string, original: boolean, wordTrack = false): string => {
  if (omitIntro.value || !rawLyricsText.value || !original) return text
  // 按字视图直接用后端算好的「含介绍」逐字轨，介绍行也有字级时间戳。
  if (wordTrack && rawVerbatimLyrics.value) return rawVerbatimLyrics.value
  const cleaned = tracks.value.line || lyricsText.value || tracks.value.plain || ''
  return restoreIntroLines(rawLyricsText.value, cleaned, text)
}

const displayedLyrics = computed(() => {
  // 前端不做介绍行过滤，只把后端保留的介绍行补回当前选中的轨道。
  let text = withOptionalIntro(activeTrackText.value, viewMode.value === 'original', lrcMode.value === 'word')
  if (!text.trim()) {
    return viewMode.value === 'translation'
      ? '当前来源没有提供中文译文，可切换到「原文」查看歌词。'
      : ''
  }
  if (lrcMode.value === 'word' && !/<\d{1,3}:\d{2}\.\d{2}>/.test(text)) {
    // 只有行级歌词时，按 CJK 单字 / 拉丁整词切分，仅作逐字预览，不改变导入文本。
    text = text
      .split(/\r?\n/)
      .map((line) => {
        const m = line.match(/^(\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\])(.*)$/)
        const body = m ? m[2] : line
        const words = body.match(/[A-Za-z]+(?:['’][A-Za-z]+)*|[^\s]/g) || []
        return (m ? m[1] + ' ' : '') + words.join(' ')
      })
      .join('\n')
  }
  return text.replace(/\n{3,}/g, '\n\n').trim()
})

/** 匹配字段明细：与参考软件一致显示「歌名 100 / 歌手 0 / 专辑 25 / 歌词 0」。 */
const matchDetail = computed(() => matchDetailText(selected.value))

/** 来源说明：优先同步字幕、逐字歌词，缺失时提示可换来源。 */
const sourceNote = computed(() => (
  selected.value ? sourceNoteText(labelOf(selected.value), tracks.value, Boolean(lyricsText.value)) : ''
))

const canShowTranslation = computed(() => Boolean(tracks.value.translation))

function rowKey(row: SearchResult): string {
  return row.id || String(row.songId || `${row.source || ''}:${row.name}:${row.artist}`)
}

function handleEvent(ev: KaraokeEvent) {
  const msg = eventMessage(ev)
  if (msg) message.value = msg
  if (ev.type === 'task_progress') {
    progress.value = Number(ev.payload?.percent ?? 0)
  } else if (ev.type === 'task_done') {
    const isSearchDone = searching.value || appending.value
    searching.value = false
    loadingMore.value = false
    progress.value = 100
    // 检索/拉取完成后收起任务条，不再挂着「正在…」。
    clearMessage()
    if (isSearchDone) {
      const rows = eventResults<SearchResult>(ev)
      pendingResults.value = Array.isArray(ev.payload?.overflowResults)
        ? ev.payload.overflowResults as SearchResult[] : []
      nextProviderPages.value = (ev.payload?.nextProviderPages && typeof ev.payload.nextProviderPages === 'object')
        ? ev.payload.nextProviderPages as Record<string, number> : {}
      hasMore.value = pendingResults.value.length > 0 || Object.keys(nextProviderPages.value).length > 0
      if (rows.length) {
        if (appending.value) {
          const seen = new Set(results.value.map(rowKey))
          const fresh = rows.filter((row) => !seen.has(rowKey(row)))
          results.value = [...results.value, ...fresh]
          karaokeStore.log(`已追加 ${fresh.length} 条歌词结果`, 'ok')
        } else {
          results.value = rows
          karaokeStore.log(`歌词检索完成，已加载 ${rows.length} 条结果`, 'ok')
        }
      }
      appending.value = false
    }
    const text = String(ev.payload?.lyricsText ?? '')
    if (text) {
      lyricsText.value = text
      rawLyricsText.value = String(ev.payload?.rawLyricsText ?? '')
      rawVerbatimLyrics.value = String(ev.payload?.rawVerbatimLyrics ?? '')
      lyricsFormat.value = String(ev.payload?.format || 'lrc')
      lyricsSource.value = String(ev.payload?.source || selected.value?.source || '')
      fetchedSongName.value = String(ev.payload?.songName || selected.value?.name || '在线歌词')
      tracks.value = {
        line: String(ev.payload?.lineLyrics ?? ''),
        verbatim: String(ev.payload?.verbatimLyrics ?? ''),
        plain: String(ev.payload?.plainLyrics ?? ''),
        translation: String(ev.payload?.translationLyrics ?? ''),
        annotation: String(ev.payload?.annotationLyrics ?? ''),
      }
      // 没有译文时不要停留在空白视图上。
      if (viewMode.value === 'translation' && !tracks.value.translation) viewMode.value = 'original'
      if (lrcMode.value === 'word' && !tracks.value.verbatim && !selected.value?.wordLevel) lrcMode.value = 'line'
      copied.value = false
      karaokeStore.log(`已拉取歌词：${fetchedSongName.value}`, 'ok')
    }
    task?.stop()
    task = null
  } else if (ev.type === 'error') {
    searching.value = false
    loadingMore.value = false
    appending.value = false
    karaokeStore.log(`歌词任务失败：${msg || '未知错误'}`, 'error')
    flashMessage(`歌词任务失败：${msg || '未知错误'}`)
    task?.stop()
    task = null
  }
}

async function runSearch() {
  const q = query.value.trim()
  if (!q || searching.value) return
  searching.value = true
  loadingMore.value = false
  appending.value = false
  pendingResults.value = []
  nextProviderPages.value = {}
  hasMore.value = false
  progress.value = 0
  results.value = []
  selected.value = null
  lyricsText.value = ''
  rawLyricsText.value = ''
  rawVerbatimLyrics.value = ''
  tracks.value = { line: '', verbatim: '', plain: '', translation: '', annotation: '' }
  message.value = '正在检索…'
  try {
    task = await startKaraokeTask('lyrics_search', {
      query: q,
      limit: SEARCH_PAGE_SIZE,
      providerPages: nextProviderPages.value,
      sources: source.value === 'all' ? [] : [source.value],
    }, handleEvent)
    karaokeStore.log(`开始检索歌词：${q}`)
  } catch (error) {
    searching.value = false
    flashMessage(String(error))
    karaokeStore.log(`歌词检索启动失败：${String(error)}`, 'error')
  }
}

function appendPending(): void {
  const chunk = pendingResults.value.slice(0, SEARCH_PAGE_SIZE)
  pendingResults.value = pendingResults.value.slice(SEARCH_PAGE_SIZE)
  const seen = new Set(results.value.map(rowKey))
  const fresh = chunk.filter((row) => !seen.has(rowKey(row)))
  results.value = [...results.value, ...fresh]
  hasMore.value = pendingResults.value.length > 0 || Object.keys(nextProviderPages.value).length > 0
  if (fresh.length) karaokeStore.log(`已追加 ${fresh.length} 条歌词结果`, 'ok')
}

async function loadMore() {
  const q = query.value.trim()
  if (!q || !hasMore.value || searching.value || loadingMore.value) return
  // 参考项目做法：优先消费本批溢出的候选，耗尽后才让各来源翻下一页。
  if (pendingResults.value.length) {
    appendPending()
    return
  }
  loadingMore.value = true
  appending.value = true
  try {
    task = await startKaraokeTask('lyrics_search', {
      query: q,
      limit: SEARCH_PAGE_SIZE,
      providerPages: nextProviderPages.value,
      sources: source.value === 'all' ? [] : [source.value],
    }, handleEvent)
  } catch (error) {
    loadingMore.value = false
    appending.value = false
    flashMessage(String(error))
    karaokeStore.log(`加载更多歌词失败：${String(error)}`, 'error')
  }
}

function onResultsScroll(event: Event) {
  const el = event.target as HTMLElement
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 48) void loadMore()
}

async function fetchLyrics(row: SearchResult) {
  if (searching.value) return
  selected.value = row
  searching.value = true
  progress.value = 0
  lyricsText.value = ''
  rawLyricsText.value = ''
  rawVerbatimLyrics.value = ''
  tracks.value = { line: '', verbatim: '', plain: '', translation: '', annotation: '' }
  message.value = `正在拉取《${row.name}》的歌词…`
  try {
    task = await startKaraokeTask('lyrics_fetch', {
      id: row.id || String(row.songId ?? ''),
      songId: row.songId,
      songName: `${row.name} - ${row.artist}`,
    }, handleEvent)
  } catch (error) {
    searching.value = false
    flashMessage(String(error))
    karaokeStore.log(`歌词拉取失败：${String(error)}`, 'error')
  }
}

async function copyLyrics() {
  const text = displayedLyrics.value
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    document.body.removeChild(ta)
  }
  copied.value = true
  karaokeStore.log('歌词已复制到剪贴板', 'ok')
}

function importToTiming() {
  // 导入始终用原文轨：译文只用于预览核对。
  // 「省略歌曲介绍」只影响介绍行，按字/按行轨的取舍与预览保持一致。
  const importText = withOptionalIntro(
    pickImportText(tracks.value, lyricsText.value, lrcMode.value as LyricsLrcMode),
    true,
    lrcMode.value === 'word',
  )
  if (!importText.trim()) return
  pendingImport.value = {
    name: fetchedSongName.value || selected.value?.name || query.value.trim() || '在线歌词',
    text: importText,
    format: lyricsFormat.value || 'lrc',
    source: lyricsSource.value || selected.value?.source || '',
  }
  // 参考项目：打轴模块已有数据时先询问，而不是静默覆盖。
  if (timingHasExistingProject(karaokeStore.track)) {
    importConflictOpen.value = true
    return
  }
  flushImport()
}

function flushImport() {
  const pending = pendingImport.value
  if (!pending) return
  karaokeStore.handoff('lyrics', pending)
  karaokeStore.log(
    `歌词已导入打轴：${pending.name}（${lrcMode.value === 'word' && tracks.value.verbatim ? '逐字' : '按行'}）`,
    'ok',
  )
  importConflictOpen.value = false
  pendingImport.value = null
  karaokeStore.setStep(3)
}

function cancelImport() {
  importConflictOpen.value = false
  pendingImport.value = null
}

async function handleImportChoice(choice: TimingImportChoice) {
  if (choice === 'cancel') {
    cancelImport()
    return
  }
  if (choice === 'save') {
    const track = karaokeStore.track
    if (track?.lines?.length) {
      savingProject.value = true
      try {
        const name = track.name?.trim() || pendingImport.value?.name || '未命名打轴项目'
        const payload = buildProjectPayload(track, karaokeStore.style, karaokeStore.background, name)
        const saved = await saveKaraokeProject(payload)
        karaokeStore.log(`已保存打轴项目：${saved.path || payload.name}`, 'ok')
      } catch (error) {
        karaokeStore.log(`保存打轴项目失败，已取消导入：${String(error)}`, 'error')
        return
      } finally {
        savingProject.value = false
      }
    }
  }
  // 保存后新建 / 直接覆盖：清掉旧工程，打轴页会基于新歌词重建。
  karaokeStore.handoff('track', null)
  karaokeStore.handoff('timing', null)
  flushImport()
}

function stopTask() {
  task?.stop()
  task = null
  searching.value = false
  flashMessage('任务已停止', 2500)
}

/** 从文件名里剥掉音轨号、括号备注和扩展名，得到可直接搜索的歌名。 */
const LYRICS_EXT = /\.(lrc|txt|krc|yrc|srt|ass|sug|json)$/i
let unlistenDrop: (() => void) | null = null
let dropRegistered = false

async function registerLyricsDrop() {
  if (dropRegistered) return
  try {
    unlistenDrop = await getCurrentWebview().onDragDropEvent((event) => {
      const type = event.payload.type
      if (type === 'over' || type === 'enter') {
        dropActive.value = true
      } else if (type === 'drop') {
        dropActive.value = false
        const paths = (event.payload as { paths?: string[] }).paths || []
        const file = paths.find(path => LYRICS_EXT.test(path))
        if (!file) {
          if (paths.length) karaokeStore.log('拖入的文件不是歌词文件（支持 lrc/txt/krc/yrc/srt/ass/sug/json）', 'error')
          return
        }
        const name = songNameFromFile(file)
        if (!name) return
        query.value = name
        karaokeStore.log(`已从歌词文件提取歌名：${name}`, 'ok')
      } else {
        dropActive.value = false
      }
    })
    dropRegistered = true
  } catch {
    // 非 Tauri 环境（浏览器预览）不支持窗口拖放，静默降级
  }
}

function releaseLyricsDrop() {
  unlistenDrop?.()
  unlistenDrop = null
  dropRegistered = false
  dropActive.value = false
}

function pauseSearch() {
  task?.stop()
  task = null
  searching.value = false
  clearMessage()
}

// KeepAlive：本页缓存，切到打轴再切回时保留检索结果，只停掉后台任务。
onActivated(() => { void registerLyricsDrop() })
onDeactivated(() => {
  pauseSearch()
  releaseLyricsDrop()
})

onBeforeUnmount(() => {
  pauseSearch()
  releaseLyricsDrop()
})
</script>

<template>
  <div class="lyrics-step">
    <div class="k-page-head">
      <h2>歌词检索</h2>
      <p>按用途选源：<a class="link" @click.prevent="source = 'utaten'">日语注音 · UtaTen</a> | <a class="link" @click.prevent="source = 'qq'">逐行时间轴 · QQ音乐</a>。选歌后可在预览中核对注音和时间轴。</p>
    </div>

    <div class="k-card search-panel" :class="{ 'search-panel--drop': dropActive }">
      <div class="search-bar">
        <select v-model="source" class="k-select search-source">
          <option v-for="opt in SOURCE_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
        </select>
        <input
          v-model="query"
          class="k-input search-input"
          placeholder="例如: Recollect / Reweave / Redo / Realize（也可以把歌词文件拖到这里自动提取歌名）"
          @keydown.enter="runSearch"
        />
        <button class="k-btn k-btn--primary search-btn" :disabled="searching || !query.trim()" @click="runSearch">
          {{ searching ? '搜索中…' : '搜索歌曲' }}
        </button>
      </div>
      <div class="k-hint search-hint">
        <template v-if="loadingMore">已加载 {{ results.length }} 条结果，正在加载更多...</template>
        <template v-else-if="searching">正在检索 {{ SOURCE_OPTIONS.find(o => o.value === source)?.label }}…</template>
        <template v-else>已加载 {{ results.length }} 条搜索结果，当前来源：{{ SOURCE_OPTIONS.find(o => o.value === source)?.label }}。点击结果行可拉取歌词。</template>
        <span v-if="message" class="search-hint__flash">{{ message }}</span>
      </div>
    </div>

    <div class="result-grid">
      <KaraokeCard title="匹配结果" sub="结果优先保留各来源原始搜索顺位，再按歌曲、艺术家、专辑匹配度修正；同一首歌会保留不同来源。向下滚动可继续加载更多结果。">
        <div class="table-wrap" @scroll="onResultsScroll">
          <table class="k-table">
            <thead>
              <tr><th>歌曲</th><th>艺术家</th><th>专辑</th><th>时长</th><th>来源</th></tr>
            </thead>
            <tbody>
              <tr v-for="(row, index) in results" :key="`${row.id || row.songId}-${index}`"
                  :class="{ 'row-active': selected === row }" @click="fetchLyrics(row)">
                <td class="song-name">{{ row.name }}</td>
                <td>{{ row.artist || '-' }}</td>
                <td class="album-cell">{{ row.album || '-' }}</td>
                <td class="k-mono">{{ durationText(row.durationMs) }}</td>
                <td class="source-cell">{{ labelOf(row) }}<span v-if="row.wordLevel" class="k-tag k-tag--ok" title="来源提供逐字歌词">逐字</span></td>
              </tr>
              <tr v-if="!results.length">
                <td colspan="5" class="k-hint empty-cell">{{ searching ? '正在检索…' : '暂无结果，请先搜索歌曲。' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="load-more-row">
          <span v-if="loadingMore" class="k-hint load-more__loading">加载中...</span>
          <button v-else-if="hasMore" class="k-btn k-btn--ghost load-more" :disabled="searching" @click="loadMore">
            加载更多结果
          </button>
          <span v-else-if="results.length" class="k-hint">已加载全部结果</span>
        </div>
      </KaraokeCard>

      <KaraokeCard title="歌词预览">
        <template #actions>
          <div class="preview-tools">
            <button class="k-btn k-btn--ghost" :disabled="!displayedLyrics" @click="copyLyrics">{{ copied ? '已复制' : '复制歌词' }}</button>
            <button class="k-btn k-btn--primary" :disabled="!activeTrackText.trim()" @click="importToTiming">➤ 导入到打轴</button>
          </div>
        </template>

        <div class="preview-options">
          <label class="check-label"><input type="checkbox" v-model="omitIntro" /> 省略歌曲介绍</label>
          <select v-model="viewMode" class="k-select mini-select">
            <option value="original">原文</option>
            <option value="translation">中文译文</option>
          </select>
          <select v-model="lrcMode" class="k-select mini-select">
            <option value="line">按行 LRC</option>
            <option value="word">按字 LRC</option>
          </select>
          <span v-if="viewMode === 'translation' && !canShowTranslation" class="k-hint">该来源没有译文</span>
          <span v-else-if="lrcMode === 'word' && !tracks.verbatim" class="k-hint">该来源没有逐字歌词，按单字切分预览</span>
        </div>

        <div class="preview-head">
          <b class="preview-title">{{ fetchedSongName || selected?.name || '未选择歌曲' }}</b>
        </div>
        <div class="meta-row">
          <span><b>歌手:</b> {{ selected?.artist || '-' }}</span>
          <span><b>专辑:</b> {{ selected?.album || '-' }}</span>
          <span><b>来源:</b> {{ selected ? labelOf(selected) : '-' }}</span>
        </div>
        <div v-if="matchDetail" class="meta-row meta-row--match">{{ matchDetail }}</div>
        <div v-if="sourceNote" class="meta-row meta-row--note">{{ sourceNote }}</div>
        <textarea class="k-textarea lyrics-area k-mono" readonly :value="displayedLyrics"
                  placeholder="搜索后选择一首歌，即可查看逐行或按字的 LRC 预览。歌词会显示在这里。"></textarea>
      </KaraokeCard>
    </div>

    <TimingImportConflictDialog
      :open="importConflictOpen"
      :project-name="existingProjectName"
      @choice="handleImportChoice"
      @close="cancelImport"
    />
  </div>
</template>

<style scoped>
.lyrics-step { display: flex; flex-direction: column; gap: 12px; min-height: 0; }
.search-panel { display: flex; flex-direction: column; gap: 8px; }
.search-bar { display: flex; gap: 8px; align-items: center; }
.search-source { width: 130px; flex: 0 0 auto; }
.search-input { flex: 1; height: 32px; }
.search-btn { height: 32px; padding: 0 22px; }
.result-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px; flex: 1; min-height: 0; align-items: stretch; }
.result-grid > .k-card { display: flex; flex-direction: column; min-height: 0; }
.result-grid > .k-card > .k-card__head { flex: 0 0 auto; }
.table-wrap { flex: 1 1 auto; min-height: 0; max-height: none; overflow: auto; }
.search-hint__flash { margin-left: 8px; color: var(--k-red); }
.load-more-row { display: flex; justify-content: center; padding-top: 8px; }
.load-more__loading { color: var(--k-muted); }
.load-more { min-width: 130px; }
.k-table th { position: sticky; top: 0; background: var(--k-card); z-index: 1; }
.k-table td { max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-table tbody tr { cursor: pointer; }
.k-table tbody tr.row-active td { background: var(--k-accent-soft); }
.k-table tbody tr.row-active td:first-child { border-left: 2px solid var(--k-accent); }
.song-name { color: var(--k-text); font-weight: 600; }
.album-cell { color: var(--k-muted); }
.source-cell { color: var(--k-accent); display: flex; gap: 6px; align-items: center; }
.empty-cell { text-align: center; padding: 32px 8px; }
.preview-tools { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
.preview-options { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 8px; }
.preview-head { margin-bottom: 4px; }
.preview-title { font-size: 15px; font-weight: 600; }
.check-label { font-size: 11px; color: var(--k-accent); display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.check-label input { accent-color: var(--k-accent); }
.mini-select { width: auto; min-width: 92px; padding: 5px 6px; }
.meta-row { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; margin-bottom: 6px; font-size: 11px; color: var(--k-muted); }
.meta-row b { color: var(--k-text); font-weight: 500; }
.meta-row--match { color: var(--k-text); }
.meta-row--note { color: var(--k-accent); }
.import-btn { margin-left: auto; }
.link { color: var(--k-accent); cursor: pointer; text-decoration: none; }
.search-panel--drop { border-color: var(--k-accent); background: var(--k-accent-soft); }
.lyrics-area { flex: 1 1 auto; height: auto; min-height: 260px; max-height: none; font-size: 11px; line-height: 1.7; background: var(--k-card); }
@media (max-width: 1100px) { .result-grid { grid-template-columns: 1fr; } }
</style>
