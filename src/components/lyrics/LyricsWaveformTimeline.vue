<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { invoke } from '@tauri-apps/api/core'
import EditorWaveform from '@/components/editor/EditorWaveform.vue'
import {
  MAX_PX_PER_SEC,
  MIN_LINE_MS,
  MIN_PX_PER_SEC,
  activeLineId,
  moveLine,
  pxToSeconds,
  resizeLine,
  secondsToPx,
  timelineWidthSeconds,
  zoomAround,
  type TimelineLine,
} from '@/utils/lyricsTimeline'

interface WaveformPeaks {
  peaks: number[]
  channelPeaks?: number[][]
  duration: number
  channels: number
}

const WAVE_HEIGHT = 64
const DEFAULT_PX_PER_SEC = 36
const ZOOM_STEP = 1.6
/** Full-song resolution used by the editor mixer; detailed peaks take over when zoomed. */
const FULL_RESOLUTION = 2200

const props = defineProps<{
  /** Media path (audio or video); the backend decodes both. */
  path: string
  /** Total audio duration in seconds. Falls back to the last line end when unknown. */
  duration: number
  /** Playback position in seconds. */
  currentTime: number
  /** Lyric lines in milliseconds, normally mapped from `editRows`. */
  lines: readonly TimelineLine[]
  activeId?: string
}>()

const emit = defineEmits<{
  seek: [seconds: number]
  'update:line': [id: string, startMs: number, endMs: number]
  active: [id: string]
}>()

const { t } = useI18n()

const scroller = ref<HTMLElement | null>(null)
const contentEl = ref<HTMLElement | null>(null)
const pxPerSec = ref(DEFAULT_PX_PER_SEC)
const peaks = ref<number[]>([])
const channelPeaks = ref<number[][]>([])
const channels = ref(1)
const peaksDuration = ref(0)
const loadingPeaks = ref(false)

const durationSec = computed(() => {
  if (Number.isFinite(props.duration) && props.duration > 0) return props.duration
  const maxEnd = props.lines.reduce((max, line) => Math.max(max, line.end), 0)
  return maxEnd > 0 ? maxEnd / 1000 : 1
})
const durationMs = computed(() => Math.max(MIN_LINE_MS, Math.round(durationSec.value * 1000)))
const assetDurationSec = computed(() => (peaksDuration.value > 0 ? peaksDuration.value : durationSec.value))
const contentWidth = computed(() => Math.max(1, Math.round(timelineWidthSeconds(durationSec.value, pxPerSec.value))))
const playheadPx = computed(() => {
  const seconds = Math.max(0, Math.min(durationSec.value, props.currentTime || 0))
  return Math.min(contentWidth.value, secondsToPx(seconds, pxPerSec.value))
})

const displayLines = computed(() => {
  const pending = preview.value
  if (!pending) return props.lines
  return props.lines.map((line) => (line.id === pending.id ? { ...line, start: pending.start, end: pending.end } : line))
})

const highlightId = computed(() => {
  const nowMs = Math.round((props.currentTime || 0) * 1000)
  const fromTime = activeLineId(props.lines, nowMs)
  if (fromTime) return fromTime
  return props.activeId || ''
})

const canZoomOut = computed(() => pxPerSec.value > MIN_PX_PER_SEC + 0.5)
const canZoomIn = computed(() => pxPerSec.value < MAX_PX_PER_SEC - 0.5)

// ---- waveform peaks ----
let peaksToken = 0

async function loadPeaks() {
  const path = props.path
  const token = ++peaksToken
  if (!path) {
    peaks.value = []
    channelPeaks.value = []
    peaksDuration.value = 0
    loadingPeaks.value = false
    return
  }
  loadingPeaks.value = true
  try {
    const result = await invoke<WaveformPeaks>('generate_waveform_peaks', {
      payload: { path, resolution: FULL_RESOLUTION },
    })
    if (token !== peaksToken) return
    peaks.value = result.peaks?.length ? result.peaks : []
    channelPeaks.value = result.channelPeaks || []
    channels.value = Number(result.channels || 0) || 1
    peaksDuration.value = Number(result.duration || 0)
  } catch {
    if (token === peaksToken) {
      peaks.value = []
      channelPeaks.value = []
      peaksDuration.value = 0
    }
  } finally {
    if (token === peaksToken) loadingPeaks.value = false
  }
}

