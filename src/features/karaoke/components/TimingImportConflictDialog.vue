<script setup lang="ts">
import type { TimingImportChoice } from '@/features/karaoke/engine/timingImport'

defineProps<{ open: boolean; projectName?: string }>()
const emit = defineEmits<{
  choice: [value: TimingImportChoice]
  close: []
}>()
</script>

<template>
  <div v-if="open" class="ti-mask" @click.self="emit('close')">
    <section class="k-card ti-dialog" role="dialog" aria-modal="true" aria-label="打轴模块已有数据">
      <div class="ti-title">打轴模块已有数据</div>
      <p class="ti-desc">
        歌词打轴模块当前已有项目数据，继续导入将影响现有内容。<br />
        请选择处理方式：
      </p>
      <p v-if="projectName" class="ti-project" :title="projectName">当前项目：{{ projectName }}</p>
      <div class="ti-actions">
        <button class="k-btn k-btn--primary" title="先保存当前打轴项目，再新建项目并导入新歌词" @click="emit('choice', 'save')">
          保存后新建项目
        </button>
        <button class="k-btn" title="不保存当前项目，直接用新歌词覆盖" @click="emit('choice', 'overwrite')">
          直接覆盖
        </button>
        <button class="k-btn k-btn--ghost" @click="emit('choice', 'cancel')">取消</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.ti-mask {
  position: fixed;
  inset: 0;
  z-index: 220;
  display: grid;
  place-items: center;
  padding: 20px;
  background: color-mix(in srgb, var(--k-bg) 82%, transparent);
}
.ti-dialog {
  width: min(460px, 100%);
  padding: 18px 20px;
  border: 1px solid var(--k-border-strong);
  box-shadow: var(--k-shadow);
}
.ti-title {
  color: var(--k-text);
  font-size: 15px;
  font-weight: 600;
}
.ti-desc {
  margin: 10px 0 4px;
  color: var(--k-muted);
  font-size: 11px;
  line-height: 1.7;
}
.ti-project {
  margin: 0 0 4px;
  color: var(--k-accent);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ti-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid var(--k-border);
}
</style>
