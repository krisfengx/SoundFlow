<script setup lang="ts">
/**
 * Lyrics library module: runs the upstream 163MusicLyrics desktop app
 * unmodified so the UI and every feature match upstream 1:1. This page owns the
 * launcher, the payload status and the small amount of settings that follow
 * SoundFlow (language, theme, save folder).
 */
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { invoke } from '@tauri-apps/api/core'
import { open as openExternal } from '@tauri-apps/plugin-shell'
import { useMessage } from 'naive-ui'
import { FolderOpenOutline, OpenOutline, PowerOutline, RefreshOutline } from '@vicons/ionicons5'
import { useSettingsStore } from '@/stores/settings'
import { resolveLocaleSetting } from '@/i18n'
import { recordFeatureVisit } from '@/utils/logger'

defineOptions({ name: 'LyricsAppView' })

type LyricsAppStatus = {
  available: boolean
  running: boolean
  pid?: number | null
  exePath?: string | null
  exeSource: string
  version?: string | null
  dataDir: string
  settingsPath: string
  sizeBytes: number
}

const UPSTREAM_URL = 'https://github.com/jitwxs/163MusicLyrics'
const SYNC_OUTPUT_KEY = 'soundflow.lyricsApp.syncOutput'

const { t } = useI18n()
const settings = useSettingsStore()
const message = useMessage()

const status = ref<LyricsAppStatus | null>(null)
const loading = ref(true)
const busy = ref(false)
const syncOutput = ref(localStorage.getItem(SYNC_OUTPUT_KEY) !== 'false')

const sizeText = computed(() => {
  const bytes = status.value?.sizeBytes || 0
  if (!bytes) return '—'
  return `${(bytes / 1024 / 1024).toFixed(0)} MB`
})

const stateLabel = computed(() => {
  if (!status.value) return t('lyricsApp.stateUnknown')
  if (!status.value.available) return t('lyricsApp.stateMissing')
  return status.value.running ? t('lyricsApp.stateRunning') : t('lyricsApp.stateReady')
})

const stateType = computed(() => {
  if (!status.value?.available) return 'error'
  return status.value.running ? 'success' : 'info'
})

async function refresh() {
  loading.value = true
  try {
    status.value = await invoke<LyricsAppStatus>('lyrics_app_status')
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    loading.value = false
  }
}

async function launch() {
  busy.value = true
  try {
    status.value = await invoke<LyricsAppStatus>('lyrics_app_launch', {
      request: {
        locale: resolveLocaleSetting(settings.locale),
        themeMode: settings.themeMode,
        outputDir: settings.outputDir || '',
        syncOutputDir: syncOutput.value,
      },
    })
    message.success(status.value?.running ? t('lyricsApp.launched') : t('lyricsApp.launchFailed'))
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    busy.value = false
  }
}

async function close() {
  busy.value = true
  try {
    status.value = await invoke<LyricsAppStatus>('lyrics_app_close')
    message.success(t('lyricsApp.closed'))
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    busy.value = false
  }
}

async function revealDataDir() {
  const path = status.value?.dataDir
  if (!path) return
  try {
    await invoke('reveal_path', { path })
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  }
}

function toggleSync(value: boolean) {
  syncOutput.value = value
  localStorage.setItem(SYNC_OUTPUT_KEY, value ? 'true' : 'false')
}

function openUpstream() {
  void openExternal(UPSTREAM_URL)
}

onMounted(() => {
  recordFeatureVisit('lyrics-app')
  void refresh()
})
</script>

