import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_WAVE_SETTINGS, normalizeWaveSettings } from '../src/features/karaoke/engine/waveSettings.ts'

test('声谱参数默认值完整', () => {
  assert.equal(DEFAULT_WAVE_SETTINGS.fftSize, 1024)
  assert.equal(DEFAULT_WAVE_SETTINGS.overlap, 0.75)
  assert.equal(DEFAULT_WAVE_SETTINGS.scale, 'log')
  assert.equal(DEFAULT_WAVE_SETTINGS.colormap, 'magma')
  assert.equal(DEFAULT_WAVE_SETTINGS.dynamicRange, 70)
  assert.equal(DEFAULT_WAVE_SETTINGS.spectrumHeight, 160)
  assert.equal(DEFAULT_WAVE_SETTINGS.tagEdit, true)
  assert.equal(DEFAULT_WAVE_SETTINGS.tagChar, true)
  assert.equal(DEFAULT_WAVE_SETTINGS.tagRuby, true)
})

test('非法声谱参数回落到默认且频率范围自洽', () => {
  const settings = normalizeWaveSettings({
    fftSize: 777,
    overlap: 2,
    scale: 'weird',
    colormap: 'weird',
    dynamicRange: 999,
    freqMin: 9000,
    freqMax: 1000,
    spectrumHeight: 999,
    tagEdit: 'no',
    tagChar: 0,
    tagRuby: 0,
  })
  assert.equal(settings.fftSize, 1024)
  assert.equal(settings.overlap, 0.9)
  assert.equal(settings.scale, 'log')
  assert.equal(settings.colormap, 'magma')
  assert.equal(settings.dynamicRange, 120)
  assert.ok(settings.freqMax > settings.freqMin)
  assert.equal(settings.spectrumHeight, 300)
  assert.equal(settings.tagEdit, true)
  assert.equal(settings.tagChar, true)
  assert.equal(settings.tagRuby, true)
})

test('合法声谱参数被保留', () => {
  const settings = normalizeWaveSettings({
    fftSize: 2048,
    overlap: 0.875,
    scale: 'linear',
    colormap: 'viridis',
    dynamicRange: 50,
    freqMin: 100,
    freqMax: 5000,
    spectrumHeight: 220,
  })
  assert.equal(settings.fftSize, 2048)
  assert.equal(settings.overlap, 0.875)
  assert.equal(settings.scale, 'linear')
  assert.equal(settings.colormap, 'viridis')
  assert.equal(settings.dynamicRange, 50)
  assert.equal(settings.freqMin, 100)
  assert.equal(settings.freqMax, 5000)
  assert.equal(settings.spectrumHeight, 220)
})
