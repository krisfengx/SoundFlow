<script setup lang="ts">
// 波形工作区画布：左侧轨道标签列 + 顶部标尺 + 双轨波形。
// 交互与参考软件（Lin-K Lyrics alignment/waveform_view.py）一致：
// 标尺上按下/拖动 = 移动播放头；波形区按下拖动 = 移动目标轨道（或平移视图）；
// Shift + 拖动 = 移动播放头；滚轮 = 以播放头为锚点缩放。
// 平移模式与上游 waveform_view.py 的 drag_mode="pan" 对齐，Alt+V 切换。
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  ALIGN_LABEL_WIDTH,
  ALIGN_MAX_PPS,
  ALIGN_MIN_PPS,
  ALIGN_RIGHT_RESERVED,
  ALIGN_RULER_HEIGHT,
  audioShiftMs,
  clamp,
  clampViewStart,
  fitPixelsPerSecond,
  formatOffset,
  rulerLabel,
  rulerStepSeconds,
  rulerTicks,
  timeToX,
  videoShiftMs,
  visibleSeconds,
  xToTime,
  type AlignTarget,
} from '../engine/alignView'

const props = withDefaults(defineProps<{
  videoPeaks: number[]
  audioPeaks: number[]
  videoMs: number
  audioMs: number
  offsetMs: number
  target: AlignTarget
  playheadMs: number
  trimEndMs?: number | null
  /** 波形区拖动语义：offset = 移动目标轨道，pan = 平移可视窗口。 */
  dragMode?: 'offset' | 'pan'
}>(), {
  trimEndMs: null,
  dragMode: 'offset',
})

const emit = defineEmits<{
  (event: 'update:offsetMs', value: number): void
  (event: 'update:playheadMs', value: number): void
  (event: 'zoom', value: number): void
}>()

const canvasRef = ref<HTMLCanvasElement | null>(null)
const pps = ref(120)
const viewStart = ref(0)
const autoFit = ref(true)
const dragKind = ref<'' | 'offset' | 'pan' | 'playhead'>('')
let dragStartX = 0
let dragStartOffset = 0
let dragStartView = 0
let resizeObserver: ResizeObserver | null = null
let rafId = 0

function canvasSize(): { width: number; height: number } {
  const rect = canvasRef.value?.getBoundingClientRect()
  return { width: rect?.width ?? 0, height: rect?.height ?? 0 }
}

function labelWidth(width: number): number {
  return Math.min(ALIGN_LABEL_WIDTH, Math.max(90, width * 0.32))
}

function plotLeft(width: number): number {
  return labelWidth(width)
}

function totalSeconds(): number {
  const video = (props.videoMs + videoShiftMs(props.offsetMs, props.target)) / 1000
  const audio = (props.audioMs + audioShiftMs(props.offsetMs, props.target)) / 1000
  return Math.max(1, video, audio)
}

function themeColor(style: CSSStyleDeclaration, name: string, fallback: string): string {
  return style.getPropertyValue(name).trim() || fallback
}

function scheduleDraw() {
  if (rafId) return
  rafId = window.requestAnimationFrame(() => {
    rafId = 0
    draw()
  })
}

