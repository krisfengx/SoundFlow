import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildProjectPayload,
  createProjectAutosaver,
  deserializeProject,
  importNicokaraProject,
  listKaraokeProjects,
  loadKaraokeProject,
  parseN3Project,
  parseSugProject,
  saveKaraokeProject,
  serializeProject,
  serializeSugProject,
  validateProject,
  type ProjectTransport,
} from '../src/features/karaoke/engine/project.ts'
import { DEFAULT_STYLE, type KBackground, type KStyle, type KTrack } from '../src/features/karaoke/engine/types.ts'

function track(): KTrack {
  return {
    id: 'track',
    name: '测试',
    lines: [{
      id: 'L1', chars: [{ char: '你', start: 0, end: 300 }, { char: '好', start: 300, end: 800 }],
      start: 0, end: 800, page: 1, row: 0,
    }],
    roles: [{ id: 'T1', name: '主唱', color: '#ffffff' }],
  }
}

const background: KBackground = { type: 'color', value: '#000000' }
const style: KStyle = { ...DEFAULT_STYLE, fontFamily: 'sans-serif', fontSize: 64 }

test('buildProjectPayload creates a complete, detached .yurika payload', () => {
  const source = track()
  const project = buildProjectPayload(source, style, background, '  测试/工程  ')
  assert.equal(project.version, 1)
  assert.equal(project.name, '测试_工程')
  assert.deepEqual(project.timeline, { fps: 60, width: 1920, height: 1080 })
  assert.deepEqual(project.background, background)
  assert.equal(project.style.fontSize, 64)
  assert.notEqual(project.track, source)
  assert.equal(validateProject(project).valid, true)
})

test('validateProject reports every structural error', () => {
  const project = buildProjectPayload(track(), style, background, '坏工程') as unknown as Record<string, unknown>
  project.version = 9
  project.style = { fontFamily: 1 }
  project.timeline = { fps: 0 }
  const result = validateProject(project)
  assert.equal(result.valid, false)
  assert.ok(result.errors.some(error => error.includes('版本')))
  assert.ok(result.errors.some(error => error.includes('fontFamily')))
  assert.ok(result.errors.some(error => error.includes('timeline.fps')))
})

test('serializeProject/deserializeProject roundtrip and reject invalid input', () => {
  const project = buildProjectPayload(track(), style, background, '往返')
  const restored = deserializeProject(serializeProject(project))
  assert.deepEqual(restored, project)
  assert.throws(() => serializeProject({ ...project, background: { type: 'bad', value: '' } } as never), /校验失败/)
  assert.throws(() => deserializeProject('{oops'), /合法 JSON/)
})

test('importNicokaraProject uses the existing Nicokara parser', () => {
  const project = importNicokaraProject('[00:01.00][T1]你<00:01.20>好\n', '尼可')
  assert.equal(project.name, '尼可')
  assert.ok(project.track.lines.length > 0)
  assert.equal(project.track.lines[0].chars[0].char, '你')
  assert.ok(project.track.lines[0].chars.some(char => char.role === 'T1'))
})

test('.sug is an explicit JSON compatibility shell', () => {
  const project = buildProjectPayload(track(), style, background, 'SUG')
  const text = serializeSugProject(project)
  assert.ok(text.includes('soundflow-sug-json'))
  assert.ok(text.includes('不是原版 SUG'))
  const restored = parseSugProject(text)
  assert.ok(restored)
  assert.equal(restored.name, 'SUG')
  assert.equal(restored.track.lines[0].chars.length, 2)
  assert.equal(parseSugProject('{"format":"other"}'), null)
})

test('parseN3Project handles basic JSON and plain LRC but stays incomplete', () => {
  const json = JSON.stringify({
    name: 'N3 工程',
    lines: [{ id: 'L1', chars: [{ char: '词', start: 0, end: 500 }], start: 0, end: 500, page: 1, row: 0 }],
    roles: [{ id: 'T1', name: '主唱', color: '#fff' }],
    timeline: { fps: 30, width: 1280, height: 720 },
  })
  const result = parseN3Project(json)
  assert.ok(result.project)
  assert.equal(result.project.name, 'N3 工程')
  assert.equal(result.project.timeline.fps, 30)
  assert.equal(result.complete, false)
  assert.ok(result.warnings.some(warning => warning.includes('字体模板')))
  const plain = parseN3Project('[00:01.00]第一行\n[00:02.00]第二行\n')
  assert.ok(plain.project?.track.lines.length === 2)
  assert.equal(parseN3Project('not a project').project, null)
})

test('worker wrappers use the agreed actions and parse replies', async () => {
  const calls: Array<{ action: string; payload: Record<string, unknown> }> = []
  const transport: ProjectTransport = async (action, payload) => {
    calls.push({ action, payload })
    if (action === 'karaoke_project_save') return { path: 'data/editor-projects/karaoke/demo.yurika' }
    if (action === 'karaoke_project_load') return { project: JSON.stringify(buildProjectPayload(track(), style, background, '载入')) }
    return { projects: [{ name: 'demo', path: 'p', file: 'demo.yurika', valid: true }] }
  }
  const project = buildProjectPayload(track(), style, background, 'demo')
  const saved = await saveKaraokeProject(project, { transport, backup: false })
  assert.equal(saved.path, 'data/editor-projects/karaoke/demo.yurika')
  assert.equal(calls[0].action, 'karaoke_project_save')
  assert.equal(typeof calls[0].payload.project, 'string')
  assert.equal(calls[0].payload.backup, false)
  const loaded = await loadKaraokeProject('demo.yurika', transport)
  assert.equal(loaded.name, '载入')
  assert.deepEqual(calls[1].payload, { path: 'demo.yurika' })
  const items = await listKaraokeProjects(transport)
  assert.equal(items[0].file, 'demo.yurika')
  assert.equal(items[0].valid, true)
})

test('autosaver debounces, flushes on demand and reports save failures', async () => {
  let current: ReturnType<typeof buildProjectPayload> | null = null
  let saves = 0
  const failures: unknown[] = []
  const autosaver = createProjectAutosaver({
    getProject: () => current,
    save: async () => {
      saves += 1
      if (saves === 2) throw new Error('storage down')
    },
    onError: error => failures.push(error),
    debounceMs: 5,
    intervalMs: 60000,
  })
  try {
    current = buildProjectPayload(track(), style, background, '自动')
    autosaver.schedule()
    autosaver.schedule()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(saves, 1)
    assert.equal(await autosaver.flush(), false)
    assert.equal(saves, 2)
    assert.equal((failures[0] as Error).message, 'storage down')
    current = null
    assert.equal(await autosaver.flush(), false)
  } finally {
    autosaver.stop()
  }
})
