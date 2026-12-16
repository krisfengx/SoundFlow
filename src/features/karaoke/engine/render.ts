// Canvas 2D 逐字卡拉OK渲染引擎：布局为纯函数，绘制层只依赖 CanvasRenderingContext2D。
// 不引入 PyQt / Skia / C++，可直接用于实时预览和逐帧导出。

import { gradientStops, hexToRgba, mixColor, roleColors } from './palette.ts'
import type { KChar, KFrame, KLine, KRole, KStyle, KTrack } from './types.ts'

export interface LaidOutChar {
  char: string
  x: number
  y: number
  width: number
  height: number
  progress: number
  role: KRole | undefined
  roleId?: string
  ruby?: string
  isPreview: boolean
  lineId: string
  lineIndex: number
  page: number
  row: number
  charIndex: number
  fontSize: number
  rubyFontSize: number
  rubyX: number
  rubyY: number
  guide?: string
  pause: boolean
  advance: number
  vertical: boolean
  rtl: boolean
}

type AnyCtx = CanvasRenderingContext2D & Record<string, any>

function num(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function invoke(ctx: AnyCtx, name: string, ...args: unknown[]): any {
  const fn = (ctx as any)?.[name]
  if (typeof fn === 'function') return fn.apply(ctx, args)
  return undefined
}

/**
 * 0=未唱，1=已唱。
 * sweep 按字的时间区间线性推进；instant 在起点立刻变亮；none 在终点整体变亮。
 */
export function computeCharProgress(char: KChar, timeMs: number, wipe: KStyle['wipe']): number {
  const start = num(char?.start, NaN)
  const end = num(char?.end, NaN)
  const time = num(timeMs, NaN)
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(time)) return 0

  if (wipe === 'instant') return time >= start ? 1 : 0
  if (wipe === 'none') return time >= end ? 1 : 0
  if (end <= start) return time >= start ? 1 : 0
  return clamp01((time - start) / (end - start))
}

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0x1f300 && code <= 0x1faff)
  )
}