function draw() {
  const canvas = canvasRef.value
  if (!canvas) return
  const { width, height } = canvasSize()
  if (width < 2 || height < 2) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

  const style = getComputedStyle(canvas)
  const bg = themeColor(style, '--k-card-2', '#23272e')
  const cardBg = themeColor(style, '--k-card', '#1b1e24')
  const shadeBg = themeColor(style, '--k-bg', '#111317')
  const border = themeColor(style, '--k-border', '#313139')
  const muted = themeColor(style, '--k-muted', '#9b9ba5')
  const red = themeColor(style, '--k-red', '#f04452')
  const blue = themeColor(style, '--k-blue', '#2f6bff')
  const warn = themeColor(style, '--k-warning', '#eab308')

  ctx.fillStyle = bg
  ctx.fillRect(0, 0, width, height)

  // 还没生成波形时只铺底色，空状态提示由外层覆盖层负责（与参考软件一致）。
  if (!props.videoPeaks.length && !props.audioPeaks.length) return

  const left = plotLeft(width)
  const plotW = Math.max(1, width - left - ALIGN_RIGHT_RESERVED)
  const rulerH = ALIGN_RULER_HEIGHT
  const laneH = Math.max(40, (height - rulerH) / 2)

  // 左侧标签列
  ctx.fillStyle = cardBg
  ctx.fillRect(0, 0, left, height)
  ctx.strokeStyle = border
  ctx.beginPath()
  ctx.moveTo(left + 0.5, 0)
  ctx.lineTo(left + 0.5, height)
  ctx.stroke()

  const videoShift = videoShiftMs(props.offsetMs, props.target) / 1000
  const audioShift = audioShiftMs(props.offsetMs, props.target) / 1000
  const visible = visibleSeconds(plotW, pps.value)

  drawLabel(ctx, 0, rulerH, left, laneH, '字幕视频音轨', props.target === 'subtitle' ? formatOffset(props.offsetMs) : '', red, cardBg)
  drawLabel(ctx, 0, rulerH + laneH, left, laneH, '原唱音源', props.target === 'vocals' ? formatOffset(props.offsetMs) : '', blue, cardBg)

  // 顶部标尺（只在绘图区，带边框盒）
  ctx.fillStyle = bg
  ctx.fillRect(left, 0, plotW, rulerH)
  ctx.strokeStyle = border
  ctx.strokeRect(left + 0.5, 0.5, plotW - 1, rulerH - 1)
  const step = rulerStepSeconds(pps.value)
  ctx.strokeStyle = border
  ctx.fillStyle = muted
  ctx.font = '10px system-ui, sans-serif'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  for (const tick of rulerTicks(viewStart.value, visible, step)) {
    const x = timeToX(tick, left, viewStart.value, pps.value)
    if (x < left - 0.5 || x > left + plotW - 0.5) continue
    ctx.beginPath()
    ctx.moveTo(Math.round(x) + 0.5, rulerH - 6)
    ctx.lineTo(Math.round(x) + 0.5, rulerH - 1)
    ctx.stroke()
    ctx.fillText(rulerLabel(tick, step), Math.round(x) + 3, 14)
  }

  drawTrack(ctx, {
    left, width: plotW, top: rulerH, height: laneH,
    peaks: props.videoPeaks, durationMs: props.videoMs, shift: videoShift,
    color: red, laneBg: cardBg, border, muted, shade: shadeBg,
  })
  drawTrack(ctx, {
    left, width: plotW, top: rulerH + laneH, height: laneH,
    peaks: props.audioPeaks, durationMs: props.audioMs, shift: audioShift,
    color: blue, laneBg: cardBg, border, muted, shade: shadeBg,
  })

  // 尾裁点（黄色虚线，只画在视频轨上）
  if (typeof props.trimEndMs === 'number' && Number.isFinite(props.trimEndMs)) {
    const x = timeToX(props.trimEndMs / 1000, left, viewStart.value, pps.value)
    if (x >= left && x <= left + plotW) {
      ctx.save()
      ctx.strokeStyle = warn
      ctx.setLineDash([5, 4])
      ctx.beginPath()
      ctx.moveTo(Math.round(x) + 0.5, rulerH)
      ctx.lineTo(Math.round(x) + 0.5, rulerH + laneH)
      ctx.stroke()
      ctx.restore()
    }
  }

  // 播放头（红色实线，贯穿标尺与两条轨道）
  const playheadX = timeToX(props.playheadMs / 1000, left, viewStart.value, pps.value)
  if (playheadX >= left - 1 && playheadX <= left + plotW + 1) {
    ctx.strokeStyle = red
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(Math.round(playheadX) + 0.5, 0)
    ctx.lineTo(Math.round(playheadX) + 0.5, height)
    ctx.stroke()
    ctx.lineWidth = 1
  }
}

interface TrackPaint {
  left: number
  width: number
  top: number
  height: number
  peaks: number[]
  durationMs: number
  shift: number
  color: string
  laneBg: string
  border: string
  muted: string
  shade: string
}

function drawLabel(
  ctx: CanvasRenderingContext2D,
  x: number,
  top: number,
  width: number,
  height: number,
  title: string,
  offset: string,
  color: string,
  cardBg: string,
) {
  ctx.fillStyle = cardBg
  ctx.fillRect(x, top, width, height)
  const hasOffset = Boolean(offset)
  const titleH = 16
  const offsetH = 16
  const blockH = hasOffset ? titleH + offsetH + 2 : titleH
  const startY = top + Math.max(0, (height - blockH) / 2)
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = color
  ctx.font = '600 12px system-ui, "Microsoft YaHei", sans-serif'
  ctx.fillText(title, 12, startY + titleH / 2)
  if (hasOffset) {
    ctx.font = '12px ui-monospace, Consolas, monospace'
    ctx.fillText(offset, 12, startY + titleH + 2 + offsetH / 2)
  }
}