// ---- zoom / scroll ----
let hasUserZoomed = false
let resizeObserver: ResizeObserver | null = null

function clampZoom(value: number) {
  return Math.max(MIN_PX_PER_SEC, Math.min(MAX_PX_PER_SEC, value))
}

function applyZoom(next: number, anchorPx: number) {
  const target = clampZoom(next)
  if (Math.abs(target - pxPerSec.value) < 0.01) return
  const snap = zoomAround(pxPerSec.value, target, anchorPx, scroller.value?.scrollLeft || 0)
  pxPerSec.value = snap.pxPerSec
  void nextTick(() => {
    if (scroller.value) scroller.value.scrollLeft = snap.scrollLeft
  })
}

function zoomBy(factor: number, anchorPx?: number) {
  hasUserZoomed = true
  const anchor = anchorPx ?? (scroller.value ? scroller.value.clientWidth / 2 : 0)
  applyZoom(pxPerSec.value * factor, anchor)
}

function fitTimeline() {
  const el = scroller.value
  if (!el) return
  const target = durationSec.value > 0 ? el.clientWidth / durationSec.value : MIN_PX_PER_SEC
  pxPerSec.value = clampZoom(target)
  el.scrollLeft = 0
}

let userScrollLockUntil = 0
let lastFollowScrollAt = 0
function markUserScroll() {
  userScrollLockUntil = Date.now() + 1200
}

function onWheel(event: WheelEvent) {
  const el = scroller.value
  if (!el) return
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault()
    const anchor = event.clientX - el.getBoundingClientRect().left
    const factor = Math.exp(-event.deltaY * 0.0015)
    zoomBy(factor, anchor)
    markUserScroll()
    return
  }
  // Shift + wheel (or a trackpad's horizontal delta) scrolls the timeline without hijacking the page.
  const horizontal = event.shiftKey ? event.deltaY : event.deltaX
  if (horizontal !== 0 && el.scrollWidth > el.clientWidth) {
    event.preventDefault()
    el.scrollLeft += horizontal
    markUserScroll()
  }
}

function followPlayhead() {
  const el = scroller.value
  if (!el || drag.value) return
  if (Date.now() < userScrollLockUntil) return
  if (el.scrollWidth <= el.clientWidth) return
  const x = playheadPx.value
  const left = el.scrollLeft
  const right = left + el.clientWidth
  if (x < left + 8 || x > right - 8) {
    const now = Date.now()
    // Smooth scrolling is async; without this the 4 Hz timeupdate restarts it constantly.
    if (now - lastFollowScrollAt < 400) return
    lastFollowScrollAt = now
    const nextLeft = Math.max(0, x - el.clientWidth / 2)
    if (typeof el.scrollTo === 'function') el.scrollTo({ left: nextLeft, behavior: 'smooth' })
    else el.scrollLeft = nextLeft
  }
}

// ---- pointer drag ----
type DragMode = 'move' | 'start' | 'end'
interface DragState {
  id: string
  mode: DragMode
  pointerId: number
  captureEl: HTMLElement | null
  startX: number
  originStart: number
  originEnd: number
  lastStart: number
  lastEnd: number
  moved: boolean
}

const drag = ref<DragState | null>(null)
const preview = ref<{ id: string; start: number; end: number } | null>(null)
let suppressNextClick = false