function charAdvance(char: string, fontSize: number): number {
  const text = String(char ?? '')
  if (!text) return fontSize * 0.35
  if (/^\s$/u.test(text)) return fontSize * 0.32
  const code = text.codePointAt(0) ?? 0
  if (/^[、。，．！？：；,.!?:;'"·・]$/u.test(text)) return fontSize * 0.52
  return fontSize * (isWideCodePoint(code) ? 1 : 0.58)
}

function rubyWidth(ruby: string | undefined, fontSize: number): number {
  if (!ruby) return 0
  return Math.max(fontSize * 0.6, Array.from(ruby).length * fontSize * 0.58)
}

function lineAdvance(line: KLine, fontSize: number, rubyFontSize: number): number {
  let total = 0
  for (const char of line.chars ?? []) {
    const advance = char.pause ? 0 : charAdvance(char.char, fontSize)
    total += Math.max(advance, rubyWidth(char.ruby, rubyFontSize))
  }
  return total
}

function findActiveLineIndex(lines: KLine[], timeMs: number): number {
  if (!lines.length) return -1
  let active = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (num(lines[i].start, Infinity) <= timeMs) active = i
    else break
  }
  return active >= 0 ? active : 0
}

/** 纯布局：按当前页、行位、竖排/RTL 计算每个字的盒子与演唱进度。 */
export function layoutFrame(frame: KFrame): LaidOutChar[] {
  if (!frame) return []
  const width = Math.max(1, num(frame.width, 1280))
  const height = Math.max(1, num(frame.height, 720))
  const track = frame.track
  const style = frame.style
  const rawLines = Array.isArray(track?.lines) ? track.lines : []
  if (!rawLines.length || !style) return []

  const lines = [...rawLines].sort((a, b) =>
    num(a.start, 0) - num(b.start, 0) || num(a.page, 0) - num(b.page, 0) || num(a.row, 0) - num(b.row, 0),
  )
  const activeIndex = findActiveLineIndex(lines, num(frame.timeMs, 0))
  const activeLine = lines[activeIndex]
  if (!activeLine) return []
  const paginate = style.pagination !== false
  const activePage = paginate ? num(activeLine.page, 1) : 1
  const pageEntries = lines
    .map((line, index) => ({ line, index }))
    .filter(entry => !paginate || num(entry.line.page, 1) === activePage)
  if (!pageEntries.length) return []

  const fontSize = Math.max(1, num(style.fontSize, 72))
  const rubyFontSize = Math.max(1, Math.min(fontSize, num(style.rubyFontSize, 24)))
  const paddingX = Math.max(12, width * 0.06)
  const roleMap = new Map<string, KRole>()
  for (const role of track.roles ?? []) roleMap.set(role.id, role)

  const rows = [...new Set(pageEntries.map(entry => num(entry.line.row, 0)))].sort((a, b) => a - b)
  const horizontalRowHeight = fontSize * 1.2
  const horizontalRowGap = fontSize * 0.55 + rubyFontSize
  const horizontalTotal = rows.length * horizontalRowHeight + Math.max(0, rows.length - 1) * horizontalRowGap
  const horizontalTop = Math.max(rubyFontSize, (height - horizontalTotal) / 2 + rubyFontSize * 0.8)
  const rowTop = new Map<number, number>()
  rows.forEach((row, index) => {
    rowTop.set(row, horizontalTop + index * (horizontalRowHeight + horizontalRowGap))
  })

  const maxChars = Math.max(1, ...pageEntries.map(entry => entry.line.chars?.length ?? 0))
  const verticalBlockHeight = maxChars * fontSize * 1.04
  const verticalTop = Math.max(rubyFontSize, (height - verticalBlockHeight) / 2)
  const verticalColWidth = fontSize * 1.15 + rubyFontSize * 0.8
  const verticalColGap = fontSize * 0.35
  const verticalBase = style.rtl
    ? paddingX
    : width - paddingX - verticalColWidth
  const columnX = new Map<number, number>()
  rows.forEach((row, index) => {
    columnX.set(row, verticalBase + (style.rtl ? 1 : -1) * index * (verticalColWidth + verticalColGap))
  })

  const result: LaidOutChar[] = []
  const vertical = Boolean(style.vertical)
  const rtl = Boolean(style.rtl)

  for (const { line, index: lineIndex } of pageEntries) {
    const isActive = line === activeLine
    const isPreview = !isActive && Boolean(style.nextPreview) && lineIndex === activeIndex + 1
    if (!isActive && !isPreview && lineIndex < activeIndex) {
      // 已翻页之前的历史行仍保留为唱完状态。
    } else if (!isActive && !isPreview) {
      continue
    }

    const lineWidth = lineAdvance(line, fontSize, rubyFontSize)
    const usable = Math.max(1, width - paddingX * 2)
    const blockLeft = paddingX + Math.max(0, (usable - lineWidth) / 2)
    const blockRight = blockLeft + lineWidth
    const row = num(line.row, 0)
    const yTop = rowTop.get(row) ?? horizontalTop
    const xCol = columnX.get(row) ?? verticalBase
    const lineHasRuby = (line.chars ?? []).some(char => Boolean(char.ruby))
    const colWidth = fontSize + (lineHasRuby ? rubyFontSize * 0.8 : 0)
    const charYTop = vertical ? verticalTop : yTop

    let offset = 0
    for (let charIndex = 0; charIndex < (line.chars ?? []).length; charIndex += 1) {
      const char = line.chars[charIndex]
      const rawAdvance = char.pause ? 0 : charAdvance(char.char, fontSize)
      const cell = Math.max(rawAdvance, rubyWidth(char.ruby, rubyFontSize))
      const progress = isPreview ? 0 : lineIndex < activeIndex ? 1 : computeCharProgress(char, frame.timeMs, style.wipe)
      const roleId = char.role
      const role = roleId ? roleMap.get(roleId) : undefined
      const rWidth = rubyWidth(char.ruby, rubyFontSize)

      let x: number
      let y: number
      let boxWidth: number
      let boxHeight: number
      let rubyX: number
      let rubyY: number

      if (vertical) {
        x = xCol
        y = charYTop + offset
        boxWidth = colWidth
        boxHeight = rawAdvance > 0 ? rawAdvance : fontSize * 0.2
        rubyX = x + fontSize * 0.86
        rubyY = y + Math.max(0, (fontSize - rubyFontSize) / 2)
      } else {
        x = rtl ? blockRight - offset - cell : blockLeft + offset
        y = charYTop
        boxWidth = rawAdvance > 0 ? rawAdvance : fontSize * 0.2
        boxHeight = fontSize
        rubyX = x + Math.max(0, (cell - rWidth) / 2)
        rubyY = y - rubyFontSize * 0.9
      }

      result.push({
        char: char.char,
        x,
        y,
        width: boxWidth,
        height: boxHeight,
        progress,
        role,
        roleId,
        ruby: char.ruby,
        isPreview,
        lineId: line.id,
        lineIndex,
        page: activePage,
        row,
        charIndex,
        fontSize,
        rubyFontSize,
        rubyX,
        rubyY,
        guide: char.guide,
        pause: Boolean(char.pause),
        advance: cell,
        vertical,
        rtl,
      })
      offset += cell
    }
  }

  return result
}

const GUIDE_GLYPHS: Record<string, string> = {
  note: '♪',
  rise: '↗',
  fall: '↘',
  breath: '○',
  pause: '‖',
}

function guideGlyph(guide: string): string {
  return GUIDE_GLYPHS[guide] ?? (guide.trim().slice(0, 1) || '♪')
}

function setFont(ctx: AnyCtx, weight: number, size: number, family: string): void {
  const w = Math.max(1, Math.round(num(weight, 400)))
  ctx.font = `${w} ${Math.max(1, size).toFixed(2)}px ${family || 'sans-serif'}`
}

const imageCache = new Map<string, HTMLImageElement>()

function loadImage(src: string): HTMLImageElement | null {
  if (!src || typeof Image === 'undefined' || typeof document === 'undefined') return null
  try {
    let image = imageCache.get(src)
    if (!image) {
      image = new Image()
      image.crossOrigin = 'anonymous'
      image.src = src
      imageCache.set(src, image)
    }
    return image.complete && image.naturalWidth > 0 ? image : null
  } catch {
    return null
  }
}

function resolveFill(ctx: AnyCtx, style: KStyle, item: LaidOutChar, sung: string): string | CanvasGradient {
  if (style.fillImage) {
    const image = loadImage(style.fillImage)
    if (image) {
      const pattern = invoke(ctx, 'createPattern', image, 'repeat')
      if (pattern) return pattern
    }
  }
  const stops = gradientStops(style)
  if (stops) {
    const gradient = item.vertical
      ? invoke(ctx, 'createLinearGradient', item.x, item.y, item.x, item.y + Math.max(1, item.height))
      : invoke(ctx, 'createLinearGradient', item.x, item.y, item.x + Math.max(1, item.width), item.y)
    if (gradient && typeof gradient.addColorStop === 'function') {
      gradient.addColorStop(0, stops[0])
      gradient.addColorStop(1, stops[1])
      return gradient
    }
    return stops[0]
  }
  return sung
}

function drawChar(ctx: AnyCtx, item: LaidOutChar, style: KStyle): void {
  const colors = roleColors(item.role, style)
  const baseAlpha = Number.isFinite(ctx.globalAlpha) ? Number(ctx.globalAlpha) : 1
  invoke(ctx, 'save')
  ctx.globalAlpha = baseAlpha * (item.isPreview ? 0.42 : 1)
  setFont(ctx, style.fontWeight, item.fontSize, style.fontFamily)
  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'
  ctx.lineJoin = 'round'
  ctx.miterLimit = 2

  // 二重描边：外圈粗描边 + 内圈细描边，保证亮字在复杂背景上仍可读。
  ctx.strokeStyle = colors.outline
  ctx.lineWidth = Math.max(0, num(style.outlineWidth, 0)) * 2
  invoke(ctx, 'strokeText', item.char, item.x, item.y)
  if (style.doubleOutline !== false) {
    ctx.lineWidth = Math.max(1, num(style.outlineWidth, 1))
    ctx.strokeStyle = style.outlineInner || mixColor(colors.outline, colors.sung, 0.18)
    invoke(ctx, 'strokeText', item.char, item.x, item.y)
  }

  const glowLayers = Math.min(3, Math.max(0, Math.floor(num(style.glow, 0))))
  for (let layer = 0; layer < glowLayers; layer += 1) {
    invoke(ctx, 'save')
    ctx.shadowColor = colors.sung
    ctx.shadowBlur = 6 + layer * 10
    ctx.fillStyle = colors.sung
    invoke(ctx, 'fillText', item.char, item.x, item.y)
    invoke(ctx, 'restore')
  }

  ctx.shadowBlur = 0
  ctx.fillStyle = colors.unsung
  invoke(ctx, 'fillText', item.char, item.x, item.y)

  const progress = clamp01(item.progress)
  if (progress > 0) {
    invoke(ctx, 'save')
    if (style.wipe === 'sweep') {
      invoke(ctx, 'beginPath')
      if (item.vertical) {
        invoke(ctx, 'rect', item.x - 1, item.y, item.width + 2, Math.max(1, item.height * progress))
      } else {
        invoke(ctx, 'rect', item.x - 1, item.y - 1, Math.max(1, item.width * progress) + 2, item.height + 2)
      }
      invoke(ctx, 'clip')
    }
    ctx.fillStyle = resolveFill(ctx, style, item, colors.sung)
    invoke(ctx, 'fillText', item.char, item.x, item.y)
    invoke(ctx, 'restore')
  }

  if (item.ruby) {
    setFont(ctx, style.fontWeight, item.rubyFontSize, style.fontFamily)
    ctx.lineWidth = 1
    ctx.strokeStyle = colors.outline
    ctx.fillStyle = colors.ruby
    invoke(ctx, 'strokeText', item.ruby, item.rubyX, item.rubyY)
    invoke(ctx, 'fillText', item.ruby, item.rubyX, item.rubyY)
  }

  if (item.guide) {
    const guideX = item.x + item.width * (item.vertical ? 0.55 : 0.7)
    const guideY = item.y + item.height * 0.66
    const guideImage = style.guideSvg ? loadImage(style.guideSvg) : null
    if (guideImage) {
      const size = Math.max(12, item.fontSize * 0.38)
      invoke(ctx, 'drawImage', guideImage, guideX, guideY - size, size, size)
    } else {
      setFont(ctx, 500, Math.max(10, item.fontSize * 0.32), style.fontFamily)
      ctx.fillStyle = colors.sung
      invoke(ctx, 'fillText', guideGlyph(item.guide), guideX, guideY)
    }
  }

  invoke(ctx, 'restore')
}

function drawPageBackground(ctx: AnyCtx, items: LaidOutChar[], style: KStyle): void {
  if (!style.background) return
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const item of items) {
    minX = Math.min(minX, item.x, item.rubyX)
    minY = Math.min(minY, item.y, item.rubyY)
    maxX = Math.max(maxX, item.x + item.width, item.rubyX + item.width)
    maxY = Math.max(maxY, item.y + item.height, item.rubyY + item.rubyFontSize)
  }
  if (!Number.isFinite(minX)) return
  const pad = Math.max(6, (items[0]?.fontSize ?? 48) * 0.35)
  const x = minX - pad
  const y = minY - pad * 0.5
  const w = maxX - minX + pad * 2
  const h = maxY - minY + pad
  invoke(ctx, 'save')
  ctx.fillStyle = String(style.background).startsWith('#')
    ? hexToRgba(style.background, 0.24)
    : String(style.background)
  invoke(ctx, 'beginPath')
  if (typeof ctx.roundRect === 'function') invoke(ctx, 'roundRect', x, y, w, h, Math.min(18, pad))
  else invoke(ctx, 'rect', x, y, w, h)
  invoke(ctx, 'fill')
  invoke(ctx, 'restore')
}

