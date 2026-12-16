<script setup lang="ts">
import { ref } from 'vue'
import type { KLogLine } from '../store'

const props = withDefaults(defineProps<{
  lines: KLogLine[]
  placeholder?: string
  title?: string
  /** 支持折叠；收起时只显示标题行，清空按钮也隐藏。 */
  collapsible?: boolean
  defaultCollapsed?: boolean
}>(), {
  title: '处理日志',
  collapsible: true,
  defaultCollapsed: false,
})

defineEmits<{ clear: [] }>()

const collapsed = ref(props.collapsible && props.defaultCollapsed)
function toggleCollapsed() {
  if (props.collapsible) collapsed.value = !collapsed.value
}
</script>

<template>
  <section class="k-card k-log-card" :class="{ 'k-card--collapsed': collapsed }">
    <div
      class="k-card__head k-log-card__head"
      :class="{ 'k-card__head--collapsible': collapsible }"
      role="button"
      :aria-expanded="!collapsed"
      @click="toggleCollapsed"
      @keydown.enter.prevent="toggleCollapsed"
      @keydown.space.prevent="toggleCollapsed"
      tabindex="0"
    >
      <span class="k-card__title">
        <span v-if="collapsible" class="k-card__caret" aria-hidden="true">{{ collapsed ? '▸' : '▾' }}</span>
        {{ title }}
      </span>
      <button v-if="!collapsed" class="k-btn k-btn--ghost k-log-card__clear" @click.stop="$emit('clear')">🗑 清空日志</button>
    </div>
    <div v-show="!collapsed" class="k-log">
      <div v-if="!lines.length" class="k-hint">{{ placeholder || '运行后将在此显示处理进度…' }}</div>
      <div v-for="(line, index) in lines" :key="index" class="k-log__line"
           :class="{ 'k-log--ok': line.level === 'ok', 'k-log--error': line.level === 'error' }">
        <span class="k-log__time">{{ line.time }}</span>
        <span>{{ line.text }}</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.k-card__caret { display: inline-block; margin-right: 5px; font-size: 10px; color: var(--k-muted); }
.k-card__head--collapsible { cursor: pointer; user-select: none; }
.k-log-card__head { margin-bottom: 8px; }
.k-card--collapsed .k-log-card__head { margin-bottom: 0; }
.k-log-card__clear { font-size: 10px; }
</style>
