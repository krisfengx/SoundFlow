<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { darkTheme } from 'naive-ui'
import { useSettingsStore, type UpdateChannel } from '@/stores/settings'
import { useAppStore } from '@/stores/app'
import { pickOutputFolder, startKaraokeTask } from '@/features/karaoke/api'
import {
  KARAOKE_FFMPEG_DIR_KEY,
  LEGACY_SUG_DESTINATION,
  UPDATE_SOURCE_KEYS,
  normalizeCheckIntervalHours,
  normalizeKaraokeProxyMode,
  normalizeUpdateSourceOrder,
  readKaraokeLocalSettings,
  readStoredString,
  toBackendProxyMode,
  writeKaraokeLocalSettings,
  writeStoredString,
  type KaraokeProxyMode,
} from '@/features/karaoke/engine/exportOptions'
import { createLogger } from '@/utils/logger'
import { isTauriRuntime } from '@/utils/appStore'
import type { ThemeMode, ThemeAccent } from '@/utils/theme'
import type { LocaleSetting } from '@/i18n'

const settingsLog = createLogger('ui.karaoke.settings')
const props = defineProps<{ show: boolean }>()
const emit = defineEmits<{ 'update:show': [value: boolean]; saved: [] }>()

const settings = useSettingsStore()
const app = useAppStore()
const tab = ref<'tools' | 'interface' | 'network' | 'about'>('tools')
const autoUpdate = ref(true)
const checkIntervalHours = ref(24)
const updateSources = ref<string[]>([...UPDATE_SOURCE_KEYS])
const ffmpegMessage = ref('')
const aboutMessage = ref('')
const sugMessage = ref('')
const sugImporting = ref(false)

const draft = reactive({
  defaultFormat: 'flac',
  outputDir: '',
  maxConcurrentSeparations: 2,
  themeMode: 'system' as ThemeMode,
  themeAccent: 'blue' as ThemeAccent,
  locale: 'system' as LocaleSetting,
  animationsEnabled: true,
  scaleFactor: 1,
  proxyMode: 'system' as KaraokeProxyMode,
  proxyUrl: '',
  proxyBypass: '',
  updateChannel: 'stable' as UpdateChannel,
  ffmpegDir: '',
  legacySugDir: '',
})

const tabs: Array<{ key: typeof tab.value; label: string }> = [
  { key: 'tools', label: '工具' },
  { key: 'interface', label: '界面' },
  { key: 'network', label: '网络与更新' },
  { key: 'about', label: '关于' },
]

const sourceLabels: Record<string, string> = {
  github: 'GitHub',
  'ghproxy-1': 'ghproxy 镜像 1',
  'ghproxy-2': 'ghproxy 镜像 2',
  'ghproxy-3': 'ghproxy 镜像 3',
  modelscope: 'ModelScope',
}

const detectedProxy = ref<{ url: string; source: string; message: string } | null>(null)
const proxyDetecting = ref(false)

const effectiveProxy = computed(() => {
  if (draft.proxyMode === 'none') return '直连（不使用代理）'
  if (draft.proxyMode === 'custom') return draft.proxyUrl.trim() || '未配置代理地址'
  if (draft.proxyMode === 'auto') {
    if (detectedProxy.value?.url) return `${detectedProxy.value.message}（${detectedProxy.value.source}）`
    return '自动探测（系统代理 → 本地端口扫描 → 直连）'
  }
  return '跟随系统代理'
})

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function loadDraft() {
  draft.defaultFormat = settings.defaultFormat || 'flac'
  draft.outputDir = settings.outputDir || ''
  draft.maxConcurrentSeparations = settings.maxConcurrentSeparations || 2
  draft.themeMode = settings.themeMode
  draft.themeAccent = settings.themeAccent
  draft.locale = settings.locale
  draft.animationsEnabled = settings.animationsEnabled
  draft.scaleFactor = settings.scaleFactor || 1
  draft.proxyUrl = settings.proxyUrl || ''
  draft.proxyBypass = settings.proxyBypass || ''
  draft.updateChannel = settings.updateChannel || 'stable'

  const local = readKaraokeLocalSettings()
  autoUpdate.value = local.autoUpdate !== false
  checkIntervalHours.value = normalizeCheckIntervalHours(local.checkIntervalHours ?? local.checkInterval)
  draft.proxyMode = normalizeKaraokeProxyMode(local.proxyMode ?? settings.proxyMode)
  updateSources.value = normalizeUpdateSourceOrder(local.updateSources)
  draft.ffmpegDir = readStoredString(KARAOKE_FFMPEG_DIR_KEY) || local.ffmpegDir || ''
  draft.legacySugDir = local.legacySugDir || ''
  ffmpegMessage.value = draft.ffmpegDir ? '' : '留空则沿用 PATH 中的 ffmpeg/ffprobe。'
  aboutMessage.value = ''
  sugMessage.value = ''
}