/** 以帧时间为种子的确定性伪随机（xorshift32），同帧结果可复现且不使用 Math.random。 */
function seededRandom(seed: number): () => number {
  let state = (Math.floor(num(seed, 0)) >>> 0) || 0x9e3779b9
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 0x100000000
  }
}

function isTitleLine(line: KLine | undefined): boolean {
  if (!line) return false
  return String(line.effect ?? '').toLowerCase() === 'title' || num(line.row, 0) === -1
}

function titleEnvelope(line: KLine, timeMs: number, effect: NonNullable<KStyle['titleEffect']>): { alpha: number; rise: number } {
  const elapsed = Math.max(0, num(timeMs, 0) - num(line.start, 0))
  const progress = clamp01(elapsed / 420)
  if (effect === 'fade') return { alpha: 0.15 + 0.85 * progress, rise: 0 }
  if (effect === 'rise') return { alpha: 1, rise: (1 - progress) * 36 }
  return { alpha: 1, rise: 0 }
}

function paintSpark(ctx: AnyCtx, x: number, y: number, radius: number, color: string, alpha: number): void {
  ctx.fillStyle = hexToRgba(color, alpha)
  invoke(ctx, 'beginPath')
  if (typeof ctx.arc === 'function') {
    invoke(ctx, 'arc', x, y, radius, 0, Math.PI * 2)
    invoke(ctx, 'fill')
  } else {
    invoke(ctx, 'rect', x, y, radius * 2, radius * 2)
    invoke(ctx, 'fill')
  }
}

