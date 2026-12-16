<script setup lang="ts">
defineProps<{ label: string; hint?: string; path?: string; accent?: 'pink' | 'blue' }>()
defineEmits<{ pick: []; clear: [] }>()
</script>

<template>
  <div class="k-drop" :class="accent === 'blue' ? 'k-drop--blue' : ''" @click="$emit('pick')">
    <strong>{{ label }}</strong>
    <span v-if="path" class="k-mono">{{ path }}</span>
    <span v-else>{{ hint || '点击选择文件，或拖拽到此处' }}</span>
    <button v-if="path" class="k-btn k-btn--ghost" @click.stop="$emit('clear')">更换</button>
  </div>
</template>

<style scoped>
.k-drop span { display: block; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-drop button { margin-top: 6px; }
.k-drop--blue { border-color: var(--k-blue); }
</style>
