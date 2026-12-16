<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink } from 'vue-router'
import { useSettingsStore } from '@/stores/settings'

export interface StepDef { name: string; sub: string }
defineProps<{ steps: StepDef[]; current: number; compact: boolean }>()
const emit = defineEmits<{ change: [index: number]; 'toggle-compact': []; 'open-settings': [] }>()

const settings = useSettingsStore()
const languageLabel = computed(() => settings.locale === 'en' ? 'EN' : '中')
function toggleLanguage() {
  settings.locale = settings.locale === 'en' ? 'zh-CN' : 'en'
}
</script>

<template>
  <div class="k-card k-stepper" :class="{ 'k-stepper--compact': compact }">
    <RouterLink class="k-stepper__exit" to="/" title="退出沉浸模式（Esc）">‹</RouterLink>

    <div
      class="k-stepper__steps"
      :style="{ '--step-count': steps.length }"
    >
      <button
        v-for="(step, index) in steps"
        :key="step.name"
        class="k-stepper__step"
        :class="{ 'k-stepper__step--active': current === index, 'k-stepper__step--done': current > index }"
        @click="emit('change', index)"
      >
        <span class="k-stepper__num">{{ index + 1 }}</span>
        <span class="k-stepper__text">
          <b>{{ step.name }}</b>
          <small v-if="!compact">{{ step.sub }}</small>
        </span>
      </button>
      <span
        class="k-stepper__underline"
        :style="{ width: `${100 / steps.length}%`, transform: `translateX(${current * 100}%)` }"
      />
    </div>

    <div class="k-stepper__actions">
      <button class="k-stepper__action" :title="compact ? '展开步骤条' : '折叠步骤条'" @click="emit('toggle-compact')">
        {{ compact ? '▤' : '▥' }}
      </button>
      <button class="k-stepper__action k-stepper__action--lang" :title="`切换语言（当前 ${languageLabel}）`" @click="toggleLanguage">
        {{ languageLabel }}
      </button>
      <button class="k-stepper__action" title="全局设置" @click="emit('open-settings')">⚙</button>
    </div>
  </div>
</template>

<style scoped>
.k-stepper {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 80px;
  padding: 8px 12px;
  border-radius: 10px;
}

.k-stepper--compact { height: 58px; }

.k-stepper__exit {
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  flex: 0 0 auto;
  border: 1px solid var(--k-border);
  border-radius: 8px;
  background: var(--k-card-2);
  color: var(--k-text);
  font-size: 24px;
  line-height: 1;
  text-decoration: none;
}
.k-stepper__exit:hover { border-color: var(--k-accent); color: var(--k-accent); }

.k-stepper__steps {
  position: relative;
  display: grid;
  grid-template-columns: repeat(var(--step-count), minmax(0, 1fr));
  flex: 1;
  min-width: 0;
  height: 62px;
}

.k-stepper--compact .k-stepper__steps { height: 42px; }

.k-stepper__step {
  position: relative;
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  padding: 0 12px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--k-muted);
  cursor: pointer;
  text-align: left;
  transition: background-color 180ms ease, color 180ms ease;
}
.k-stepper__step:not(:last-child)::after {
  content: '›';
  position: absolute;
  right: -5px;
  top: 50%;
  z-index: 2;
  transform: translateY(-50%);
  color: var(--k-muted);
  font-size: 18px;
  line-height: 1;
}
.k-stepper__step:hover { color: var(--k-text); }
.k-stepper__step--active {
  background: var(--k-accent-soft);
  color: var(--k-text);
}
.k-stepper__step--done { color: var(--k-text); }

.k-stepper__num {
  width: 32px;
  height: 32px;
  flex: 0 0 auto;
  border: 1px solid var(--k-border);
  border-radius: 50%;
  display: grid;
  place-items: center;
  color: var(--k-muted);
  font-size: 12px;
  font-weight: 500;
}
.k-stepper__step--active .k-stepper__num {
  background: var(--k-accent);
  border-color: var(--k-accent);
  color: var(--surface-1);
  box-shadow: 0 0 0 4px var(--k-accent-softer, var(--primary-softer));
}
.k-stepper__step--done .k-stepper__num {
  border-color: var(--k-accent);
  color: var(--k-accent);
}

.k-stepper__text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.k-stepper__text b {
  font-size: 14px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.k-stepper__step--active .k-stepper__text b { color: var(--k-accent); }
.k-stepper__text small {
  font-size: 11px;
  color: var(--k-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.k-stepper__underline {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 3px;
  border-radius: 99px;
  background: var(--k-accent);
  box-shadow: 0 0 10px var(--k-accent-border, var(--primary-border));
  transition: transform 240ms ease, width 240ms ease;
  pointer-events: none;
}

.k-stepper__actions { display: flex; gap: 6px; flex: 0 0 auto; }
.k-stepper__action {
  width: 48px;
  height: 48px;
  display: grid;
  place-items: center;
  border: 1px solid var(--k-border);
  border-radius: 8px;
  background: var(--k-card-2);
  color: var(--k-text);
  cursor: pointer;
  font-size: 15px;
}
.k-stepper__action:hover { border-color: var(--k-accent); color: var(--k-accent); }
.k-stepper__action--lang { font-size: 13px; font-weight: 500; }

@media (max-width: 1080px) {
  .k-stepper__step { gap: 6px; padding: 0 6px; }
  .k-stepper__text small { display: none; }
  .k-stepper__action { width: 40px; height: 40px; }
}
</style>