function drawSparkles(ctx: AnyCtx, frame: KFrame, item: LaidOutChar): void {
  const seed = (Math.floor(num(frame.timeMs, 0)) ^ Math.imul(item.lineIndex + 1, 0x9e3779b9) ^ Math.imul(item.charIndex + 1, 0x85ebca6b)) >>> 0
  const rand = seededRandom(seed)
  const color = frame.style?.primary || '#ffffff'
  for (let i = 0; i < 3; i += 1) {
    const radius = Math.max(1, item.fontSize * (0.012 + rand() * 0.018))
    const x = item.x + (rand() - 0.5) * Math.max(1, item.width)
    const y = item.y + (rand() - 0.5) * Math.max(1, item.height)
    paintSpark(ctx, x, y, radius, color, 0.75)
  }
}

function drawParticles(ctx: AnyCtx, frame: KFrame, items: LaidOutChar[]): void {
  if (frame.style?.particles !== true || !items.length) return
  const width = Math.max(1, num(frame.width, 1280))
  const height = Math.max(1, num(frame.height, 720))
  const rand = seededRandom((Math.floor(num(frame.timeMs, 0)) ^ 0x5bf03635) >>> 0)
  const fontSize = items[0]?.fontSize ?? 48
  const color = frame.style?.primary || '#ffffff'
  invoke(ctx, 'save')
  for (let i = 0; i < 12; i += 1) {
    const x = rand() * width
    const drift = (rand() * 0.6 + 0.2) * fontSize
    const y = (rand() * height + drift) % height
    const radius = Math.max(1, fontSize * (0.02 + rand() * 0.025))
    paintSpark(ctx, x, y, radius, color, 0.55)
  }
  invoke(ctx, 'restore')
}