function beginDrag(event: PointerEvent, line: TimelineLine, mode: DragMode) {
  if (event.button !== 0) return
  event.preventDefault()
  event.stopPropagation()
  suppressNextClick = false
  const target = event.currentTarget as HTMLElement | null
  target?.setPointerCapture?.(event.pointerId)
  drag.value = {
    id: line.id,
    mode,
    pointerId: event.pointerId,
    captureEl: target,
    startX: event.clientX,
    originStart: line.start,
    originEnd: line.end,
    lastStart: line.start,
    lastEnd: line.end,
    moved: false,
  }
  preview.value = { id: line.id, start: line.start, end: line.end }
  window.addEventListener('pointermove', onDragMove)
  window.addEventListener('pointerup', endDrag)
  window.addEventListener('pointercancel', endDrag)
}

function onDragMove(event: PointerEvent) {
  const state = drag.value
  if (!state) return
  const deltaMs = pxToSeconds(event.clientX - state.startX, pxPerSec.value) * 1000
  const origin = { start: state.originStart, end: state.originEnd }
  let next: { start: number; end: number }
  if (state.mode === 'move') {
    next = moveLine(origin, deltaMs, durationMs.value)
  } else if (state.mode === 'start') {
    next = resizeLine(origin, 'start', state.originStart + deltaMs, durationMs.value)
  } else {
    next = resizeLine(origin, 'end', state.originEnd + deltaMs, durationMs.value)
  }
  if (next.start === state.lastStart && next.end === state.lastEnd) return
  state.moved = true
  state.lastStart = next.start
  state.lastEnd = next.end
  preview.value = { id: state.id, start: next.start, end: next.end }
  emit('update:line', state.id, next.start, next.end)
}

function endDrag(event?: PointerEvent) {
  const state = drag.value
  if (!state) return
  window.removeEventListener('pointermove', onDragMove)
  window.removeEventListener('pointerup', endDrag)
  window.removeEventListener('pointercancel', endDrag)
  try {
    state.captureEl?.releasePointerCapture?.(state.pointerId)
  } catch {
    // The pointer may already have been released by the browser.
  }
  suppressNextClick = state.moved
  drag.value = null
  preview.value = null
  // A click on a block never reaches the wave background, so seek here when nothing moved.
  if (!state.moved && state.mode === 'move' && event?.type === 'pointerup') {
    suppressNextClick = true
    seekAtClientX(event.clientX)
  }
}

// ---- seek ----
function seekAtClientX(clientX: number) {
  const el = contentEl.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const raw = pxToSeconds(clientX - rect.left, pxPerSec.value)
  emit('seek', Math.max(0, Math.min(durationSec.value, raw)))
}

function onContentClick(event: MouseEvent) {
  if (drag.value) return
  seekAtClientX(event.clientX)
}

function onBlockClick(event: MouseEvent) {
  event.stopPropagation()
  if (suppressNextClick) {
    suppressNextClick = false
    return
  }
  seekAtClientX(event.clientX)
}

// ---- keyboard on the trim handles ----
function edgeValue(line: TimelineLine, edge: 'start' | 'end') {
  return edge === 'start' ? line.start : line.end
}

function onHandleKeydown(event: KeyboardEvent, line: TimelineLine, edge: 'start' | 'end') {
  let delta = 0
  if (event.key === 'ArrowLeft') delta = event.shiftKey ? -100 : -10
  else if (event.key === 'ArrowRight') delta = event.shiftKey ? 100 : 10
  else return
  event.preventDefault()
  const next = resizeLine({ start: line.start, end: line.end }, edge, edgeValue(line, edge) + delta, durationMs.value)
  if (next.start !== line.start || next.end !== line.end) emit('update:line', line.id, next.start, next.end)
}

// ---- layout ----
function blockStyle(line: TimelineLine) {
  return {
    left: `${secondsToPx(line.start / 1000, pxPerSec.value)}px`,
    width: `${Math.max(4, secondsToPx((line.end - line.start) / 1000, pxPerSec.value))}px`,
  }
}

function formatMs(value: number) {
  const total = Math.max(0, Math.round(value))
  const minutes = Math.floor(total / 60000)
  const seconds = Math.floor((total % 60000) / 1000)
  const millis = total % 1000
  return `${minutes}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`
}

