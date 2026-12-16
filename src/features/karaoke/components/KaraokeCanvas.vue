<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { renderFrameToDataUrl } from '../engine/render.ts'
import type { KBackground, KFrame, KStyle, KTrack } from '../engine/types.ts'

const props = withDefaults(defineProps<{
  track: KTrack
  renderStyle: KStyle
  background: KBackground
  timeMs: number
  width?: number
  height?: number
  playing?: boolean
}>(), {
  width: 1280,
  height: 720,
  playing: false,
})

const canvasRef = ref<HTMLCanvasElement | null>(null)

const frame = computed<KFrame>(() => ({
  timeMs: props.timeMs,
  track: props.track,
  style: props.renderStyle,
  background: props.background,
  width: Math.max(1, Math.floor(props.width)),
  height: Math.max(1, Math.floor(props.height)),
}))

function repaint(): void {
  if (canvasRef.value) renderFrameToDataUrl(canvasRef.value, frame.value)
}

function snapshot(): string {
  return canvasRef.value ? renderFrameToDataUrl(canvasRef.value, frame.value) : ''
}

watch(
  () => [props.track, props.renderStyle, props.background, props.timeMs, props.width, props.height] as const,
  repaint,
  { deep: true, flush: 'post' },
)

onMounted(repaint)

defineExpose({ snapshot, canvas: canvasRef })
</script>

<template>
  <canvas
    ref="canvasRef"
    class="karaoke-canvas"
    :width="Math.max(1, Math.floor(width))"
    :height="Math.max(1, Math.floor(height))"
    :data-playing="playing ? 'true' : 'false'"
  />
</template>

<style scoped>
.karaoke-canvas {
  display: block;
  width: 100%;
  height: auto;
}
</style>
