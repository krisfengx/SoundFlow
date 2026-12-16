import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_STYLE_PRESETS,
  STYLE_PRESETS_KEY,
  applyStylePreset,
  buildProjectPayload,
  cloneDefaultPresets,
  deleteStylePreset,
  duplicateStylePreset,
  ffmpegEncoderFor,
  findStylePreset,
  parseProjectFile,
  parseStylePresets,
  preserveAssignedRoles,
  renameStylePreset,
  saveStylePreset,
  serializeStylePresets,
  serializeSugProject,
} from '../src/features/karaoke/engine/project.ts'
import { layoutFrame } from '../src/features/karaoke/engine/render.ts'
import { DEFAULT_STYLE, type KStyle, type KTrack } from '../src/features/karaoke/engine/types.ts'
import { normalizeCodec } from '../src/features/karaoke/engine/exportOptions.ts'

function sampleTrack(): KTrack {
  return {
    id: 'track',
    name: '示例',
    lines: [{
      id: 'L1',
      chars: [{ char: '你', start: 0, end: 400 }, { char: '好', start: 400, end: 900 }],
      start: 0, end: 900, page: 1, row: 0,
    }],
    roles: [{ id: 'T1', name: '主唱', color: '#ffffff' }],
  }
}

function yurikaText(): string {
  const project = buildProjectPayload(sampleTrack(), DEFAULT_STYLE, { type: 'none', value: '' }, '原生工程')
  return JSON.stringify(project)
}

test('打开工程 UI 解析器：.yurika 原生工程无警告', () => {
  const result = parseProjectFile('demo.yurika', yurikaText())
  assert.equal(result.format, 'yurika')
  assert.equal(result.project.name, '原生工程')
  assert.equal(result.project.track.lines[0].chars.length, 2)
  assert.deepEqual(result.warnings, [])
})

test('打开工程 UI 解析器：.sug JSON 兼容壳保留兼容提示', () => {
  const project = buildProjectPayload(sampleTrack(), DEFAULT_STYLE, { type: 'none', value: '' }, 'SUG 壳')
  const result = parseProjectFile('demo.sug', serializeSugProject(project))
  assert.equal(result.format, 'sug')
  assert.equal(result.project.name, 'SUG 壳')
  assert.ok(result.warnings.some(warning => warning.includes('兼容壳')))
})

test('打开工程 UI 解析器：.lrc 使用 Nicokara 逐字解析并保留角色', () => {
  const lrc = '[ti:尼可]\n[00:01.00][T1]你<00:01.20>好\n'
  const result = parseProjectFile('song.lrc', lrc)
  assert.equal(result.format, 'lrc')
  assert.equal(result.project.name, '尼可')
  assert.ok(result.project.track.lines[0].chars.some(char => char.role === 'T1'))
  assert.ok(result.warnings.some(warning => warning.includes('Nicokara')))
})

test('打开工程 UI 解析器：.n3proj JSON 基础解析并提示字体模板未覆盖', () => {
  const text = JSON.stringify({
    name: 'N3 演示',
    lines: [{ id: 'L1', chars: [{ char: '词', start: 0, end: 500 }], start: 0, end: 500, page: 1, row: 0 }],
    roles: [{ id: 'T1', name: '主唱', color: '#fff' }],
  })
  const result = parseProjectFile('demo.n3proj', text)
  assert.equal(result.format, 'n3proj')
  assert.equal(result.project.name, 'N3 演示')
  assert.ok(result.warnings.some(warning => warning.includes('字体模板')))
})

test('.n3proj 纯 LRC 文本回退；空内容给出明确错误', () => {
  const result = parseProjectFile('plain.n3proj', '[00:01.00]第一行\n[00:02.00]第二行\n')
  assert.equal(result.project.track.lines.length, 2)
  assert.ok(result.warnings.some(warning => warning.includes('字体模板')))
  assert.throws(() => parseProjectFile('bad.n3proj', 'not a project'), /n3proj 解析失败/)
  assert.throws(() => parseProjectFile('bad.sug', '{"format":"other"}'), /原版 SUG/)
  assert.throws(() => parseProjectFile('song.mp3', 'data'), /不支持的工程格式/)
})