watch(() => props.path, () => { void loadPeaks() }, { immediate: true })
watch(() => props.currentTime, followPlayhead)
watch(highlightId, (id) => emit('active', id))
watch(durationSec, () => {
  if (!hasUserZoomed) void nextTick(fitTimeline)
})

onMounted(() => {
  void nextTick(fitTimeline)
  scroller.value?.addEventListener('wheel', onWheel, { passive: false })
  if (typeof ResizeObserver !== 'undefined' && scroller.value) {
    resizeObserver = new ResizeObserver(() => {
      if (!hasUserZoomed) fitTimeline()
    })
    resizeObserver.observe(scroller.value)
  }
})

onBeforeUnmount(() => {
  peaksToken += 1
  scroller.value?.removeEventListener('wheel', onWheel)
  resizeObserver?.disconnect()
  resizeObserver = null
  endDrag()
})
</script>

<template>
  <div class="lyrics-timeline" role="group" :aria-label="t('lyrics.waveform.title')">
    <div class="lyrics-timeline__toolbar">
      <span class="lyrics-timeline__caption">{{ t('lyrics.waveform.caption') }}</span>
      <div class="lyrics-timeline__zoom">
        <button
          type="button"
          class="lyrics-timeline__button"
          :disabled="!canZoomOut"
          :aria-label="t('lyrics.waveform.zoomOut')"
          :title="t('lyrics.waveform.zoomOut')"
          @click="zoomBy(1 / ZOOM_STEP)"
        >−</button>
        <span class="lyrics-timeline__scale">{{ Math.round(pxPerSec) }} px/s</span>
        <button
          type="button"
          class="lyrics-timeline__button"
          :disabled="!canZoomIn"
          :aria-label="t('lyrics.waveform.zoomIn')"
          :title="t('lyrics.waveform.zoomIn')"
          @click="zoomBy(ZOOM_STEP)"
        >+</button>
        <button
          type="button"
          class="lyrics-timeline__button lyrics-timeline__button--fit"
          :title="t('lyrics.waveform.fit')"
          @click="fitTimeline"
        >{{ t('lyrics.waveform.fit') }}</button>
      </div>
    </div>

    <div
      ref="scroller"
      class="lyrics-timeline__scroll"
      @pointerdown="markUserScroll"
    >
      <div
        ref="contentEl"
        class="lyrics-timeline__content"
        :style="{ width: `${contentWidth}px` }"
        role="group"
        :aria-label="t('lyrics.waveform.waveformArea')"
        @click="onContentClick"
      >
        <EditorWaveform
          :peaks="peaks"
          :channel-peaks="channelPeaks"
          :channels="channels"
          :asset-duration="assetDurationSec"
          :offset="0"
          :duration="durationSec"
          :width="contentWidth"
          :height="WAVE_HEIGHT"
          :source-path="props.path"
        />

        <div class="lyrics-timeline__blocks">
          <div
            v-for="line in displayLines"
            :key="line.id"
            class="lyrics-timeline__block"
            :class="{ 'lyrics-timeline__block--active': line.id === highlightId }"
            :style="blockStyle(line)"
            :title="line.text"
            @pointerdown="beginDrag($event, line, 'move')"
            @click="onBlockClick"
          >
            <span class="lyrics-timeline__label">{{ line.text || '—' }}</span>
            <button
              type="button"
              class="lyrics-timeline__handle lyrics-timeline__handle--start"
              role="slider"
              :aria-label="t('lyrics.waveform.lineStart', { id: line.id })"
              :aria-valuemin="0"
              :aria-valuemax="Math.max(0, line.end - MIN_LINE_MS)"
              :aria-valuenow="line.start"
              :aria-valuetext="formatMs(line.start)"
              @pointerdown.stop="beginDrag($event, line, 'start')"
              @click.stop
              @keydown="onHandleKeydown($event, line, 'start')"
            />
            <button
              type="button"
              class="lyrics-timeline__handle lyrics-timeline__handle--end"
              role="slider"
              :aria-label="t('lyrics.waveform.lineEnd', { id: line.id })"
              :aria-valuemin="Math.min(durationMs, line.start + MIN_LINE_MS)"
              :aria-valuemax="durationMs"
              :aria-valuenow="line.end"
              :aria-valuetext="formatMs(line.end)"
              @pointerdown.stop="beginDrag($event, line, 'end')"
              @click.stop
              @keydown="onHandleKeydown($event, line, 'end')"
            />
          </div>
        </div>

        <div
          class="lyrics-timeline__playhead"
          :style="{ left: `${playheadPx}px` }"
          aria-hidden="true"
        />
      </div>
    </div>

    <div v-if="loadingPeaks" class="lyrics-timeline__status">{{ t('lyrics.waveform.loading') }}</div>
  </div>
