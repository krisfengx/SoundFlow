// 歌词检索导入打轴时的冲突判定（纯函数单测）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { timingHasExistingProject } from '../src/features/karaoke/engine/timingImport.ts'
import type { KTrack } from '../src/features/karaoke/engine/types.ts'

function trackWith(lines: KTrack['lines'], name = ''): KTrack {
  return {
    id: 't1',
    name,
    lines,
    roles: [],
  } satisfies KTrack
}

test('空项目不弹冲突提示', () => {
  assert.equal(timingHasExistingProject(null), false)
  assert.equal(timingHasExistingProject(undefined), false)
  assert.equal(timingHasExistingProject(trackWith([])), false)
})

test('有歌词行或已命名的工程都算已有数据', () => {
  assert.equal(timingHasExistingProject(trackWith([{} as KTrack['lines'][number]])), true)
  assert.equal(timingHasExistingProject(trackWith([], '晴天 - 周杰伦')), true)
})