function close() {
  emit('update:show', false)
}

function syncFfmpegDir(path: string) {
  if (!isTauriRuntime() || !path) return
  void startKaraokeTask('set_tool_paths', { ffmpegDir: path }, (ev) => {
    if (ev.type === 'error') settingsLog.warn('同步 FFmpeg 目录到后台失败', String(ev.payload?.message || ''))
  }).then(task => task.stop()).catch(error => settingsLog.warn('同步 FFmpeg 目录到后台失败', error))
}

function save() {
  settings.defaultFormat = draft.defaultFormat
  settings.outputDir = draft.outputDir
  settings.maxConcurrentSeparations = Number(draft.maxConcurrentSeparations) || 2
  settings.themeMode = draft.themeMode
  settings.themeAccent = draft.themeAccent
  settings.locale = draft.locale
  settings.animationsEnabled = draft.animationsEnabled
  settings.scaleFactor = Number(draft.scaleFactor) || 1
  // 后端只有 system/none/custom 三档；auto 暂时映射为 system，等待探测能力落盘。
  settings.proxyMode = toBackendProxyMode(draft.proxyMode)
  settings.proxyUrl = draft.proxyUrl.trim()
  settings.proxyBypass = draft.proxyBypass.trim()
  settings.updateChannel = draft.updateChannel

  const ffmpegDir = draft.ffmpegDir.trim()
  const nameTemplate = readKaraokeLocalSettings().nameTemplate || ''
  writeKaraokeLocalSettings({
    autoUpdate: autoUpdate.value,
    checkIntervalHours: checkIntervalHours.value,
    proxyMode: draft.proxyMode,
    proxyUrl: settings.proxyUrl,
    proxyBypass: settings.proxyBypass,
    updateSources: updateSources.value,
    ffmpegDir,
    legacySugDir: draft.legacySugDir.trim(),
    ...(nameTemplate ? { nameTemplate } : {}),
  })
  writeStoredString(KARAOKE_FFMPEG_DIR_KEY, ffmpegDir)
  syncFfmpegDir(ffmpegDir)
  emit('saved')
  close()
}

async function pickFfmpegDir() {
  try {
    const path = await pickOutputFolder()
    if (path) {
      draft.ffmpegDir = path
      ffmpegMessage.value = '保存后同步给后台；留空则回退 PATH。'
    }
  } catch (error) {
    ffmpegMessage.value = `选择 FFmpeg 目录失败：${errText(error)}`
    settingsLog.warn('选择 FFmpeg 目录失败', error)
  }
}

async function openLogsDir() {
  const path = settings.logsDir || 'logs'
  if (!isTauriRuntime()) {
    aboutMessage.value = `浏览器环境无法打开日志目录：${path}`
    settingsLog.info(aboutMessage.value)
    return
  }
  try {
    await invoke('open_path', { path })
    aboutMessage.value = `已打开日志目录：${path}`
  } catch (error) {
    settingsLog.warn('打开日志目录失败', error)
    try {
      await invoke('reveal_directory', { path })
      aboutMessage.value = `已打开日志目录：${path}`
    } catch (fallbackError) {
      aboutMessage.value = `打开日志目录失败：${errText(fallbackError)}`
      settingsLog.warn('reveal_directory 打开日志目录也失败', fallbackError)
    }
  }
}

