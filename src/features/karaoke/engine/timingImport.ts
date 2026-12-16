// 歌词检索 → 歌词打轴导入时的冲突判定（纯函数，便于单测）。
import type { KTrack } from './types.ts'

export type TimingImportChoice = 'save' | 'overwrite' | 'cancel'

/**
 * 打轴模块是否已有项目数据。
 * 有歌词行，或用户已经命名过工程，都算「已有数据」，继续导入要先询问。
 */
export function timingHasExistingProject(track: KTrack | null | undefined): boolean {
  return Boolean(track?.lines?.length || (track?.name || '').trim())
}