/** 使用 layoutFrame 的结果绘制一帧。空轨道、越界时间均安全返回。 */
export function drawFrame(ctx: CanvasRenderingContext2D, frame: KFrame): void {
  if (!ctx || !frame) return
  const items = layoutFrame(frame)
  if (!items.length) return
  const anyCtx = ctx as AnyCtx
  const lineMap = new Map<string, KLine>()
  for (const line of frame.track?.lines ?? []) lineMap.set(line.id, line)
  const titleEffect = frame.style?.titleEffect ?? 'none'
  invoke(anyCtx, 'save')
  try {
    drawPageBackground(anyCtx, items, frame.style)
    for (const item of items) {
      const line = lineMap.get(item.lineId)
      if (titleEffect === 'none' || !isTitleLine(line) || !line) {
        drawChar(anyCtx, item, frame.style)
        continue
      }
      const envelope = titleEnvelope(line, frame.timeMs, titleEffect)
      const shifted = envelope.rise
        ? { ...item, y: item.y + envelope.rise, rubyY: item.rubyY + envelope.rise }
        : item
      invoke(anyCtx, 'save')
      const baseAlpha = Number.isFinite(anyCtx.globalAlpha) ? Number(anyCtx.globalAlpha) : 1
      anyCtx.globalAlpha = baseAlpha * envelope.alpha
      drawChar(anyCtx, shifted, frame.style)
      if (titleEffect === 'sparkle') drawSparkles(anyCtx, frame, shifted)
      invoke(anyCtx, 'restore')
    }
    drawParticles(anyCtx, frame, items)
  } finally {
    invoke(anyCtx, 'restore')
  }
}