function drawTrack(ctx: CanvasRenderingContext2D, track: TrackPaint) {
  const { left, width, top, height, peaks, durationMs, shift } = track
  ctx.fillStyle = track.laneBg
  ctx.fillRect(left, top, width, height)
  ctx.strokeStyle = track.border
  ctx.strokeRect(left + 0.5, top + 0.5, width - 1, height - 1)

  const centerY = top + height / 2
  ctx.strokeStyle = track.border
  ctx.beginPath()
  ctx.moveTo(left + 1, Math.round(centerY) + 0.5)
  ctx.lineTo(left + width - 1, Math.round(centerY) + 0.5)
  ctx.stroke()

  if (!peaks.length || durationMs <= 0) return

  // 与参考软件 waveform_view.py::_draw_track 一致的画法：
  // 振幅占轨道高 35%，每隔 2px 取「一个」峰值画 1px 竖线（列间留 1px 空隙）。
  // 参考项目每秒 80 个峰值，放大后仍是细密竖线；旧版 4000 点摊到整首歌只有
  // 16.8 点/秒，再按像素列取包络，放大后就成了宽达 7~8px 的色块。
  const usableHeight = Math.max(12, height * 0.35)
  const durationSeconds = durationMs / 1000
  const peaksPerSecond = peaks.length / Math.max(0.001, durationSeconds)
  ctx.fillStyle = track.color
  for (let x = left + 1; x < left + width - 1; x += 2) {
    const sourceSeconds = xToTime(x, left, viewStart.value, pps.value) - shift
    if (sourceSeconds <= 0 || sourceSeconds >= durationSeconds) continue
    const index = Math.min(
      peaks.length - 1,
      Math.max(0, Math.floor(sourceSeconds * peaksPerSecond)),
    )
    const amplitude = peaks[index]
    if (!(amplitude > 0)) continue
    const half = amplitude * usableHeight
    ctx.fillRect(x, centerY - half, 1, half * 2)
  }

  // 轨道结束位置：后面留白 + 「结束」虚线
  const endX = timeToX(durationSeconds + shift, left, viewStart.value, pps.value)
  if (endX > left && endX < left + width) {
    ctx.fillStyle = track.shade
    ctx.fillRect(endX + 1, top + 1, left + width - endX - 1, height - 2)
    ctx.save()
    ctx.strokeStyle = track.muted
    ctx.setLineDash([4, 4])
    ctx.beginPath()
    ctx.moveTo(Math.round(endX) + 0.5, top + 1)
    ctx.lineTo(Math.round(endX) + 0.5, top + height - 1)
    ctx.stroke()
    ctx.restore()
    ctx.fillStyle = track.muted
    ctx.font = '10px system-ui, sans-serif'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText('结束', endX + 4, top + 12)
  }
}

function fit() {
  const { width } = canvasSize()
  pps.value = fitPixelsPerSecond(width)
  viewStart.value = 0
  autoFit.value = true
  emit('zoom', pps.value)
  scheduleDraw()
}

function zoomTo(nextPps: number, anchorX?: number) {
  const { width } = canvasSize()
  const left = plotLeft(width)
  const plotW = Math.max(1, width - left - ALIGN_RIGHT_RESERVED)
  const anchor = clamp(anchorX ?? left + plotW / 2, left, left + plotW)
  const anchorSeconds = xToTime(anchor, left, viewStart.value, pps.value)
  const clamped = clamp(nextPps, ALIGN_MIN_PPS, ALIGN_MAX_PPS)
  pps.value = clamped
  autoFit.value = false
  const visible = visibleSeconds(plotW, clamped)
  viewStart.value = clamp(anchorSeconds - (anchor - left) / clamped, 0, Math.max(0, totalSeconds() - visible))
  emit('zoom', clamped)
  scheduleDraw()
}

function zoomIn() { zoomTo(pps.value * 1.4) }
function zoomOut() { zoomTo(pps.value / 1.4) }

/** 工具栏缩放滑杆直接给目标像素/秒；以可视区中心为锚点，避免视图跳走。 */
function setZoom(nextPps: number) {
  if (!Number.isFinite(nextPps)) return
  if (Math.abs(nextPps - pps.value) < 0.5) return
  zoomTo(nextPps)
}

function resetView() {
  fit()
  emit('update:playheadMs', 0)
}

function jumpToEnd() {
  const { width } = canvasSize()
  const left = plotLeft(width)
  const plotW = Math.max(1, width - left - ALIGN_RIGHT_RESERVED)
  const visible = visibleSeconds(plotW, pps.value)
  autoFit.value = false
  viewStart.value = Math.max(0, totalSeconds() - visible * (2 / 3))
  scheduleDraw()
}

function playheadFromX(clientX: number) {
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const left = plotLeft(rect.width)
  const plotW = Math.max(1, rect.width - left - ALIGN_RIGHT_RESERVED)
  const x = clamp(clientX - rect.left, left, left + plotW)
  const seconds = Math.max(0, xToTime(x, left, viewStart.value, pps.value))
  emit('update:playheadMs', Math.round(seconds * 1000))
}

