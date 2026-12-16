// 打轴页歌词列表的显示范围（纯函数，便于单测）。
export type LyricsRange = 'all' | 'near3' | 'near8' | 'current'

export const LYRICS_RANGE_OPTIONS: Array<{ label: string; value: LyricsRange }> = [
  { label: '全部歌词', value: 'all' },
  { label: '前后 3 行', value: 'near3' },
  { label: '前后 8 行', value: 'near8' },
  { label: '仅当前行', value: 'current' },
]

/** 按当前行裁剪列表；行号始终用原始的 index，不能拿裁剪后的数组下标。 */
export function filterLyricsRange<T extends { index: number }>(
  lines: T[],
  currentLine: number,
  range: LyricsRange,
): T[] {
  if (range === 'all') return lines
  if (range === 'current') return lines.filter(line => line.index === currentLine)
  const radius = range === 'near3' ? 3 : 8
  return lines.filter(line => Math.abs(line.index - currentLine) <= radius)
}
