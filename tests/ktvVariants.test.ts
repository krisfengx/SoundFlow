import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_KTV_VARIANTS,
  dropEvenVariants,
  hasEvenVariant,
  isLegacyDefaultVariants,
  restoredVariants,
} from '../src/features/lyrics/ktvVariants.ts'

describe('KTV player variants', () => {
  it('ships only the plain variants by default', () => {
    assert.deepEqual(DEFAULT_KTV_VARIANTS, ['embed', 'link'])
    assert.equal(hasEvenVariant(DEFAULT_KTV_VARIANTS), false)
  })

  it('reports an even-spread selection in either variant', () => {
    assert.equal(hasEvenVariant(['embed', 'even']), true)
    assert.equal(hasEvenVariant(['embed', 'evenLink']), true)
    assert.equal(hasEvenVariant(['embed', 'link']), false)
  })

  it('drops both even variants and keeps the rest in order', () => {
    assert.deepEqual(dropEvenVariants(['link', 'even', 'embed', 'evenLink']), ['link', 'embed'])
    assert.deepEqual(dropEvenVariants(['embed', 'link']), ['embed', 'link'])
    assert.deepEqual(dropEvenVariants([]), [])
  })

  it('recognises exactly the old default selection', () => {
    assert.equal(isLegacyDefaultVariants(['embed', 'link', 'even']), true)
    assert.equal(isLegacyDefaultVariants(['even', 'embed', 'link']), true)
    // Anything else is a user choice and must survive.
    assert.equal(isLegacyDefaultVariants(['embed', 'link']), false)
    assert.equal(isLegacyDefaultVariants(['embed', 'link', 'even', 'evenLink']), false)
    assert.equal(isLegacyDefaultVariants(['link', 'even']), false)
    assert.equal(isLegacyDefaultVariants(undefined), false)
  })

  it('converges only the old default onto the new one', () => {
    assert.deepEqual(restoredVariants(['embed', 'link', 'even']), ['embed', 'link'])
    assert.deepEqual(restoredVariants(['embed', 'even', 'evenLink']), ['embed', 'even', 'evenLink'])
    assert.deepEqual(restoredVariants([]), [])
  })

  it('ignores unknown or malformed stored values', () => {
    assert.deepEqual(restoredVariants(['embed', 'nonsense']), ['embed'])
    assert.deepEqual(restoredVariants('embed'), [])
    assert.deepEqual(restoredVariants(null), [])
  })
})
