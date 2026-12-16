<script setup lang="ts">
import type { HandoffOption, HandoffPrompt } from '../engine/handoff'

defineProps<{ prompt: HandoffPrompt | null }>()
const emit = defineEmits<{
  confirm: [option: HandoffOption]
  dismiss: []
}>()
</script>

<template>
  <div v-if="prompt" class="k-handoff-mask" @click.self="emit('dismiss')">
    <div class="k-handoff" role="dialog" aria-modal="true">
      <div class="k-handoff__title">{{ prompt.title }}</div>
      <div class="k-handoff__source" :title="prompt.sourceName">{{ prompt.sourceName }}</div>
      <div class="k-handoff__options">
        <button
          v-for="option in prompt.options"
          :key="option.target"
          class="k-handoff__option"
          @click="emit('confirm', option)"
        >
          <span class="k-handoff__label">{{ option.label }} <small>→ 第 {{ option.step + 1 }} 步</small></span>
          <span class="k-handoff__detail">{{ option.detail }}</span>
        </button>
      </div>
      <button class="k-btn k-btn--ghost k-handoff__dismiss" @click="emit('dismiss')">暂不交接</button>
    </div>
  </div>
</template>
