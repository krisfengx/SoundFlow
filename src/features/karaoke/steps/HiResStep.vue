<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { assetFromPath, karaokeStore } from '@/features/karaoke/store'
import {
  eventMessage,
  eventResults,
  pickAudioFile,
  pickMediaFiles,
  pickOutputFolder,
  revealDirectory,
  startKaraokeTask,
  type KaraokeEvent,
} from '@/features/karaoke/api'
import KaraokeCard from '@/features/karaoke/components/KaraokeCard.vue'
import KaraokeLog from '@/features/karaoke/components/KaraokeLog.vue'
import KaraokeTaskBar from '@/features/karaoke/components/KaraokeTaskBar.vue'

interface MuxResult {
  path: string
  name?: string
}

const outDir = ref('')
const naming = ref('suffix')
const subtitleFile = computed(() => karaokeStore.subtitleVideo)
const vocalFile = computed(() => karaokeStore.vocals)
const instrumentalFiles = computed(() => karaokeStore.instrumental)
const results = ref<MuxResult[]>([])
const running = ref(false)
const percent = ref(0)
const message = ref('')
const dragOver = ref<'subtitle' | 'vocal' | 'instrumental' | null>(null)
let taskHandle: { stop: () => void } | null = null

const nameTemplate = ref('{video_name}_off')

const namingLabel = computed(() => {
  if (naming.value === 'suffix') return '伴奏名 + Hi-Res'
  if (naming.value === 'fixed') return '固定名 off_vocal（多条伴奏回退视频名 + 伴奏名）'
  if (naming.value === 'template') return `模板：${nameTemplate.value.trim() || '{video_name}_off'}`
  if (naming.value === 'video_name') return '字幕视频名 + _off'
  if (naming.value === 'video') return '字幕视频名 + 序号'
  return '沿用字幕视频名'
})

function dirOf(path: string) {
  return path.replace(/[\\/][^\\/]+$/, '')
}
function isAudio(path: string) {
  return /\.(wav|flac|mp3|m4a|aac|ape|alac|ogg|opus)$/i.test(path)
}

async function chooseSubtitle() {
  try {
    const paths = await pickMediaFiles()
    if (paths[0]) {
      karaokeStore.handoff('subtitleVideo', assetFromPath(paths[0]))
      karaokeStore.log(`已选择字幕视频：${paths[0].split(/[\\/]/).pop()}`, 'ok')
    }
  } catch (error) {
    karaokeStore.log(`选择字幕视频失败：${String(error)}`, 'error')
  }
}
async function chooseVocal() {
  try {
    const path = await pickAudioFile()
    if (path) {
      karaokeStore.handoff('vocals', assetFromPath(path))
      karaokeStore.log(`已选择原唱音频：${path.split(/[\\/]/).pop()}`, 'ok')
    }
  } catch (error) {
    karaokeStore.log(`选择原唱音频失败：${String(error)}`, 'error')
  }
}
async function chooseInstrumentals() {
  try {
    const paths = await pickMediaFiles()
    const added = paths.filter(isAudio)
    added.forEach(path => karaokeStore.addInstrumental(assetFromPath(path)))
    if (paths.length && !added.length) karaokeStore.log('所选文件中没有可识别的伴奏音频', 'error')
    else if (added.length) karaokeStore.log(`已添加 ${added.length} 个伴奏音频`, 'ok')
  } catch (error) {
    karaokeStore.log(`选择伴奏音频失败：${String(error)}`, 'error')
  }
}
async function chooseOutDir() {
  try {
    const path = await pickOutputFolder()
    if (path) outDir.value = path
  } catch (error) {
    karaokeStore.log(`选择输出目录失败：${String(error)}`, 'error')
  }
}

function pathsFromDrop(event: DragEvent): string[] {
  const files = Array.from(event.dataTransfer?.files || [])
  return files
    .map(file => (file as File & { path?: string }).path)
    .filter((path): path is string => Boolean(path))
}
function onDrop(kind: 'subtitle' | 'vocal' | 'instrumental', event: DragEvent) {
  dragOver.value = null
  const paths = pathsFromDrop(event)
  if (!paths.length) return
  if (kind === 'subtitle') {
    karaokeStore.handoff('subtitleVideo', assetFromPath(paths[0]))
  } else if (kind === 'vocal') {
    karaokeStore.handoff('vocals', assetFromPath(paths[0]))
  } else {
    paths.filter(isAudio).forEach(path => karaokeStore.addInstrumental(assetFromPath(path)))
  }
  karaokeStore.log(`已通过拖拽添加 ${paths.length} 个文件`, 'ok')
}

