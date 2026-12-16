import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_INFERENCE_SAMPLE_RATE,
  INFERENCE_PRESETS,
  matchingInferencePreset,
  presetParameters,
  presetSampleRate,
  supportsInferencePresets,
} from '../src/features/inference/presets.ts'
import type { InferenceParamMeta } from '../src/features/inference/sampleStep.ts'

const preset = (id: string) => INFERENCE_PRESETS.find(item => item.id === id)!

const resolutionMeta = (sampleRate: number): InferenceParamMeta => ({
  resolution: {
    version: 1,
    fingerprint: 'fp',
    defaults: { chunk_size: 485_100, overlap_size: 97_020 },
    capabilities: {},
    overlap: { kind: 'samples' },
    sampleRate,
  },
})

const latticeMeta = (step: number, offset: number, min: number): InferenceParamMeta => ({
  chunkSizeConstraint: { step, offset, min },
})

describe('inference presets', () => {
  it('converts preset seconds into samples at the model sample rate', () => {
    assert.deepEqual(presetParameters(preset('speed'), undefined, 44_100), { chunk_size: 352_800, overlap_size: 88_200 })
    assert.deepEqual(presetParameters(preset('balanced'), undefined, 44_100), { chunk_size: 441_000, overlap_size: 220_500 })
    assert.deepEqual(presetParameters(preset('quality'), undefined, 44_100), { chunk_size: 529_200, overlap_size: 330_750 })
  })

  it('reads the sample rate from the resolution metadata and falls back to 44100', () => {
    assert.equal(presetSampleRate(resolutionMeta(48_000)), 48_000)
    assert.equal(presetSampleRate(undefined), DEFAULT_INFERENCE_SAMPLE_RATE)
    assert.equal(presetSampleRate(resolutionMeta(0)), DEFAULT_INFERENCE_SAMPLE_RATE)
    assert.deepEqual(presetParameters(preset('speed'), resolutionMeta(48_000)), { chunk_size: 384_000, overlap_size: 96_000 })
  })

  it('snaps the chunk size onto the lattice a model publishes', () => {
    const meta = latticeMeta(1024, 0, 2048)
    const { chunk_size, overlap_size } = presetParameters(preset('speed'), meta)!
    assert.equal(chunk_size % 1024, 0)
    assert.equal(chunk_size, 353_280)
    assert.ok(overlap_size < chunk_size)
  })

  it('honours a lattice offset and minimum', () => {
    // Any offset must satisfy (min - offset) % step === 0, otherwise the model constraint is
    // rejected outright and the preset falls back to an unaligned size.
    const meta = latticeMeta(512, 128, 4224)
    const { chunk_size } = presetParameters(preset('speed'), meta)!
    assert.equal((chunk_size - 128) % 512, 0)
    assert.ok(chunk_size >= 4224)
  })

  it('ignores a lattice that cannot be satisfied', () => {
    const { chunk_size } = presetParameters(preset('speed'), latticeMeta(512, 128, 4096))!
    assert.equal(chunk_size, 352_800)
  })

  it('keeps overlap below the chunk size', () => {
    for (const item of INFERENCE_PRESETS) {
      const { chunk_size, overlap_size } = presetParameters(item, undefined, 44_100)!
      assert.ok(overlap_size < chunk_size, `${item.id} overlap must stay under the chunk`)
      assert.ok(overlap_size >= 0)
    }
  })

  it('rejects a missing sample rate instead of guessing', () => {
    assert.equal(presetParameters(preset('speed'), undefined, 0), null)
    assert.equal(presetParameters(preset('speed'), undefined, Number.NaN), null)
    assert.equal(presetParameters(preset('speed'), undefined, 44_100.5), null)
  })

  it('reports which preset matches the current values', () => {
    const params = presetParameters(preset('balanced'), undefined, 44_100)!
    assert.equal(matchingInferencePreset(params, undefined, 44_100), 'balanced')
    assert.equal(matchingInferencePreset({ chunk_size: 123, overlap_size: 4 }, undefined, 44_100), undefined)
    assert.equal(matchingInferencePreset({ chunk_size: undefined, overlap_size: 4 }, undefined, 44_100), undefined)
  })

  it('treats count-based overlap models as unsupported', () => {
    const meta: InferenceParamMeta = {
      resolution: {
        version: 1,
        fingerprint: 'fp',
        defaults: { chunk_size: 485_100 },
        capabilities: {},
        overlap: { kind: 'count', count: 4 },
        sampleRate: 44_100,
      },
    }
    assert.equal(supportsInferencePresets(meta), false)
    assert.equal(supportsInferencePresets(undefined), false)
    assert.equal(supportsInferencePresets(resolutionMeta(44_100)), true)
  })
})
