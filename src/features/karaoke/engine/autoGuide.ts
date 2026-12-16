// 自动导唱候选扫描/预检/应用：按参考项目 timing/auto_guide.py + guide_timing.py 复刻。
// 纯数据层，不依赖 UI；所有函数返回新对象。
import type { KChar, KLine, KTrack } from './types.ts'
import { cloneTrack } from './timing.ts'

export interface GuideParams {
  symbol: string
  count: number
  durationMs: number
  minGapMs: number
  fillGap: boolean
  reverse: boolean
  newLine: boolean
  existingAction: 'replace' | 'append'
  bpm: number | null
}

export interface GuideCandidate {
  key: string
  lineIndex: number
  charIndex: number
  targetMs: number | null
  leftMs: number | null
  isFirst: boolean
  forcedByTodo: boolean
  existingCount: number
}

export interface GuidePreflight {
  executable: boolean
  reason: string | null
  durationMs: number
  timesMs: number[]
  endTs: number | null
  firstTimeMs: number
  overrunMs: number | null
  clampedCount: number
}

export const DEFAULT_GUIDE_PARAMS: GuideParams = {
  symbol: '●',
  count: 1,
  durationMs: 1000,
  minGapMs: 3000,
  fillGap: false,
  reverse: false,
  newLine: false,
  existingAction: 'replace',
  bpm: null,
}

function isGuide(char: KChar): boolean {
  return Boolean(char.guide)
}

function lastBoundary(char: KChar): number | null {
  if (isGuide(char)) return null
  const values = [char.start, char.end, ...(char.checkpoints || [])].filter(value => value > 0)
  return values.length ? Math.max(...values) : null
}

/** 扫描连续演唱入口 + needs_guide 强制候选。 */
export function scanGuideCandidates(track: KTrack, minGapMs: number): GuideCandidate[] {
  const candidates: GuideCandidate[] = []
  let continuous = false
  let firstNormalSeen = false
  let boundary: number | null = null

  track.lines.forEach((line, lineIndex) => {
    line.chars.forEach((char, charIndex) => {
      if (isGuide(char)) return
      const targetMs = char.start > 0 ? char.start : null
      const automaticTrigger = !continuous && targetMs !== null
      const isFirst = automaticTrigger && !firstNormalSeen
      const forcedByTodo = Boolean(char.needsGuide)
      if (automaticTrigger) {
        continuous = true
        firstNormalSeen = true
      }
      const leftMs = isFirst ? 0 : boundary
      const gapOk = automaticTrigger && (
        isFirst || (
          leftMs !== null && targetMs !== null && targetMs - leftMs > minGapMs
        )
      )
      let existingCount = 0
      for (let i = charIndex - 1; i >= 0 && isGuide(line.chars[i]); i -= 1) existingCount += 1
      if (forcedByTodo || gapOk) {
        candidates.push({
          key: `${lineIndex}:${charIndex}`,
          lineIndex,
          charIndex,
          targetMs,
          leftMs,
          isFirst,
          forcedByTodo,
          existingCount,
        })
      }
      const last = lastBoundary(char)
      if (last !== null) boundary = last
      if (char.sentenceEnd) continuous = false
    })
  })
  return candidates
}

function beatDurationMs(bpm: number): number {
  if (!Number.isFinite(bpm) || bpm < 10 || bpm > 600) return Number.NaN
  return 60000 / bpm
}

/** 每个时刻独立取整，避免累计误差（参考 guide_times）。 */
export function guideTimes(
  targetMs: number,
  count: number,
  durationMs: number,
  reverse: boolean,
  bpm: number | null,
): { timesMs: number[]; endTs: number | null } {
  const step = bpm === null ? durationMs : beatDurationMs(bpm)
  if (!Number.isFinite(step) || step <= 0) return { timesMs: [], endTs: null }
  const timesMs: number[] = []
  for (let i = 1; i <= count; i += 1) {
    const k = reverse ? i : count - i + 1
    timesMs.push(targetMs - Math.round(k * step))
  }
  const endTs = reverse ? targetMs - Math.round((count + 1) * step) : null
  return { timesMs, endTs }
}