function clearFiles() {
  karaokeStore.handoff('subtitleVideo', null)
  karaokeStore.handoff('vocals', null)
  ;[...instrumentalFiles.value].forEach(item => karaokeStore.removeInstrumental(item.path))
  results.value = []
  karaokeStore.log('已清空已选文件')
}
async function openOutput() {
  const path = outDir.value || (results.value[0] ? dirOf(results.value[0].path) : '')
  if (!path) {
    karaokeStore.log('请先设置输出目录')
    return
  }
  try {
    await revealDirectory(path)
  } catch (error) {
    karaokeStore.log(`打开输出目录失败：${String(error)}`, 'error')
  }
}

function handleEvent(ev: KaraokeEvent) {
  const text = eventMessage(ev)
  if (ev.type === 'task_stage') {
    message.value = text || '正在处理…'
    if (text) karaokeStore.log(text)
  } else if (ev.type === 'task_progress') {
    if (text) message.value = text
    const value = Number(ev.payload?.percent ?? 0)
    if (Number.isFinite(value)) percent.value = value
  } else if (ev.type === 'task_done') {
    const fromPath = String(ev.payload?.path ?? '')
    const items: MuxResult[] = fromPath
      ? [{ path: fromPath }]
      : eventResults<MuxResult>(ev).map(item => ({ path: String(item.path ?? ''), name: item.name })).filter(item => item.path)
    results.value = items
    items.forEach(item => karaokeStore.log(`Hi-Res 产物：${item.name || item.path.split(/[\\/]/).pop()}`, 'ok'))
    if (!items.length) karaokeStore.log('Hi-Res 混流完成，但未返回产物路径', 'ok')
    percent.value = 100
    message.value = '生成完成'
    running.value = false
    taskHandle?.stop()
    taskHandle = null
  } else if (ev.type === 'error') {
    karaokeStore.log(text || 'Hi-Res 生成失败', 'error')
    message.value = text || '生成失败'
    running.value = false
  }
}

async function startGenerate() {
  if (running.value) return
  if (!subtitleFile.value || !instrumentalFiles.value.length || !outDir.value) {
    karaokeStore.log('请先选择字幕视频、伴奏音频与输出目录', 'error')
    return
  }
  running.value = true
  percent.value = 0
  message.value = '准备生成…'
  karaokeStore.log(`开始 Hi-Res 混流（${instrumentalFiles.value.length} 条伴奏，${vocalFile.value ? '保留' : '不保留'}视频原声）…`)
  try {
    taskHandle = await startKaraokeTask('hires_mux', {
      video: subtitleFile.value.path,
      onVocal: Boolean(vocalFile.value),
      instrumentals: instrumentalFiles.value.map(item => item.path),
      outDir: outDir.value,
      naming: naming.value,
      nameTemplate: naming.value === 'template' ? nameTemplate.value.trim() : '',
    }, handleEvent)
  } catch (error) {
    running.value = false
    message.value = '生成启动失败'
    karaokeStore.log(`生成启动失败：${String(error)}`, 'error')
  }
}
function cancelGenerate() {
  if (!running.value) return
  taskHandle?.stop()
  taskHandle = null
  running.value = false
  message.value = '已取消生成'
  karaokeStore.log('已取消 Hi-Res 生成')
}
onBeforeUnmount(() => {
  taskHandle?.stop()
  taskHandle = null
})
</script>

