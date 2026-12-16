<script setup lang="ts">
defineProps<{
  running: boolean
  percent?: number
  message?: string
  elapsed?: string
}>()
defineEmits<{ stop: [] }>()
</script>

<template>
  <div class="k-card k-taskbar">
    <div class="k-row k-row--wrap">
      <span v-if="message">{{ message }}</span>
      <span v-if="elapsed" class="k-hint">{{ elapsed }}</span>
      <span style="flex: 1" />
      <button v-if="running" class="k-btn" @click="$emit('stop')">停止任务</button>
    </div>
    <div class="k-progress"><i :style="{ width: `${Math.max(0, Math.min(100, percent || 0))}%` }" /></div>
  </div>
</template>

<style scoped>
.k-taskbar { display: flex; flex-direction: column; gap: 8px; }
</style>