<template>
  <div class="page lyrics-app-page">
    <div class="page-header-compact">
      <div>
        <h1>{{ t('lyricsApp.title') }}</h1>
        <p>{{ t('lyricsApp.subtitle') }}</p>
      </div>
      <div class="lyrics-app-actions">
        <n-tag size="small" round :bordered="false" :type="stateType">{{ stateLabel }}</n-tag>
        <n-button size="small" secondary :loading="loading" @click="refresh">
          <template #icon><n-icon :component="RefreshOutline" /></template>
        </n-button>
      </div>
    </div>

    <n-spin :show="loading">
      <div class="lyrics-app-grid">
        <n-card size="small" :title="t('lyricsApp.appCard')">
          <dl class="lyrics-app-facts">
            <div><dt>{{ t('lyricsApp.version') }}</dt><dd>{{ status?.version ? `v${status.version}` : '—' }}</dd></div>
            <div><dt>{{ t('lyricsApp.size') }}</dt><dd>{{ sizeText }}</dd></div>
            <div><dt>{{ t('lyricsApp.source') }}</dt><dd>{{ status?.exeSource || '—' }}</dd></div>
            <div><dt>{{ t('lyricsApp.pid') }}</dt><dd>{{ status?.pid ?? '—' }}</dd></div>
          </dl>
          <p class="lyrics-app-path" :title="status?.exePath || ''">{{ status?.exePath || t('lyricsApp.exeMissing') }}</p>
          <p v-if="status && !status.available" class="lyrics-app-hint">{{ t('lyricsApp.exeMissingHint') }}</p>
          <div class="lyrics-app-buttons">
            <n-button type="primary" :loading="busy" :disabled="!status?.available" @click="launch">
              <template #icon><n-icon :component="OpenOutline" /></template>
              {{ status?.running ? t('lyricsApp.focus') : t('lyricsApp.open') }}
            </n-button>
            <n-button secondary :loading="busy" :disabled="!status?.running" @click="close">
              <template #icon><n-icon :component="PowerOutline" /></template>
              {{ t('lyricsApp.close') }}
            </n-button>
          </div>
        </n-card>

        <n-card size="small" :title="t('lyricsApp.dataCard')">
          <p class="lyrics-app-hint">{{ t('lyricsApp.dataHint') }}</p>
          <dl class="lyrics-app-facts">
            <div><dt>{{ t('lyricsApp.dataDir') }}</dt><dd class="lyrics-app-path">{{ status?.dataDir || '—' }}</dd></div>
            <div><dt>{{ t('lyricsApp.settingsFile') }}</dt><dd class="lyrics-app-path">{{ status?.settingsPath || '—' }}</dd></div>
          </dl>
          <div class="lyrics-app-buttons">
            <n-button secondary :disabled="!status?.dataDir" @click="revealDataDir">
              <template #icon><n-icon :component="FolderOpenOutline" /></template>
              {{ t('lyricsApp.reveal') }}
            </n-button>
          </div>
        </n-card>

        <n-card size="small" :title="t('lyricsApp.syncCard')">
          <p class="lyrics-app-hint">{{ t('lyricsApp.syncHint') }}</p>
          <ul class="lyrics-app-sync">
            <li>{{ t('lyricsApp.syncLanguage') }}</li>
            <li>{{ t('lyricsApp.syncTheme') }}</li>
          </ul>
          <label class="lyrics-app-toggle">
            <n-switch :value="syncOutput" size="small" @update:value="toggleSync" />
            <span>{{ t('lyricsApp.syncOutput') }}</span>
          </label>
        </n-card>

        <n-card size="small" :title="t('lyricsApp.aboutCard')">
          <p class="lyrics-app-hint">{{ t('lyricsApp.aboutBody') }}</p>
          <div class="lyrics-app-buttons">
            <n-button quaternary @click="openUpstream">{{ t('lyricsApp.openUpstream') }}</n-button>
          </div>
        </n-card>
      </div>
    </n-spin>
  </div>
</template>

<style scoped>
.lyrics-app-page {
  padding-bottom: 24px;
}

.lyrics-app-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.lyrics-app-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 14px;
  align-items: start;
}

.lyrics-app-facts {
  margin: 0 0 8px;
  display: grid;
  gap: 6px;
}

.lyrics-app-facts > div {
  display: grid;
  grid-template-columns: 96px 1fr;
  gap: 10px;
  align-items: baseline;
}

.lyrics-app-facts dt {
  color: var(--on-surface-muted);
  font-size: 12px;
}

.lyrics-app-facts dd {
  margin: 0;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lyrics-app-path {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--on-surface-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lyrics-app-hint {
  margin: 0 0 10px;
  color: var(--on-surface-muted);
  font-size: 12.5px;
  line-height: 1.6;
}

.lyrics-app-buttons {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 10px;
}

.lyrics-app-sync {
  margin: 0 0 10px;
  padding-left: 18px;
  color: var(--on-surface);
  font-size: 12.5px;
  line-height: 1.7;
}

.lyrics-app-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--on-surface-muted);
}
</style>
