// KTV player variants and their link to the outer even-spread switch.
//
// The switch and the two even variants are two views of one decision, so either side may drive
// the other: checking an even variant turns the switch on, turning the switch off clears them.
// Neither side is locked, because a locked control that disagrees with its driver is the bug this
// module exists to prevent.

export const KTV_VARIANT_IDS = ['embed', 'link', 'even', 'evenLink'] as const
export type KtvVariantId = typeof KTV_VARIANT_IDS[number]

/** Fresh sessions ship the two plain variants; the even-spread pair is opt-in. */
export const DEFAULT_KTV_VARIANTS: KtvVariantId[] = ['embed', 'link']

/**
 * Variants checked by the previous default. Only an untouched session carries exactly this set,
 * so it is safe to converge it onto the new default; any other combination is a user choice.
 */
const LEGACY_DEFAULT_VARIANTS: KtvVariantId[] = ['embed', 'link', 'even']

const EVEN_VARIANTS: KtvVariantId[] = ['even', 'evenLink']

function asVariants(value: unknown): KtvVariantId[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is KtvVariantId => KTV_VARIANT_IDS.includes(item as KtvVariantId))
}

export function hasEvenVariant(variants: readonly string[]): boolean {
  return EVEN_VARIANTS.some((variant) => variants.includes(variant))
}

/** Removes both even variants, keeping every other selection and its order. */
export function dropEvenVariants(variants: readonly string[]): string[] {
  return variants.filter((variant) => !EVEN_VARIANTS.includes(variant as KtvVariantId))
}

/** Whether a persisted selection is exactly the old default and may be replaced by the new one. */
export function isLegacyDefaultVariants(value: unknown): boolean {
  const variants = asVariants(value)
  return variants.length === LEGACY_DEFAULT_VARIANTS.length
    && LEGACY_DEFAULT_VARIANTS.every((variant) => variants.includes(variant))
}

/** Saved variants for a new session, migrating the old default once. */
export function restoredVariants(value: unknown): KtvVariantId[] {
  if (isLegacyDefaultVariants(value)) return [...DEFAULT_KTV_VARIANTS]
  return asVariants(value)
}