test('导入 handoff 不覆盖已分配的逐字角色，也不修改原对象', () => {
  const current = sampleTrack()
  current.lines[0].chars[0].role = 'T2'
  const imported = sampleTrack()
  imported.lines[0].chars[0].role = 'T1'
  const merged = preserveAssignedRoles(current, imported)
  assert.equal(merged.lines[0].chars[0].role, 'T2')
  assert.equal(imported.lines[0].chars[0].role, 'T1')
  assert.notEqual(merged, imported)
  const trackAfterPreset = { ...merged }
  const style = applyStylePreset(trackAfterPreset as unknown as KStyle, DEFAULT_STYLE_PRESETS[1])
  assert.equal(style.glow, 1)
  assert.equal(trackAfterPreset.lines[0].chars[0].role, 'T2')
})

test('样式预设 CRUD 纯函数：新增/重命名/复制/删除/恢复默认', () => {
  let presets = cloneDefaultPresets()
  presets = saveStylePreset(presets, { ...DEFAULT_STYLE, glow: 3 }, '我的样式')
  assert.equal(presets.length, DEFAULT_STYLE_PRESETS.length + 1)
  const created = findStylePreset(presets, '我的样式')
  assert.ok(created)
  assert.equal(created?.style.glow, 3)
  presets = renameStylePreset(presets, created!.id, '改名')
  assert.ok(findStylePreset(presets, '改名'))
  assert.equal(findStylePreset(presets, '我的样式'), undefined)
  const copied = duplicateStylePreset(presets, created!.id)
  assert.equal(copied.presets.length, presets.length + 1)
  assert.equal(copied.copy?.style.glow, 3)
  const builtinCount = presets.length
  assert.equal(deleteStylePreset(presets, 'default').length, builtinCount)
  presets = deleteStylePreset(presets, created!.id)
  assert.equal(presets.length, builtinCount - 1)
  assert.deepEqual(cloneDefaultPresets(), DEFAULT_STYLE_PRESETS)
})

test('样式预设 localStorage 序列化与异常回退', () => {
  assert.equal(STYLE_PRESETS_KEY, 'soundflow:karaoke:style-presets')
  const presets = saveStylePreset(cloneDefaultPresets(), DEFAULT_STYLE, '持久化')
  const restored = parseStylePresets(serializeStylePresets(presets))
  assert.equal(restored.length, presets.length)
  assert.ok(findStylePreset(restored, '持久化'))
  assert.deepEqual(parseStylePresets('{oops'), DEFAULT_STYLE_PRESETS)
  assert.deepEqual(parseStylePresets(null), DEFAULT_STYLE_PRESETS)
})

test('H265 下拉映射驱动兼容旧编码器的 ffmpeg 名称', () => {
  assert.equal(ffmpegEncoderFor('h264', 'cpu'), 'libx264')
  assert.equal(ffmpegEncoderFor('h264', 'nvenc'), 'h264_nvenc')
  assert.equal(ffmpegEncoderFor('h265', 'cpu'), 'libx265')
  assert.equal(ffmpegEncoderFor('h265', 'nvenc'), 'hevc_nvenc')
  assert.equal(ffmpegEncoderFor('h265', 'qsv'), 'hevc_qsv')
  assert.equal(normalizeCodec('h265'), 'hevc')
})

test('布局渲染真实支持竖排/RTL/分页开关', () => {
  const track = sampleTrack()
  track.lines[0].page = 2
  const frame = {
    timeMs: 100,
    track,
    style: { ...DEFAULT_STYLE, vertical: true, rtl: true, pagination: true },
    background: { type: 'none' as const, value: '' },
    width: 1280,
    height: 720,
  }
  const paginated = layoutFrame(frame)
  assert.ok(paginated.length > 0)
  assert.ok(paginated[0].vertical)
  assert.ok(paginated[0].rtl)
  const unpaginated = layoutFrame({
    ...frame,
    track: { ...track, lines: [{ ...track.lines[0], page: 9 }] },
    style: { ...DEFAULT_STYLE, pagination: false },
  })
  assert.equal(unpaginated.length > 0, true)
})
