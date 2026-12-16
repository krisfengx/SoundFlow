<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { open as openDirDialog } from '@tauri-apps/plugin-dialog'
import type { KTrack } from '@/features/karaoke/engine/types.ts'
import {
  TIMING_EXPORT_OPTIONS,
  buildTimingExportFileName,
  serializeTiming,
  type TimingExportFormat,
} from '@/features/karaoke/engine/timingExport.ts'

const props = defineProps<{ track: KTrack; songName: string }>()
const emit = defineEmits<{
  exported: [format: TimingExportFormat, filename: string]
  next: []
}>()

const EXPORT_DIR_KEY = 'soundflow:karaoke:exportDir'
const selected = ref<TimingExportFormat>(TIMING_EXPORT_OPTIONS[0].key)
const outputDir = ref(localStorage.getItem(EXPORT_DIR_KEY) || '')
const baseName = ref(props.songName || '当前歌曲')
const pendingUrls = new Set<string>()

const option = computed(() => TIMING_EXPORT_OPTIONS.find(item => item.key === selected.value) ?? TIMING_EXPORT_OPTIONS[0])
const filename = computed(() => buildTimingExportFileName(baseName.value, option.value.extension))

watch(() => props.songName, value => { if (value) baseName.value = value })

function setOutputDir(value: string) {
  outputDir.value = value
  try { localStorage.setItem(EXPORT_DIR_KEY, value) } catch { /* 隐私模式忽略 */ }
}

async function browseDir() {
  try {
    const chosen = await openDirDialog({ directory: true, multiple: false, title: '选择导出目录' })
    if (typeof chosen === 'string') setOutputDir(chosen)
  } catch {
    // 浏览器预览没有目录对话框，保留手动输入的路径。
  }
}

function releaseUrl(url: string) {
  URL.revokeObjectURL(url)
  pendingUrls.delete(url)
}

function exportFile() {
  const text = serializeTiming(props.track, selected.value)
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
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
}

onBeforeUnmount(() => {
  pendingUrls.forEach(url => URL.revokeObjectURL(url))
  pendingUrls.clear()
})
</script>

<template>
  <div class="tm-export">
    <div class="tm-page-head">
      <h2>导出</h2>
      <p>将项目导出为多种歌词格式</p>
    </div>
    <div class="tm-export__cols">
      <section class="k-card tm-export__card">
        <header class="tm-export__head">选择导出格式</header>
        <div class="tm-export__list" role="radiogroup" aria-label="导出格式">
          <button
            v-for="item in TIMING_EXPORT_OPTIONS"
            :key="item.key"
            class="tm-export__option"
            :class="{ 'tm-export__option--active': item.key === selected }"
            role="radio"
            :aria-checked="item.key === selected"
            :title="item.description"
            @click="selected = item.key"
          >
            {{ item.label }} ({{ item.extension }})
          </button>
        </div>
      </section>

      <section class="k-card tm-export__card">
        <header class="tm-export__head">导出设置</header>
        <div class="tm-export__fields">
          <label>
            <span class="k-label">输出路径</span>
            <span class="tm-export__path">
              <input v-model="outputDir" class="k-input k-mono" placeholder="默认：项目目录" @change="setOutputDir(outputDir)" />
              <button class="k-btn" @click="browseDir">浏览…</button>
            </span>
          </label>
          <label>
            <span class="k-label">文件名（不含扩展名）</span>
            <input v-model="baseName" class="k-input" />
          </label>
          <p class="k-hint">实际文件：{{ filename }}</p>
          <p v-if="selected === 'ttml'" class="k-hint tm-export__beta">TTML 导出仍是 Beta：逐字时间轴可用于字幕平台，但样式和检查点尚未写入 TTML。</p>
        </div>
        <footer class="tm-export__foot">
          <button class="k-btn k-btn--primary" @click="exportFile">⤓ 导出</button>
          <button class="k-btn k-btn--primary" @click="emit('next')">→ 进入下一步</button>
        </footer>
      </section>
    </div>
  </div>
</template>

<style scoped>
.tm-export { display: flex; flex-direction: column; gap: 12px; flex: 1; min-height: 0; }
.tm-page-head h2 { margin: 0; color: var(--k-heading); font-size: 18px; font-weight: 600; }
.tm-page-head p { margin: 4px 0 0; color: var(--k-muted); font-size: 11px; }
.tm-export__cols { display: grid; grid-template-columns: minmax(260px, 1fr) minmax(300px, 1fr); gap: 12px; flex: 1; min-height: 0; align-items: stretch; }
.tm-export__card { display: flex; flex-direction: column; gap: 10px; padding: 14px; min-height: 0; }
.tm-export__head { color: var(--k-heading); font-size: 13px; font-weight: 600; }
.tm-export__list { flex: 1; min-height: 240px; max-height: 62vh; overflow-y: auto; border: 1px solid var(--k-border); border-radius: 6px; padding: 6px; background: var(--k-card-2); }
.tm-export__option { display: block; width: 100%; padding: 8px 10px; border: 0; border-radius: 4px; background: transparent; color: var(--k-text); text-align: left; cursor: pointer; font-size: 12px; }
.tm-export__option:hover { background: var(--k-accent-softer); }
.tm-export__option--active { background: var(--k-accent-soft); color: var(--k-accent); font-weight: 600; }
.tm-export__fields { display: grid; gap: 12px; align-content: start; }
.tm-export__fields label { display: grid; gap: 5px; }
.tm-export__path { display: flex; gap: 6px; }
.tm-export__path input { flex: 1; min-width: 0; }
.tm-export__beta { padding: 6px 8px; border: 1px solid var(--k-warning); border-radius: 5px; background: color-mix(in srgb, var(--k-warning) 12%, transparent); }
.tm-export__foot { display: flex; gap: 8px; margin-top: auto; padding-top: 12px; border-top: 1px solid var(--k-border); }
.tm-export__foot .k-btn { flex: 1; }
@media (max-width: 900px) { .tm-export__cols { grid-template-columns: 1fr; } }
</style>