async function pickLegacySugDir() {
  try {
    const path = await pickOutputFolder()
    if (path) draft.legacySugDir = path
  } catch (error) {
    sugMessage.value = `选择旧 SUG 目录失败：${errText(error)}`
    settingsLog.warn('选择旧 SUG 目录失败', error)
  }
}

async function importLegacySug() {
  const sourceDir = draft.legacySugDir.trim()
  if (!sourceDir) {
    sugMessage.value = '请先选择旧 SUG 数据目录'
    return
  }
  if (!isTauriRuntime()) {
    writeKaraokeLocalSettings({ legacySugDir: sourceDir })
    sugMessage.value = '浏览器环境仅记录目录，未复制文件；兼容导入需在桌面端执行。'
    settingsLog.info(sugMessage.value)
    return
  }
  const finish = (message: string) => {
    sugImporting.value = false
    sugMessage.value = message
    settingsLog.info(message)
  }
  sugImporting.value = true
  let finished = false
  let task: { stop: () => void } | null = null
  try {
    task = await startKaraokeTask('legacy_sug_import', {
      sourceDir,
      destinationDir: LEGACY_SUG_DESTINATION,
    }, (ev) => {
      if (finished) return
      if (ev.type === 'task_done') {
        finished = true
        const raw = Number(ev.payload?.importedCount ?? ev.payload?.count ?? 0)
        const count = Number.isFinite(raw) ? raw : 0
        finish(`兼容导入 ${count} 个文件到 ${LEGACY_SUG_DESTINATION}；不覆盖现有配置。`)
        task?.stop()
      } else if (ev.type === 'error') {
        finished = true
        const detail = String(ev.payload?.message || ev.payload?.error || '后台未提供 legacy_sug_import action')
        finish(`导入失败：${detail}`)
        task?.stop()
      }
    })
    if (finished) task.stop()
  } catch (error) {
    finish(`导入失败：${errText(error)}`)
  }
}

function moveSource(index: number, delta: number) {
  const target = index + delta
  if (target < 0 || target >= updateSources.value.length) return
  const next = [...updateSources.value]
  const [item] = next.splice(index, 1)
  if (!item) return
  next.splice(target, 0, item)
  updateSources.value = next
}

async function detectProxy() {
  if (proxyDetecting.value || !isTauriRuntime()) {
    if (!isTauriRuntime()) aboutMessage.value = '浏览器环境无法探测系统代理，请在桌面端使用。'
    return
  }
  proxyDetecting.value = true
  let finished = false
  try {
    const task = await startKaraokeTask('proxy_detect', {
      mode: draft.proxyMode, proxyUrl: draft.proxyUrl.trim(),
    }, (ev) => {
      if (finished) return
      if (ev.type === 'task_done') {
        finished = true
        const url = String(ev.payload?.url || '')
        detectedProxy.value = {
          url,
          source: String(ev.payload?.source || ''),
          message: String(ev.payload?.message || (url ? `已探测到代理：${url}` : '未探测到代理')),
        }
        proxyDetecting.value = false
        task.stop()
      } else if (ev.type === 'error') {
        finished = true
        detectedProxy.value = null
        aboutMessage.value = `代理探测失败：${String(ev.payload?.message || '')}`
        proxyDetecting.value = false
        task.stop()
      }
    })
    if (finished) task.stop()
  } catch (error) {
    proxyDetecting.value = false
    aboutMessage.value = `代理探测失败：${errText(error)}`
  }
}

