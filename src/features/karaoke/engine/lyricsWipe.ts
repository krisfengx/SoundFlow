// 打轴页逐字走色（参考项目 karaoke_preview 的 wipe 语义，纯函数）。
import type { KChar } from './types.ts'

/** 播放头在 [start, end) 之间时，从 0 线性推进到 1；未打轴的字始终返回 0。 */
export function wipeRatio(startMs: number, endMs: number, timeMs: number): number {
  if (!startMs || startMs <= 0 || endMs <= startMs) return 0
  if (timeMs <= startMs) return 0
  if (timeMs >= endMs) return 1
  return (timeMs - startMs) / (endMs - startMs)
}

/** 下一个已打轴字的起点；没有则回落到行尾。 */
export function nextPunchedStart(chars: KChar[], index: number, lineEnd: number): number {
  for (let i = index + 1; i < chars.length; i += 1) {
    if (chars[i].start > 0) return chars[i].start
  }
  return lineEnd > 0 ? lineEnd : chars[index].start + 500
}

/**
 * 生成 background-clip:text 用的渐变：已走过的部分用演唱者颜色，
 * 未走过的部分沿用行底色。ratio=0/1 时退化为纯色。
 */
export function wipeGradient(singerColor: string, baseColor: string, ratio: number): string {
  const value = Math.max(0, Math.min(1, ratio))
  if (value <= 0) return baseColor
  if (value >= 1) return singerColor
  const percent = (value * 100).toFixed(1)
  return `linear-gradient(90deg, ${singerColor} 0 ${percent}%, ${baseColor} ${percent}% 100%)`
}
