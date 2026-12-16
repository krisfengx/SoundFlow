<script setup lang="ts">
// 「波形对齐设置」弹窗：对齐导出命名模板 + 对齐导出位置。
// 对应参考软件 global_settings/page.py + alignment/settings_fragment.py：
// 命名模板决定导出文件名，导出位置决定另存为窗口的默认目录。
// 这里只做校验与编辑，落盘交给调用方（ProcessStep）。
import { computed, ref, watch } from 'vue'
import { pickOutputFolder } from '../api'
import {
  ALIGN_AUDIO_TEMPLATE_RULE,
  ALIGN_VIDEO_TEMPLATE_RULE,
  validateAlignTemplate,
  validateCustomDir,
  type AlignSettings,
} from '../engine/alignSettings'

const props = defineProps<{
  open: boolean
  initial: AlignSettings
  /** 当前字幕视频所在目录，作为「选择文件夹」的起点。 */
  videoDir?: string
}>()

const emit = defineEmits<{
  close: []
  save: [settings: AlignSettings]
}>()

const videoTemplate = ref(props.initial.videoTemplate)
const audioTemplate = ref(props.initial.audioTemplate)
const outputDirMode = ref<AlignSettings['outputDirMode']>(props.initial.outputDirMode)
const customDir = ref(props.initial.customDir)
const videoError = ref('')
const audioError = ref('')
const dirError = ref('')

const dirReadonly = computed(() => outputDirMode.value !== 'custom')

watch(() => props.open, (open) => {
  if (!open) return
  videoTemplate.value = props.initial.videoTemplate
  audioTemplate.value = props.initial.audioTemplate
  outputDirMode.value = props.initial.outputDirMode
  customDir.value = props.initial.customDir
  videoError.value = ''
  audioError.value = ''
  dirError.value = ''
})

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function chooseDir() {
  if (dirReadonly.value) return
  try {
    const path = await pickOutputFolder()
    if (path) {
      customDir.value = path
      dirError.value = ''
    }
  } catch (error) {
    dirError.value = `选择目录失败：${errText(error)}`
  }
}

function submit() {
  const video = validateAlignTemplate(videoTemplate.value, ALIGN_VIDEO_TEMPLATE_RULE)
  const audio = validateAlignTemplate(audioTemplate.value, ALIGN_AUDIO_TEMPLATE_RULE)
  videoError.value = video.ok ? '' : video.error
  audioError.value = audio.ok ? '' : audio.error
  dirError.value = validateCustomDir(outputDirMode.value, customDir.value)
  if (!video.ok || !audio.ok || dirError.value) return
  emit('save', {
    videoTemplate: video.value,
    audioTemplate: audio.value,
    outputDirMode: outputDirMode.value,
    customDir: outputDirMode.value === 'custom' ? customDir.value.trim() : '',
  })
}
</script>

<template>
  <div v-if="open" class="k-alignset-mask" @click.self="emit('close')" @keydown.esc="emit('close')">
    <div class="k-alignset" role="dialog" aria-modal="true" aria-label="波形对齐设置">
      <header class="k-alignset__head">
        <h3 class="k-alignset__title">波形对齐设置</h3>
        <button class="k-alignset__close" type="button" aria-label="关闭" @click="emit('close')">✕</button>
      </header>

      <div class="k-alignset__body">
        <section class="k-alignset__panel">
          <h4 class="k-alignset__panel-title">对齐导出命名</h4>
          <label class="k-alignset__row">
            <span class="k-alignset__label">对齐后视频模板</span>
            <input v-model="videoTemplate" class="k-input" placeholder="{video_name}_aligned" />
          </label>
          <p v-if="videoError" class="k-alignset__error">{{ videoError }}</p>
          <label class="k-alignset__row">
            <span class="k-alignset__label">对齐后音频模板</span>
            <input v-model="audioTemplate" class="k-input" placeholder="{audio_name}_aligned" />
          </label>
          <p v-if="audioError" class="k-alignset__error">{{ audioError }}</p>
          <p class="k-alignset__hint">
            默认：对齐后视频 {video_name}_aligned.mp4；对齐后音频 {audio_name}_aligned.wav。
          </p>
          <p class="k-alignset__hint">
            视频模板支持 {video_name}；音频模板支持 {audio_name} 和 {video_name}。不用写扩展名。
          </p>
        </section>

        <section class="k-alignset__panel">
          <h4 class="k-alignset__panel-title">对齐导出位置</h4>
          <label class="k-alignset__radio">
            <input v-model="outputDirMode" type="radio" value="source-video" />
            <span>保存在字幕视频所在目录</span>
          </label>
          <label class="k-alignset__radio">
            <input v-model="outputDirMode" type="radio" value="custom" />
            <span>保存在指定目录</span>
          </label>
          <div class="k-alignset__row">
            <span class="k-alignset__label">指定目录</span>
            <div class="k-alignset__dir">
              <input
                v-model="customDir"
                class="k-input"
                :disabled="dirReadonly"
                placeholder="点击选择保存文件夹"
                :title="customDir"
                @click="chooseDir"
              />
              <button class="k-btn" type="button" :disabled="dirReadonly" @click="chooseDir">选择文件夹</button>
            </div>
          </div>
          <p v-if="dirError" class="k-alignset__error">{{ dirError }}</p>
          <p class="k-alignset__hint">导出时会以这里作为另存为窗口的默认目录。</p>
          <p v-if="videoDir" class="k-alignset__hint k-mono">字幕视频目录：{{ videoDir }}</p>
        </section>
      </div>

      <footer class="k-alignset__foot">
        <button class="k-btn k-btn--primary" type="button" @click="submit">保存设置</button>
        <button class="k-btn k-btn--ghost" type="button" @click="emit('close')">关闭</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.k-alignset-mask {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.42);
}
.k-alignset {
  display: flex;
  flex-direction: column;
  width: min(660px, calc(100vw - 32px));
  max-height: calc(100vh - 48px);
  border: 1px solid var(--k-border);
  border-radius: 12px;
  background: var(--k-card);
  color: var(--k-text);
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.32);
  overflow: hidden;
}
.k-alignset__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--k-border);
}
.k-alignset__title { margin: 0; font-size: 15px; font-weight: 600; }
.k-alignset__close {
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--k-muted);
  cursor: pointer;
  font-size: 12px;
}
.k-alignset__close:hover { background: var(--k-card-2); color: var(--k-text); }
.k-alignset__body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px 18px;
  overflow: auto;
}
.k-alignset__panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px;
  border: 1px solid var(--k-border);
  border-radius: 10px;
  background: var(--k-card-2);
}
.k-alignset__panel-title { margin: 0 0 2px; font-size: 13px; font-weight: 600; }
.k-alignset__row {
  display: grid;
  grid-template-columns: 108px minmax(0, 1fr);
  align-items: center;
  gap: 10px;
}
.k-alignset__label { font-size: 11px; color: var(--k-muted); }
.k-alignset__dir { display: flex; gap: 8px; min-width: 0; }
.k-alignset__dir .k-input { flex: 1 1 auto; min-width: 0; }
.k-alignset__radio {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: 118px;
  font-size: 12px;
  cursor: pointer;
}
.k-alignset__radio input { accent-color: var(--k-accent); }
.k-alignset__hint { margin: 0; padding-left: 118px; font-size: 11px; color: var(--k-muted); line-height: 1.6; }
.k-alignset__error { margin: 0; padding-left: 118px; font-size: 11px; color: var(--k-red); line-height: 1.6; }
.k-alignset__foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--k-border);
  background: var(--k-card);
}
</style>
