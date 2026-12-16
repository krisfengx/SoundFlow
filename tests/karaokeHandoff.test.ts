// 步骤间交接确认的纯逻辑单测。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  alignedHandoffPrompt,
  separatedHandoffPrompt,
  type HandoffTarget,
} from '../src/features/karaoke/engine/handoff.ts'

test('aligned handoff offers subtitle background and Hi-Res on-vocal', () => {
  const prompt = alignedHandoffPrompt('aligned.mp4')
  assert.equal(prompt.title.includes('对齐'), true)
  assert.equal(prompt.sourceName, 'aligned.mp4')
  const targets = prompt.options.map(option => option.target)
  assert.deepEqual(targets, ['subtitleBackground', 'hiresOnVocal'] as HandoffTarget[])
  assert.deepEqual(prompt.options.map(option => option.step), [4, 5])
})

test('separated instrumental handoff targets the Hi-Res instrumental card', () => {
  const prompt = separatedHandoffPrompt('inst.flac', 'instrumental')
  assert.equal(prompt.options.length, 1)
  assert.equal(prompt.options[0].target, 'hiresInstrumental')
  assert.equal(prompt.options[0].step, 5)
})

test('separated vocal handoff targets the Hi-Res on-vocal source', () => {
  const prompt = separatedHandoffPrompt('vocal.wav', 'vocals')
  assert.equal(prompt.options.length, 1)
  assert.equal(prompt.options[0].target, 'hiresOnVocal')
  assert.equal(prompt.options[0].step, 5)
})