function paintBackground(ctx: AnyCtx, frame: KFrame, width: number, height: number): void {
  const background = frame.background
  invoke(ctx, 'save')
  invoke(ctx, 'clearRect', 0, 0, width, height)
  if (background?.type === 'color') {
    ctx.fillStyle = background.value
    invoke(ctx, 'fillRect', 0, 0, width, height)
  } else if (background?.type === 'image' || background?.type === 'sequence') {
    const image = loadImage(background.value)
    if (image) invoke(ctx, 'drawImage', image, 0, 0, width, height)
    else {
      ctx.fillStyle = '#101014'
      invoke(ctx, 'fillRect', 0, 0, width, height)
    }
  } else if (background?.type === 'video') {
    ctx.fillStyle = '#0b0b12'
    invoke(ctx, 'fillRect', 0, 0, width, height)
    setFont(ctx, 500, Math.max(16, height * 0.04), 'sans-serif')
    ctx.fillStyle = '#6b6b78'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    invoke(ctx, 'fillText', 'VIDEO', width / 2, height / 2)
  }
  invoke(ctx, 'restore')
}

/** 设置画布尺寸、绘制背景与歌词，返回 PNG data URL。 */
export function renderFrameToDataUrl(canvas: HTMLCanvasElement, frame: KFrame): string {
  if (!canvas || !frame) return ''
  const width = Math.max(1, Math.floor(num(frame.width, 1280)))
  const height = Math.max(1, Math.floor(num(frame.height, 720)))
  try {
    canvas.width = width
    canvas.height = height
  } catch {
    return ''
  }
  let ctx: CanvasRenderingContext2D | null = null
  try {
    ctx = canvas.getContext('2d')
  } catch {
    return ''
  }
  if (!ctx) return ''
  const anyCtx = ctx as AnyCtx
  paintBackground(anyCtx, frame, width, height)
  drawFrame(ctx, frame)
  try {
    return typeof canvas.toDataURL === 'function' ? canvas.toDataURL('image/png') : ''
  } catch {
    return ''
  }
}

/** 导出用帧时间列表：从最早 line.start 到最晚 line.end，按 fps 步长取整毫秒。 */
export function collectFrameTimes(track: KTrack, fps: number): number[] {
  const lines = Array.isArray(track?.lines) ? track.lines : []
  const rate = num(fps, NaN)
  if (!lines.length || !Number.isFinite(rate) || rate <= 0) return []

  let start = Infinity
  let end = -Infinity
  for (const line of lines) {
    const s = num(line.start, NaN)
    const e = num(line.end, NaN)
    if (Number.isFinite(s)) start = Math.min(start, s)
    if (Number.isFinite(e)) end = Math.max(end, e)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return []

  const step = 1000 / rate
  const first = Math.round(start)
  const last = Math.round(end)
  const times: number[] = []
  const maxFrames = 200000
  for (let t = first; t <= last && times.length < maxFrames; t += step) times.push(Math.round(t))
  if (times.length && times[times.length - 1] !== last && times.length < maxFrames) times.push(last)
  return times
}

/** 把角色配色覆盖到样式副本上，不修改原对象。 */
export function projectStyleFromRole(style: KStyle, role: KRole): KStyle {
  const before = role.beforeColor || style.secondary
  return {
    ...style,
    primary: role.color || style.primary,
    secondary: before,
    outline: role.outline || style.outline,
    rubyColor: role.rubyColor || style.rubyColor,
    gradient: style.gradient ? [role.color || style.primary, before] : style.gradient,
  }
}