function onPointerDown(event: PointerEvent) {
  const canvas = canvasRef.value
  if (!canvas) return
  if (!props.videoPeaks.length && !props.audioPeaks.length) return
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  dragStartX = x
  dragStartOffset = props.offsetMs
  dragStartView = viewStart.value
  if (y <= ALIGN_RULER_HEIGHT || event.shiftKey) {
    dragKind.value = 'playhead'
    playheadFromX(event.clientX)
  } else if (x >= plotLeft(rect.width)) {
    dragKind.value = props.dragMode === 'pan' ? 'pan' : 'offset'
  } else {
    return
  }
  canvas.setPointerCapture?.(event.pointerId)
  event.preventDefault()
}

function onPointerMove(event: PointerEvent) {
  if (!dragKind.value) return
  if (dragKind.value === 'playhead') {
    playheadFromX(event.clientX)
    return
  }
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const deltaSeconds = (event.clientX - rect.left - dragStartX) / Math.max(ALIGN_MIN_PPS, pps.value)
  if (dragKind.value === 'pan') {
    const plotW = Math.max(1, rect.width - plotLeft(rect.width) - ALIGN_RIGHT_RESERVED)
    autoFit.value = false
    viewStart.value = clampViewStart(
      dragStartView - deltaSeconds,
      totalSeconds(),
      visibleSeconds(plotW, pps.value),
    )
    scheduleDraw()
    return
  }
  emit('update:offsetMs', Math.round(dragStartOffset + deltaSeconds * 1000))
}

function onPointerUp(event: PointerEvent) {
  if (!dragKind.value) return
  dragKind.value = ''
  canvasRef.value?.releasePointerCapture?.(event.pointerId)
}

function onWheel(event: WheelEvent) {
  if (!event.deltaY) return
  event.preventDefault()
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const anchorX = event.clientX - rect.left
  zoomTo(pps.value * (event.deltaY < 0 ? 1.15 : 1 / 1.15), anchorX)
}

watch(
  () => [props.videoPeaks, props.audioPeaks, props.videoMs, props.audioMs, props.offsetMs, props.playheadMs, props.trimEndMs, props.target],
  () => scheduleDraw(),
)

// 播放头跑出可视区就滚动视图（参考软件的 set_playhead(keep_visible=True)）：
// 否则播到 15 秒以后红线就消失在右边界，看着像「没在动」。
watch(() => props.playheadMs, (ms) => {
  const { width } = canvasSize()
  if (!width) return
  const left = plotLeft(width)
  const plotW = Math.max(1, width - left - ALIGN_RIGHT_RESERVED)
  const visible = visibleSeconds(plotW, pps.value)
  const seconds = Math.max(0, ms / 1000)
  const atRightEdge = seconds > viewStart.value + visible * 0.98
  const atLeftEdge = seconds < viewStart.value
  if (!atRightEdge && !atLeftEdge) return
  autoFit.value = false
  viewStart.value = clampViewStart(
    Math.max(0, seconds - visible * 0.2),
    totalSeconds(),
    visible,
  )
})
watch(() => [props.videoPeaks.length, props.audioPeaks.length], () => {
  if (props.videoPeaks.length || props.audioPeaks.length) fit()
})

onMounted(() => {
  fit()
  if (canvasRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (autoFit.value) fit()
      else scheduleDraw()
    })
    resizeObserver.observe(canvasRef.value)
  }
  canvasRef.value?.addEventListener('wheel', onWheel, { passive: false })
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  canvasRef.value?.removeEventListener('wheel', onWheel)
  if (rafId) window.cancelAnimationFrame(rafId)
  rafId = 0
})

/** 当前视图左边界（毫秒）：自动对齐从此处切片后再搜索，与上游 video_start/audio_start 一致。 */
function viewStartMs(): number {
  return Math.max(0, Math.round(viewStart.value * 1000))
}

defineExpose({ fit, zoomIn, zoomOut, setZoom, resetView, jumpToEnd, viewStartMs })
</script>

<template>
  <canvas
    ref="canvasRef"
    class="k-align-canvas"
    :class="{
      'k-align-canvas--dragging': dragKind === 'offset',
      'k-align-canvas--panning': dragKind === 'pan',
      'k-align-canvas--pan-mode': dragMode === 'pan',
      'k-align-canvas--scrub': dragKind === 'playhead',
    }"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
  />
</template>

<style scoped>
.k-align-canvas {
  display: block;
  width: 100%;
  height: 100%;
  min-height: 260px;
  cursor: ew-resize;
  touch-action: none;
  user-select: none;
}
.k-align-canvas--dragging { cursor: grabbing; }
.k-align-canvas--pan-mode { cursor: grab; }
.k-align-canvas--panning { cursor: grabbing; }
.k-align-canvas--scrub { cursor: col-resize; }
</style>
