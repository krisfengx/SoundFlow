<script setup lang="ts">
import { ref, useSlots } from 'vue'

const props = withDefaults(defineProps<{
  title: string
  sub?: string
  /** 副标题与标题并排（默认上下堆叠）。素材输入的状态徽章用这个。 */
  inlineSub?: boolean
  /** 标题栏可点击折叠；折叠后只显示标题栏。默认关闭以兼容现有调用。 */
  collapsible?: boolean
  defaultCollapsed?: boolean
  /** 隐藏标题左侧的折叠箭头；下载页用右侧独立按钮折叠，与参考项目一致。 */
  hideCaret?: boolean
}>(), {
  inlineSub: false,
  collapsible: false,
  defaultCollapsed: false,
  hideCaret: false,
})

const slots = useSlots()
const collapsed = ref(props.collapsible && props.defaultCollapsed)
const hasActions = () => Boolean(slots.actions)

function toggleCollapsed() {
  if (props.collapsible) collapsed.value = !collapsed.value
}
</script>

<template>
  <section class="k-card" :class="{ 'k-card--collapsed': collapsed }">
    <div
      class="k-card__head"
      :class="{ 'k-card__head--collapsible': collapsible }"
      :role="collapsible ? 'button' : undefined"
      :tabindex="collapsible ? 0 : undefined"
      :aria-expanded="collapsible ? !collapsed : undefined"
      @click="toggleCollapsed"
      @keydown.enter.prevent="toggleCollapsed"
      @keydown.space.prevent="toggleCollapsed"
    >
      <div class="k-card__heading" :class="{ 'k-card__heading--inline': inlineSub }">
        <div class="k-card__title">
          <span v-if="collapsible && !hideCaret" class="k-card__caret" aria-hidden="true">{{ collapsed ? '▸' : '▾' }}</span>
          {{ title }}
        </div>
        <div v-if="sub || slots.sub" class="k-card__sub"><slot name="sub">{{ sub }}</slot></div>
      </div>
      <div v-if="hasActions()" class="k-card__actions" @click.stop><slot name="actions" :collapsed="collapsed" :toggle="toggleCollapsed" /></div>
    </div>
    <div v-if="collapsible" v-show="!collapsed" class="k-card__body"><slot /></div>
    <slot v-else />
  </section>
</template>

<style scoped>
.k-card__heading { min-width: 0; }
.k-card__heading--inline { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }
.k-card__caret { display: inline-block; margin-right: 5px; font-size: 10px; color: var(--k-muted); }
.k-card__actions { display: flex; align-items: center; gap: 6px; margin-left: auto; flex: 0 0 auto; }
.k-card__head--collapsible { cursor: pointer; user-select: none; }
.k-card__head--collapsible:hover .k-card__title { color: var(--k-accent); }
.k-card--collapsed .k-card__head { margin-bottom: 0; }
</style>
