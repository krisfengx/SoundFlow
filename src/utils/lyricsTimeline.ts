// Pure helpers for the lyrics timeline workbench. Times are integer milliseconds, the same unit
// `editRows` uses in LyricsView.vue, so the wave timeline and the table always agree.

/** A line may never be shorter than this, otherwise it can not be grabbed or played. */
export const MIN_LINE_MS = 100

/** Zoom limits of the timeline, in CSS pixels per second of audio. */
export const MIN_PX_PER_SEC = 6
export const MAX_PX_PER_SEC = 400

/** A span of one lyric line in milliseconds. */
export interface LineSpan {
  start: number
  end: number
}

/** The subset of a lyric line the timeline needs. */
export interface TimelineLine extends LineSpan {
  id: string
  text: string
}

/** Snap to a millisecond grid (10 ms by default). `-0` is normalised so callers can compare. */
export function snapMs(value: number, step = 10): number {
  if (!Number.isFinite(value)) return 0
  if (!Number.isFinite(step) || step <= 0) return value
  const snapped = Math.round(value / step) * step
  return Object.is(snapped, -0) ? 0 : snapped
}

/**
 * Normalises a span into `[0, durationMs]`, keeping at least `MIN_LINE_MS`. A span that would end
 * past the audio is pushed back instead of clipped, and one that starts past the audio is pulled
 * back to the last valid second.
 */
export function clampLine(line: LineSpan, { durationMs }: { durationMs: number }): LineSpan {
  const total = Math.max(0, Math.round(durationMs))
  let start = Math.max(0, line.start)
  let end = Math.min(total, line.end)

  if (end - start < MIN_LINE_MS) {
    end = start + MIN_LINE_MS
    if (end > total) {
      end = total
      start = Math.max(0, end - MIN_LINE_MS)
    }
  }
  return { start, end }
}

/**
 * Slides a span by `deltaMs`, keeping its duration and clamping it inside the audio. The delta is
 * snapped to 10 ms so repeated pointer moves land on the same grid as the table's ±10 buttons.
 */
export function moveLine(line: LineSpan, deltaMs: number, durationMs: number): LineSpan {
  const total = Math.max(0, Math.round(durationMs))
  const span = Math.max(MIN_LINE_MS, Math.min(line.end - line.start, Math.max(MIN_LINE_MS, total)))
  const delta = snapMs(deltaMs)
  const maxStart = Math.max(0, total - span)
  const start = Math.max(0, Math.min(line.start + delta, maxStart))
  return { start, end: start + span }
}

/**
 * Moves one edge of a span to `nextMs`. The opposite edge wins when the two would cross, so a
 * line can never collapse shorter than `MIN_LINE_MS`, and neither edge leaves the audio.
 */
export function resizeLine(
  line: LineSpan,
  edge: 'start' | 'end',
  nextMs: number,
  durationMs: number,
): LineSpan {
  const next = snapMs(nextMs)
  const total = Math.max(0, Math.round(durationMs))
  if (edge === 'start') {
    const start = Math.max(0, Math.min(next, line.end - MIN_LINE_MS))
    return { start, end: line.end }
  }
  const end = Math.max(line.start + MIN_LINE_MS, Math.min(next, total))
  return { start: line.start, end }
}

/** Total width of a timeline, in CSS pixels. */
export function timelineWidthSeconds(durationSec: number, pxPerSec: number): number {
  if (!Number.isFinite(durationSec) || !Number.isFinite(pxPerSec)) return 0
  return Math.max(0, durationSec) * Math.max(0, pxPerSec)
}

/** Seconds to CSS pixels at the current zoom. */
export function secondsToPx(seconds: number, pxPerSec: number): number {
  if (!Number.isFinite(seconds) || !Number.isFinite(pxPerSec) || pxPerSec <= 0) return 0
  return seconds * pxPerSec
}

/** CSS pixels back to seconds at the current zoom. */
export function pxToSeconds(px: number, pxPerSec: number): number {
  if (!Number.isFinite(px) || !Number.isFinite(pxPerSec) || pxPerSec <= 0) return 0
  return px / pxPerSec
}

/**
 * Zooms around a fixed viewport anchor. `anchorPx` is the pointer's x offset inside the scroll
 * container; the time under it stays under it after the zoom. `scrollLeft` is clamped at 0, which
 * is the only case where the anchor can drift.
 */
export function zoomAround(
  pxPerSec: number,
  next: number,
  anchorPx: number,
  scrollLeft: number,
): { pxPerSec: number; scrollLeft: number } {
  const clampedNext = Math.max(MIN_PX_PER_SEC, Math.min(MAX_PX_PER_SEC, next))
  const from = pxPerSec > 0 ? pxPerSec : MIN_PX_PER_SEC
  const anchorTime = (Math.max(0, scrollLeft) + Math.max(0, anchorPx)) / from
  return {
    pxPerSec: clampedNext,
    scrollLeft: Math.max(0, anchorTime * clampedNext - Math.max(0, anchorPx)),
  }
}

/** Id of the line covering `nowMs`, using the same `start <= t < end` rule as the table. */
export function activeLineId(lines: readonly { id: string; start: number; end: number }[], nowMs: number): string {
  const line = lines.find((item) => nowMs >= item.start && nowMs < item.end)
  return line ? line.id : ''
}