<template>
  <div class="hires-step">
    <header class="k-page-head k-page-head--compact">
      <p>把字幕视频拖进下方卡片，再按需载入原唱音频和 / 或伴奏音频。至少提供一条音轨就可以开始生成。</p>
    </header>

    <section class="k-card hires-output">
      <div class="k-row">
        <span class="k-label hires-output__label">输出目录</span>
        <input v-model="outDir" class="k-input k-mono" placeholder="选择输出目录" readonly />
        <button class="k-btn" @click="chooseOutDir">⚙ 设置</button>
      </div>
    </section>

    <div class="hires-grid">
      <section
        class="k-card hire-file"
        :class="{ 'hire-file--ok': subtitleFile, 'hire-file--over': dragOver === 'subtitle' }"
        @click="chooseSubtitle"
        @dragover.prevent="dragOver = 'subtitle'"
        @dragleave="dragOver = null"
        @drop.prevent="onDrop('subtitle', $event)"
      >
        <div class="hire-file__head">
          <span class="hire-file__title">▣ 字幕视频</span>
          <span v-if="subtitleFile" class="hire-check">✓</span>
          <span v-else class="hire-remove" @click.stop="karaokeStore.handoff('subtitleVideo', null)">×</span>
        </div>
        <p class="k-hint">支持 mkv / mp4 / mov / avi<br />这里会决定输出文件名和输出目录。</p>
        <div v-if="subtitleFile" class="hire-path k-mono">{{ subtitleFile.path }}</div>
        <div class="hire-pick">点击选择文件，或直接拖进这个区域</div>
      </section>

      <section
        class="k-card hire-file"
        :class="{ 'hire-file--ok': vocalFile, 'hire-file--over': dragOver === 'vocal' }"
        @click="chooseVocal"
        @dragover.prevent="dragOver = 'vocal'"
        @dragleave="dragOver = null"
        @drop.prevent="onDrop('vocal', $event)"
      >
        <div class="hire-file__head">
          <span class="hire-file__title">♫ 原唱音频</span>
          <span v-if="vocalFile" class="hire-check">✓</span>
          <span v-else class="hire-remove" @click.stop="chooseVocal">+</span>
        </div>
        <p class="k-hint">支持 flac / wav / mp3 / m4a / aac / ape / alac / mkv / mp4<br />选中后混流会保留字幕视频自带原声（onVocal），不填则只输出伴奏。</p>
        <div v-if="vocalFile" class="hire-path k-mono">{{ vocalFile.path }}</div>
        <div class="hire-pick">点击选择文件，或直接拖进这个区域</div>
      </section>

      <section
        class="k-card hire-file"
        :class="{ 'hire-file--ok': instrumentalFiles.length > 0, 'hire-file--over': dragOver === 'instrumental' }"
        @click="chooseInstrumentals"
        @dragover.prevent="dragOver = 'instrumental'"
        @dragleave="dragOver = null"
        @drop.prevent="onDrop('instrumental', $event)"
      >
        <div class="hire-file__head">
          <span class="hire-file__title">♬ 伴奏音频</span>
          <span v-if="instrumentalFiles.length > 0" class="hire-count">1 / {{ instrumentalFiles.length }}</span>
          <span v-else class="hire-remove" @click.stop="chooseInstrumentals">+</span>
          <span v-if="instrumentalFiles.length > 0" class="hire-check">✓</span>
        </div>
        <p class="k-hint">已收入 {{ instrumentalFiles.length }} 个伴奏音频，各自生成一个混流视频。</p>
        <div v-for="item in instrumentalFiles" :key="item.path" class="hire-path hire-path--multi">
          <span class="k-mono">{{ item.path }}</span>
          <button class="hire-remove" title="移除" @click.stop="karaokeStore.removeInstrumental(item.path)">×</button>
        </div>
        <div class="hire-pick">点击选择文件，或直接拖进这个区域</div>
      </section>
    </div>

    <KaraokeLog :lines="karaokeStore.logs" placeholder="运行后将在此显示 FFmpeg 输出与处理进度…" />

    <section v-if="results.length" class="k-card hire-results">
      <div class="k-card__head">
        <span class="k-card__title">生成产物</span>
        <span class="k-card__sub">共 {{ results.length }} 个文件</span>
      </div>
      <div v-for="item in results" :key="item.path" class="hire-result">
        <span class="k-mono">{{ item.name || item.path.split(/[\\/]/).pop() }}</span>
        <span class="k-hint k-mono">{{ item.path }}</span>
        <button class="k-btn" @click="karaokeStore.handoff('subtitleVideo', assetFromPath(item.path)); karaokeStore.log('已将产物回传为字幕视频', 'ok')">回传字幕视频</button>
        <button class="k-btn k-btn--ghost" @click="revealDirectory(dirOf(item.path))">打开目录</button>
      </div>
    </section>

    <section class="k-card hires-actions">
      <div class="k-row k-row--wrap">
        <span class="k-tag" :class="running ? 'k-tag--run' : 'k-tag--ok'">{{ running ? '生成中' : '就绪' }}</span>
        <button class="k-btn k-btn--primary" :disabled="running" @click="startGenerate">▶ 开始生成</button>
        <button class="k-btn" :disabled="!running" @click="cancelGenerate">■ 取消生成</button>
        <button class="k-btn" @click="clearFiles">× 清空已选文件</button>
        <button class="k-btn" @click="openOutput">📁 打开输出目录</button>
        <select v-model="naming" class="k-select hires-naming" title="产物命名">
          <option value="suffix">伴奏名 + Hi-Res</option>
          <option value="fixed">固定名（off_vocal）</option>
          <option value="video_name">字幕视频名 + _off</option>
          <option value="template">自定义模板</option>
          <option value="keep">沿用字幕视频名</option>
          <option value="video">字幕视频名 + 序号</option>
        </select>
        <input
          v-if="naming === 'template'"
          v-model="nameTemplate"
          class="k-input hires-naming-template"
          placeholder="{video_name}_off（支持 {video_name} / {audio_name}）"
        />
        <span class="k-hint">当前：{{ namingLabel }}</span>
      </div>
      <div class="k-progress"><i :style="{ width: `${Math.max(0, Math.min(100, percent))}%` }" /></div>
      <div class="k-row hires-status">
        <span class="k-hint">{{ message || '准备就绪' }}</span>
        <span class="k-hint">{{ Math.round(percent) }}%</span>
      </div>
    </section>
  </div>
