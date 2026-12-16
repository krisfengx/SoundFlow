// Speed / balanced / quality shortcuts for the chunk and overlap samples. The three presets only
// translate seconds into the model's own chunk lattice, so a value picked here still passes the
// same validation as a hand-typed one and never overrides a model that publishes no lattice.
import { normalizeInferenceParamMeta, type InferenceParamMeta } from './sampleStep.ts'

export type InferencePresetId = 'speed' | 'balanced' | 'quality'

export type InferencePreset = {
  id: InferencePresetId
  labelKey: string
  chunkSeconds: number
  overlapSeconds: number
}

export const INFERENCE_PRESETS: readonly InferencePreset[] = [
  { id: 'speed', labelKey: 'inference.presets.speed', chunkSeconds: 8, overlapSeconds: 2 },
  { id: 'balanced', labelKey: 'inference.presets.balanced', chunkSeconds: 10, overlapSeconds: 5 },
  { id: 'quality', labelKey: 'inference.presets.quality', chunkSeconds: 12, overlapSeconds: 7.5 },
] as const

/** pymss decodes MSS input at the config sample rate, falling back to 44100. */
export const DEFAULT_INFERENCE_SAMPLE_RATE = 44_100

export type InferencePresetParameters = { chunk_size: number; overlap_size: number }

function validSampleRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** Model defaults carry the sample rate the chunk sizes are expressed in. */
export function presetSampleRate(meta: InferenceParamMeta | undefined) {
  const rate = normalizeInferenceParamMeta(meta)?.resolution?.sampleRate
  return validSampleRate(rate) ? rate : DEFAULT_INFERENCE_SAMPLE_RATE
}

/** Snaps a chunk size onto the lattice a model publishes, if it publishes one at all. */
function alignChunk(target: number, meta: InferenceParamMeta | undefined) {
  const constraint = normalizeInferenceParamMeta(meta)?.chunkSizeConstraint
  const rounded = Math.max(1, Math.round(target))
  if (!constraint) return rounded
  const steps = Math.round((rounded - constraint.offset) / constraint.step)
  const aligned = constraint.offset + steps * constraint.step
  return Math.max(constraint.min, aligned)
}

/**
 * Parameters for one preset. Overlap keeps the preset ratio to the aligned chunk size and stays
 * below it, because a chunk fully covered by overlap never produces an independent window.
 */
export function presetParameters(
  preset: InferencePreset,
  meta: InferenceParamMeta | undefined,
  sampleRate: number = presetSampleRate(meta),
): InferencePresetParameters | null {
  if (!validSampleRate(sampleRate)) return null
  const chunk_size = alignChunk(preset.chunkSeconds * sampleRate, meta)
  const ratio = preset.overlapSeconds / preset.chunkSeconds
  const overlap_size = Math.min(Math.max(0, Math.round(chunk_size * ratio)), chunk_size - 1)
  return { chunk_size, overlap_size }
}

/** Preset whose parameters match the current values, so the control can show the active one. */
export function matchingInferencePreset(
  params: { chunk_size?: number | null; overlap_size?: number | null },
  meta: InferenceParamMeta | undefined,
  sampleRate: number = presetSampleRate(meta),
): InferencePresetId | undefined {
  if (!validSampleRate(sampleRate)) return undefined
  const chunk = params.chunk_size
  const overlap = params.overlap_size
  if (typeof chunk !== 'number' || typeof overlap !== 'number') return undefined
  if (!Number.isSafeInteger(chunk) || !Number.isSafeInteger(overlap)) return undefined
  return INFERENCE_PRESETS.find((preset) => {
    const expected = presetParameters(preset, meta, sampleRate)
    return expected?.chunk_size === chunk && expected?.overlap_size === overlap
  })?.id
}

/** Presets need a sample rate to convert seconds, and defaults to detect the active one. */
export function supportsInferencePresets(meta: InferenceParamMeta | undefined) {
  const resolution = normalizeInferenceParamMeta(meta)?.resolution
  if (!resolution) return false
  if (resolution.overlap?.kind === 'count') return false
  return validSampleRate(presetSampleRate(meta))
}