export function preflightCandidate(candidate: GuideCandidate, params: GuideParams): GuidePreflight {
  const fail = (reason: string): GuidePreflight => ({
    executable: false,
    reason,
    durationMs: 0,
    timesMs: [],
    endTs: null,
    firstTimeMs: 0,
    overrunMs: null,
    clampedCount: 0,
  })
  if (!params.symbol) return fail('empty_symbol')
  if (params.count < 1) return fail('invalid_count')
  if (params.bpm !== null && !Number.isFinite(beatDurationMs(params.bpm))) return fail('invalid_bpm')
  if (params.bpm !== null && params.fillGap) return fail('conflicting_modes')
  if (candidate.targetMs === null) return fail('missing_target')
  if (params.fillGap && candidate.leftMs === null) return fail('missing_left')

  let durationMs = Math.max(100, params.durationMs)
  if (params.fillGap) {
    if (candidate.leftMs === null || candidate.leftMs >= candidate.targetMs) return fail('invalid_gap')
    durationMs = Math.floor((candidate.targetMs - candidate.leftMs) / params.count)
  }
  const { timesMs, endTs } = guideTimes(
    candidate.targetMs, params.count, durationMs, params.reverse, params.bpm,
  )
  if (!timesMs.length) return fail('invalid_duration')
  let firstTimeMs = Math.min(...timesMs)
  if (params.bpm !== null && endTs !== null) firstTimeMs = Math.min(firstTimeMs, endTs)
  if (firstTimeMs < 0 && params.bpm !== null) return fail('before_zero')
  return {
    executable: true,
    reason: null,
    durationMs,
    timesMs,
    endTs,
    firstTimeMs,
    overrunMs: candidate.leftMs === null ? null : Math.max(0, candidate.leftMs - firstTimeMs),
    clampedCount: timesMs.filter(time => time < 0).length,
  }
}

function makeGuideChars(candidate: GuideCandidate, params: GuideParams): KChar[] {
  const check = preflightCandidate(candidate, params)
  if (!check.executable) return []
  const units = Array.from(params.symbol)
  const chars: KChar[] = []
  for (let i = 0; i < params.count; i += 1) {
    units.forEach((char, j) => {
      const firstInSymbol = j === 0
      const last = i === params.count - 1 && j === units.length - 1
      const time = Math.max(0, check.timesMs[i])
      chars.push({
        char,
        start: time,
        end: time + 1,
        guide: firstInSymbol ? params.symbol : undefined,
        wordJoin: !last,
        pause: false,
        role: undefined,
      })
    })
  }
  if (params.reverse && chars.length && check.endTs !== null) {
    const last = chars[chars.length - 1]
    last.sentenceEnd = true
    last.end = Math.max(0, check.endTs)
  }
  return chars
}

export interface GuideApplyResult {
  track: KTrack
  inserted: number
  insertedChars: number
  replaced: number
  clearedTodos: number
  skipped: number
}

/** 倒序应用候选，避免前方插入影响尚未处理的位置。 */
export function applyGuideCandidates(
  track: KTrack,
  items: Array<{ candidate: GuideCandidate; params: GuideParams }>,
): GuideApplyResult {
  const next = cloneTrack(track)
  const result: GuideApplyResult = {
    track: next,
    inserted: 0,
    insertedChars: 0,
    replaced: 0,
    clearedTodos: 0,
    skipped: 0,
  }
  const ordered = [...items].sort((a, b) => {
    if (a.candidate.lineIndex !== b.candidate.lineIndex) return b.candidate.lineIndex - a.candidate.lineIndex
    return b.candidate.charIndex - a.candidate.charIndex
  })
  for (const { candidate, params } of ordered) {
    if (!preflightCandidate(candidate, params).executable) {
      result.skipped += 1
      continue
    }
    const line = next.lines[candidate.lineIndex]
    if (!line?.chars[candidate.charIndex]) {
      result.skipped += 1
      continue
    }
    let targetIndex = candidate.charIndex
    const targetChar = line.chars[targetIndex]
    if (params.existingAction === 'replace') {
      let start = targetIndex
      while (start > 0 && isGuide(line.chars[start - 1])) start -= 1
      if (start < targetIndex) {
        line.chars.splice(start, targetIndex - start)
        targetIndex = start
        result.replaced += 1
      }
    }
    const chars = makeGuideChars(candidate, params)
    if (!chars.length) {
      result.skipped += 1
      continue
    }
    if (params.newLine) {
      const guideLine: KLine = {
        id: `G${candidate.lineIndex}_${candidate.charIndex}`,
        chars,
        start: chars[0].start,
        end: chars[chars.length - 1].end,
        page: line.page,
        row: line.row,
        effect: 'guide',
      }
      if (targetIndex === 0) {
        next.lines.splice(candidate.lineIndex, 0, guideLine)
      } else {
        const right: KLine = {
          ...line,
          id: `${line.id}_R`,
          chars: line.chars.slice(targetIndex),
          start: line.chars[targetIndex].start,
          end: line.chars[line.chars.length - 1].end,
        }
        line.chars = line.chars.slice(0, targetIndex)
        line.end = line.chars[line.chars.length - 1]?.end ?? line.start
        next.lines.splice(candidate.lineIndex + 1, 0, guideLine, right)
      }
    } else {
      line.chars.splice(targetIndex, 0, ...chars)
    }
    if (targetChar.needsGuide) {
      delete targetChar.needsGuide
      result.clearedTodos += 1
    }
    result.inserted += 1
    result.insertedChars += chars.length
  }
  return result
}