function probeUpdateSources() {
  if (!isTauriRuntime()) return
  void startKaraokeTask('update_sources_probe', { sources: updateSources.value }, (ev) => {
    if (ev.type !== 'task_done') return
    const list = Array.isArray(ev.payload?.sources) ? ev.payload.sources.map(String) : []
    if (list.length) updateSources.value = normalizeUpdateSourceOrder(list)
  }).then(task => task.stop()).catch(error => settingsLog.warn('更新源排序同步失败', error))
}

watch(() => props.show, show => { if (show) loadDraft() }, { immediate: true })
</script>

<template>
  <n-config-provider :theme="darkTheme">
  <n-modal
    :show="show"
    preset="card"
    title="全局设置"
    class="k-settings-modal"
    :bordered="false"
    :mask-closable="true"
    :style="{ width: 'min(720px, calc(100vw - 32px))' }"
    @update:show="emit('update:show', $event)"
  >
    <template #header-extra>
      <div class="k-settings__head-actions">
        <button class="k-btn k-btn--primary" @click="save">保存设置</button>
        <button class="k-btn k-btn--ghost" @click="close">关闭</button>
      </div>
    </template>

    <div class="k-settings">
      <div class="k-settings__tabs">
        <button
          v-for="item in tabs"
          :key="item.key"
          class="k-settings__tab"
          :class="{ 'k-settings__tab--active': tab === item.key }"
          @click="tab = item.key"
        >{{ item.label }}</button>
      </div>

      <div v-if="tab === 'tools'" class="k-settings__body">
        <label class="k-settings__field">
          <span>默认音频格式</span>
          <select v-model="draft.defaultFormat" class="k-select">
            <option value="flac">FLAC（无损）</option>
            <option value="wav">WAV（无损）</option>
            <option value="mp3">MP3</option>
          </select>
        </label>
        <label class="k-settings__field">
          <span>默认输出目录</span>
          <input v-model="draft.outputDir" class="k-input" placeholder="留空则使用应用默认目录" />
        </label>
        <label class="k-settings__field">
          <span>并行分离任务数</span>
          <input v-model.number="draft.maxConcurrentSeparations" class="k-input" type="number" min="1" max="8" />
        </label>
        <label class="k-settings__field">
          <span>FFmpeg 目录</span>
          <div class="k-row k-row--wrap">
            <input v-model="draft.ffmpegDir" class="k-input" placeholder="留空则使用 PATH 中的 ffmpeg/ffprobe" />
            <button class="k-btn" @click="pickFfmpegDir">浏览</button>
          </div>
        </label>
        <div class="k-hint">保存后写入 soundflow:karaoke:ffmpegDir，并同步到后台工具路径；worker 解析 ffmpeg/ffprobe 时优先使用此目录。</div>
        <div v-if="ffmpegMessage" class="k-hint">{{ ffmpegMessage }}</div>
        <hr />
        <label class="k-settings__field">
          <span>导入旧 SUG 数据目录</span>
          <div class="k-row k-row--wrap">
            <input v-model="draft.legacySugDir" class="k-input" placeholder="StrangeUtaGame 的配置目录" />
            <button class="k-btn" :disabled="sugImporting" @click="pickLegacySugDir">浏览</button>
            <button class="k-btn k-btn--primary" :disabled="sugImporting" @click="importLegacySug">
              {{ sugImporting ? '导入中…' : '导入' }}
            </button>
          </div>
        </label>
        <div class="k-hint">兼容导入：复制到 {{ LEGACY_SUG_DESTINATION }}，只处理 JSON/文本配置，不覆盖现有配置。</div>
        <div v-if="sugMessage" class="k-hint">{{ sugMessage }}</div>
        <p class="k-hint">工具设置会写入 SoundFlow 现有设置存储；工作台无需重启即可生效。</p>
      </div>

      <div v-else-if="tab === 'interface'" class="k-settings__body">
        <label class="k-settings__field">
          <span>主题模式</span>
          <select v-model="draft.themeMode" class="k-select">
            <option value="system">跟随系统</option>
            <option value="dark">深色</option>
            <option value="light">浅色</option>
          </select>
        </label>
        <label class="k-settings__field">
          <span>主题强调色</span>
          <select v-model="draft.themeAccent" class="k-select">
            <option value="blue">蓝色</option>
            <option value="pink">粉色</option>
            <option value="sky">天青</option>
            <option value="teal">青绿</option>
          </select>
        </label>
        <label class="k-settings__field">
          <span>界面语言</span>
          <select v-model="draft.locale" class="k-select">
            <option value="system">跟随系统</option>
            <option value="zh-CN">简体中文</option>
            <option value="en">English</option>
          </select>
        </label>
        <label class="k-settings__field">
          <span>界面缩放</span>
          <input v-model.number="draft.scaleFactor" class="k-input" type="number" min="0.8" max="1.5" step="0.05" />
        </label>
        <label class="k-check"><input v-model="draft.animationsEnabled" type="checkbox" /> 启用界面动画</label>
      </div>

      <div v-else-if="tab === 'network'" class="k-settings__body">
        <label class="k-settings__field">
          <span>代理模式</span>
          <select v-model="draft.proxyMode" class="k-select">
            <option value="system">跟随系统</option>
            <option value="auto">自动探测</option>
            <option value="custom">手动代理</option>
            <option value="none">不使用代理</option>
          </select>
        </label>
        <label class="k-settings__field">
          <span>手动代理地址</span>
          <input v-model="draft.proxyUrl" class="k-input" :disabled="draft.proxyMode !== 'custom'" placeholder="http://127.0.0.1:7890" />
        </label>
        <label class="k-settings__field">
          <span>代理绕过地址</span>
          <input v-model="draft.proxyBypass" class="k-input" :disabled="draft.proxyMode !== 'custom'" placeholder="localhost,127.0.0.1" />
        </label>
        <div class="k-settings__effective">当前生效代理：{{ effectiveProxy }}</div>
        <button class="k-btn" :disabled="proxyDetecting" @click="detectProxy">
          {{ proxyDetecting ? '探测中…' : '探测代理' }}
        </button>
        <div class="k-hint">自动探测：先读系统代理，再扫描本机常见端口（Clash / v2ray 等），都不通则直连。</div>
        <label class="k-check"><input v-model="autoUpdate" type="checkbox" /> 启动时检查更新</label>
        <label class="k-settings__field">
          <span>检查间隔（小时，0 表示不检查）</span>
          <input v-model.number="checkIntervalHours" class="k-input" type="number" min="0" max="8760" step="1" />
        </label>
        <div class="k-hint">更新源优先级（保存时同步给后台，第一项为主下载源）：</div>
        <div class="k-row k-row--wrap">
          <div v-for="(source, index) in updateSources" :key="source" class="k-row k-row--wrap">
            <span class="k-tag">{{ index + 1 }}. {{ sourceLabels[source] || source }}</span>
            <button class="k-btn k-btn--ghost" :disabled="index === 0" @click="moveSource(index, -1)">↑</button>
            <button class="k-btn k-btn--ghost" :disabled="index === updateSources.length - 1" @click="moveSource(index, 1)">↓</button>
          </div>
        </div>
        <button class="k-btn k-btn--ghost" @click="probeUpdateSources">同步排序到后台</button>
      </div>

      <div v-else class="k-settings__body">
        <div class="k-settings__about">
          <strong>SoundFlow · 工作台</strong>
          <span>版本 {{ app.buildInfoVersion || '本地开发版' }}</span>
          <span>六步完成视频下载、波形对齐、歌词检索、逐字打轴、字幕渲染与 Hi-Res 混流。</span>
        </div>
        <button class="k-btn" @click="openLogsDir">打开日志目录</button>
        <div v-if="aboutMessage" class="k-hint">{{ aboutMessage }}</div>
      </div>
    </div>
  </n-modal>
  </n-config-provider>
</template>
