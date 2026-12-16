<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { KTrack } from '@/features/karaoke/engine/types.ts'
import {
  TIMING_EXPORT_OPTIONS,
  buildTimingExportFileName,
  serializeTiming,
  type TimingExportFormat,
} from '@/features/karaoke/engine/timingExport.ts'

const props = defineProps<{
  open: boolean
  track: KTrack
  songName: string
}>()

const emit = defineEmits<{
  close: []
  exported: [format: TimingExportFormat, filename: string]
}>()

const selected = ref<TimingExportFormat>(TIMING_EXPORT_OPTIONS[0].key)
const dialogEl = ref<HTMLElement | null>(null)
const pendingUrls = new Set<string>()

const option = computed(() => TIMING_EXPORT_OPTIONS.find(item => item.key === selected.value) ?? TIMING_EXPORT_OPTIONS[0])
const filename = computed(() => buildTimingExportFileName(props.songName, option.value.extension))
const content = computed(() => serializeTiming(props.track, selected.value))
const preview = computed(() => {
  const text = content.value
  return text.length > 1200 ? `${text.slice(0, 1200)}\n…（完整内容将写入下载文件）` : text
})

watch(() => props.open, async open => {
  if (!open) return
  await nextTick()
  dialogEl.value?.focus()
})

function releaseUrl(url: string) {
  URL.revokeObjectURL(url)
  pendingUrls.delete(url)
}

/** 浏览器下载：Blob + a.download，文件名使用工程名 + 格式扩展名。 */
function download() {
  const url = URL.createObjectURL(new Blob([content.value], { type: 'text/plain;charset=utf-8' }))
  pendingUrls.add(url)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename.value
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => releaseUrl(url), 1000)
  emit('exported', selected.value, filename.value)
  emit('close')
}

onBeforeUnmount(() => {
  pendingUrls.forEach(url => URL.revokeObjectURL(url))
  pendingUrls.clear()
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="tex-mask" @click.self="emit('close')">
      <section ref="dialogEl" class="tex-dialog" role="dialog" aria-modal="true"
               aria-labelledby="tex-title" tabindex="-1" @keydown.esc="emit('close')">
        <header class="tex-dialog__head">
          <div>
            <b id="tex-title">导出打轴时间轴（13 种格式）</b>
            <div class="tex-dialog__sub">选择格式后下载文本文件；KRA / 增强 LRC 等格式可重新导入继续编辑。</div>
          </div>
          <button class="k-btn k-btn--ghost" title="关闭" @click="emit('close')">✕</button>
        </header>

        <div class="tex-dialog__body">
          <div class="tex-options" role="radiogroup" aria-label="导出格式">
            <button v-for="item in TIMING_EXPORT_OPTIONS" :key="item.key"
                    class="tex-option" :class="{ 'tex-option--active': item.key === selected }"
                    role="radio" :aria-checked="item.key === selected"
                    @click="selected = item.key">
              <span class="tex-option__label">{{ item.label }}</span>
              <span class="tex-option__ext">.{{ item.extension }}</span>
              <span class="tex-option__desc">{{ item.description }}</span>
            </button>
          </div>

          <div class="tex-preview">
            <div class="tex-preview__name">文件名：<code>{{ filename }}</code></div>
            <textarea class="tex-preview__text" :value="preview" readonly aria-label="导出内容预览" />
          </div>
        </div>

        <footer class="tex-dialog__foot">
          <span class="tex-dialog__hint">共 {{ TIMING_EXPORT_OPTIONS.length }} 种格式 · 当前：{{ option.label }}</span>
          <button class="k-btn k-btn--ghost" @click="emit('close')">取消</button>
          <button class="k-btn k-btn--primary" @click="download">下载 {{ option.label }}</button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.tex-mask { position: fixed; inset: 0; z-index: 3000; display: grid; place-items: center; background: var(--k-bg); }
.tex-dialog { width: min(860px, 94vw); max-height: 90vh; display: flex; flex-direction: column; overflow: hidden; border: 1px solid var(--k-border); border-radius: 12px; background: var(--k-card); color: var(--k-text); box-shadow: var(--k-shadow-soft); }
.tex-dialog:focus { outline: none; }
.tex-dialog__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 14px 16px; border-bottom: 1px solid var(--k-border); }
.tex-dialog__head b { color: var(--k-heading); font-size: 14px; }
.tex-dialog__sub, .tex-dialog__hint { color: var(--k-muted); font-size: 11px; line-height: 1.5; }
.tex-dialog__body { display: grid; grid-template-columns: minmax(260px, 1fr) minmax(260px, 1fr); gap: 12px; padding: 14px 16px; min-height: 0; }
.tex-dialog__foot { display: flex; align-items: center; gap: 8px; padding: 10px 16px; border-top: 1px solid var(--k-border); }
.tex-dialog__foot .tex-dialog__hint { margin-right: auto; }
.tex-options { display: grid; gap: 4px; max-height: 52vh; overflow-y: auto; padding-right: 4px; }
.tex-option { display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; text-align: left; padding: 7px 9px; border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card-2); color: var(--k-text); cursor: pointer; }
.tex-option:hover { border-color: var(--k-accent); background: var(--k-accent-soft); }
.tex-option--active { border-color: var(--k-accent); background: var(--k-accent-soft); }
.tex-option__label { font-size: 12px; font-weight: 600; color: var(--k-heading); }
.tex-option__ext { font-size: 10px; color: var(--k-muted); }
.tex-option__desc { grid-column: 1 / -1; font-size: 10px; line-height: 1.4; color: var(--k-muted); }
.tex-preview { display: flex; flex-direction: column; gap: 6px; min-width: 0; min-height: 0; }
.tex-preview__name { font-size: 11px; color: var(--k-muted); word-break: break-all; }
.tex-preview__name code { color: var(--k-text); }
.tex-preview__text { flex: 1; min-height: 220px; resize: none; padding: 8px; border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card-2); color: var(--k-text); font-size: 11px; line-height: 1.5; }
@media (max-width: 720px) { .tex-dialog__body { grid-template-columns: 1fr; } }
</style>
