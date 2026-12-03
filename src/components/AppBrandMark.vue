<script setup lang="ts">
import { computed } from 'vue'
import appLogoSymbol from '@/assets/app-logo-symbol-canvas.png'

const props = withDefaults(defineProps<{
  size?: number
  shadow?: boolean
  variant?: 'default' | 'hero' | 'compact'
}>(), {
  size: 32,
  shadow: false,
  variant: 'default',
})

const styleVars = computed(() => ({
  '--mark-size': `${props.size}px`,
}))
</script>

<template>
  <div
    class="app-brand-mark"
    :class="{ 'app-brand-mark--shadow': shadow }"
    :style="styleVars"
    :data-variant="variant"
    aria-hidden="true"
  >
    <img class="app-brand-mark__image" :src="appLogoSymbol" alt="" />
  </div>
</template>

<style scoped>
/*
 * The mark is now the application icon itself (rounded tile baked into the asset), so the
 * component no longer paints a backdrop: the title bar and the taskbar show the exact same
 * artwork, and light/dark themes need no separate treatment.
 */
.app-brand-mark {
  width: var(--mark-size);
  height: var(--mark-size);
  flex: 0 0 auto;
  position: relative;
  display: block;
}

.app-brand-mark__image {
  width: 100%;
  height: 100%;
  display: block;
  object-fit: contain;
}

.app-brand-mark--shadow .app-brand-mark__image {
  filter:
    drop-shadow(0 6px 16px rgba(17, 24, 39, 0.18))
    drop-shadow(0 2px 6px rgba(17, 24, 39, 0.10));
}

:global(.dark-theme) .app-brand-mark--shadow .app-brand-mark__image {
  filter: drop-shadow(0 8px 22px rgba(0, 0, 0, 0.45));
}
</style>