</template>

<style scoped>
.lyrics-timeline {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  min-width: 0;
}

.lyrics-timeline__toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.lyrics-timeline__caption {
  font-size: 11px;
  color: var(--on-surface-muted);
}

.lyrics-timeline__zoom {
  display: flex;
  align-items: center;
  gap: 4px;
}

.lyrics-timeline__button {
  min-width: 24px;
  height: 24px;
  padding: 0 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--outline);
  border-radius: 6px;
  background: var(--surface-2);
  color: var(--on-surface);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}

.lyrics-timeline__button:hover:not(:disabled) {
  border-color: var(--primary-border);
  color: var(--on-surface-heading);
}

.lyrics-timeline__button:disabled {
  opacity: 0.45;
  cursor: default;
}

.lyrics-timeline__button--fit {
  min-width: 0;
  padding: 0 10px;
}

.lyrics-timeline__scale {
  min-width: 56px;
  text-align: center;
  font-size: 11px;
  color: var(--on-surface-muted);
  font-variant-numeric: tabular-nums;
}

.lyrics-timeline__scroll {
  overflow-x: auto;
  overflow-y: hidden;
  border: 1px solid var(--outline);
  border-radius: 8px;
  background: var(--surface-2);
}

.lyrics-timeline__content {
  position: relative;
  height: 64px;
  background: var(--surface-1);
  cursor: crosshair;
  touch-action: pan-y;
}

.lyrics-timeline__blocks {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.lyrics-timeline__block {
  position: absolute;
  top: 3px;
  bottom: 3px;
  display: flex;
  align-items: flex-start;
  border: 1px solid var(--primary-border);
  border-radius: 5px;
  background: var(--primary-soft);
  pointer-events: auto;
  overflow: hidden;
  cursor: grab;
  user-select: none;
  touch-action: none;
}

.lyrics-timeline__block:active {
  cursor: grabbing;
}

.lyrics-timeline__block--active {
  border-color: var(--primary);
  background: var(--primary-border);
  box-shadow: inset 0 0 0 1px var(--primary);
}

.lyrics-timeline__label {
  flex: 1;
  min-width: 0;
  padding: 4px 10px 0;
  font-size: 11px;
  line-height: 1.3;
  color: var(--on-surface);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
}

.lyrics-timeline__block--active .lyrics-timeline__label {
  color: var(--on-surface-heading);
}

.lyrics-timeline__handle {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 8px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: col-resize;
}

.lyrics-timeline__handle:hover,
.lyrics-timeline__handle:focus-visible {
  background: var(--primary);
  outline: none;
}

.lyrics-timeline__handle--start {
  left: 0;
}

.lyrics-timeline__handle--end {
  right: 0;
}

.lyrics-timeline__playhead {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  background: var(--danger);
  pointer-events: none;
  z-index: 2;
}

.lyrics-timeline__playhead::before {
  content: '';
  position: absolute;
  top: 0;
  left: -3px;
  border-left: 4px solid transparent;
  border-right: 4px solid transparent;
  border-top: 6px solid var(--danger);
}

.lyrics-timeline__status {
  font-size: 11px;
  color: var(--on-surface-muted);
}
</style>