</template>

<style scoped>
.hires-step { display: flex; flex-direction: column; gap: 12px; min-width: 0; flex: 1 1 auto; }
.k-page-head--compact p { margin: 0; }
.hires-output { padding: 10px 12px; }
.hires-output__label { flex: 0 0 auto; }
.hires-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; align-items: start; }
.hire-file { display: flex; flex-direction: column; gap: 8px; min-height: 150px; border: 1px dashed var(--k-green); background: var(--k-accent-softer); cursor: pointer; }
.hire-file--ok { border-style: solid; border-color: var(--k-green); background: var(--k-accent-soft); }
.hire-file--over { border-color: var(--k-accent); background: var(--k-accent-soft); }
.hire-file__head { display: flex; align-items: center; gap: 6px; }
.hire-file__title { font-size: 12px; font-weight: 600; }
.hire-check { margin-left: auto; width: 18px; height: 18px; display: grid; place-items: center; border-radius: 50%; background: var(--k-green); color: var(--surface-1); font-size: 11px; font-weight: 700; }
.hire-remove { margin-left: auto; border: 0; background: transparent; color: var(--k-muted); cursor: pointer; font-size: 14px; }
.hire-count { margin-left: auto; padding: 1px 8px; border-radius: 99px; background: var(--k-green); color: var(--surface-1); font-size: 10px; font-weight: 700; }
.hire-file p { margin: 0; }
.hire-path { padding: 6px 7px; border-radius: 4px; background: var(--k-card-2); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hire-path--multi { display: flex; align-items: center; gap: 6px; }
.hire-path--multi .k-mono { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hire-path--multi .hire-remove { margin-left: 0; }
.hire-pick { margin-top: auto; color: var(--k-green); font-size: 10px; }
.hire-results { display: flex; flex-direction: column; gap: 8px; }
.hire-result { display: grid; grid-template-columns: minmax(0, 180px) minmax(0, 1fr) auto auto; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px; background: var(--k-card-2); font-size: 10px; }
.hire-result .k-hint { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hires-actions { display: flex; flex-direction: column; gap: 10px; }
.hires-actions .k-select { width: 150px; }
.hires-status { justify-content: space-between; }
</style>
