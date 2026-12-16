<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  parseProjectFile,
  type KaraokeProjectFormat,
  type ParsedProjectImport,
} from '@/features/karaoke/engine/project'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{
  close: []
  imported: [result: ParsedProjectImport]
}>()

const fileName = ref('')
const error = ref('')
const result = ref<ParsedProjectImport | null>(null)
const busy = ref(false)

const formatLabels: Record<KaraokeProjectFormat, string> = {
  yurika: 'SoundFlow 原生工程',
  sug: 'SUG JSON 兼容壳',
  lrc: 'Nicokara 逐字 LRC',
  n3proj: 'N3 基础解析',
}

const summary = computed(() => {
  const project = result.value?.project
  if (!project) return null
  const chars = project.track.lines.reduce((total, line) => total + line.chars.length, 0)
  return {
    name: project.name,
    lines: project.track.lines.length,
    chars,
    roles: project.track.roles.length,
    fps: project.timeline.fps,
  }
})

function reset(): void {
  fileName.value = ''
  error.value = ''
  result.value = null
  busy.value = false
}

function close(): void {
  reset()
  emit('close')
}

async function onFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  fileName.value = file.name
  error.value = ''
  result.value = null
  busy.value = true
  try {
    const text = await file.text()
    result.value = parseProjectFile(file.name, text)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    busy.value = false
  }
}

function confirm(): void {
  if (!result.value) return
  emit('imported', result.value)
  close()
}
</script>

<template>
  <div v-if="props.open" class="import-overlay" @click.self="close">
    <section class="k-card import-dialog" role="dialog" aria-modal="true" aria-label="打开工程">
      <header class="import-head">
        <div>
          <div class="k-card__title">打开工程</div>
          <div class="k-card__sub">支持 .yurika / .sug / .lrc / .n3proj，解析结果先预览再写入字幕工程</div>
        </div>
        <button class="k-btn k-btn--ghost" title="关闭" @click="close">×</button>
      </header>

      <div class="import-body">
        <label class="import-picker">
          <span class="k-label">工程文件</span>
          <input
            class="k-input"
            type="file"
            accept=".yurika,.sug,.lrc,.n3proj,.json,.txt"
            @change="onFileChange"
          />
        </label>

        <p v-if="busy" class="k-hint">正在解析…</p>
        <p v-if="error" class="import-error">{{ error }}</p>

        <template v-if="result && summary">
          <div class="import-format">
            <span class="k-tag k-tag--run">{{ formatLabels[result.format] }}</span>
            <span class="k-mono">{{ fileName }}</span>
          </div>
          <dl class="import-summary">
            <div><dt>工程名</dt><dd>{{ summary.name }}</dd></div>
            <div><dt>行数</dt><dd class="k-mono">{{ summary.lines }}</dd></div>
            <div><dt>逐字</dt><dd class="k-mono">{{ summary.chars }}</dd></div>
            <div><dt>角色</dt><dd class="k-mono">{{ summary.roles }}</dd></div>
            <div><dt>帧率</dt><dd class="k-mono">{{ summary.fps }}</dd></div>
          </dl>
          <div v-if="result.warnings.length" class="import-warnings">
            <div class="k-label">解析提示</div>
            <ul>
              <li v-for="(warning, index) in result.warnings" :key="index">{{ warning }}</li>
            </ul>
          </div>
          <p class="k-hint">导入会保留当前已分配的逐字角色；样式、背景与时间轴将切换为工程内容。</p>
        </template>
      </div>

      <footer class="import-foot">
        <button class="k-btn k-btn--ghost" @click="close">取消</button>
        <button class="k-btn k-btn--primary" :disabled="!result" @click="confirm">导入到字幕工程</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.import-overlay {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: grid;
  place-items: center;
  padding: 20px;
  background: color-mix(in srgb, var(--k-bg) 88%, transparent);
}
.import-dialog {
  width: min(560px, 100%);
  max-height: min(760px, 92vh);
  overflow: auto;
  padding: 14px 16px;
  border: 1px solid var(--k-border-strong);
  box-shadow: var(--k-shadow);
}
.import-head,
.import-foot {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.import-foot {
  justify-content: flex-end;
  margin-top: 14px;
  padding-top: 10px;
  border-top: 1px solid var(--k-border);
}
.import-body {
  display: grid;
  gap: 10px;
  margin-top: 12px;
}
.import-picker {
  display: grid;
  gap: 5px;
}
.import-picker input {
  width: 100%;
  color: var(--k-text);
}
.import-error {
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--k-red);
  border-radius: 6px;
  color: var(--k-red);
  font-size: 11px;
}
.import-format {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 11px;
}
.import-summary {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(86px, 1fr));
  gap: 8px;
  margin: 0;
}
.import-summary div {
  padding: 7px 8px;
  border: 1px solid var(--k-border);
  border-radius: 6px;
  background: var(--k-card-2);
}
.import-summary dt {
  color: var(--k-muted);
  font-size: 9px;
}
.import-summary dd {
  margin: 3px 0 0;
  color: var(--k-heading);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.import-warnings {
  padding: 8px 10px;
  border: 1px solid var(--k-warning);
  border-radius: 6px;
  background: var(--k-card-2);
}
.import-warnings ul {
  margin: 5px 0 0;
  padding-left: 18px;
  color: var(--k-warning);
  font-size: 11px;
}
</style>
