<script setup lang="ts">
import { KeepAlive, markRaw, ref } from 'vue'
import KaraokeStepper, { type StepDef } from '@/features/karaoke/components/KaraokeStepper.vue'
import KaraokeSettingsModal from '@/features/karaoke/components/KaraokeSettingsModal.vue'
import KaraokeToasts from '@/features/karaoke/components/KaraokeToasts.vue'
import DownloadStep from '@/features/karaoke/steps/DownloadStep.vue'
import ProcessStep from '@/features/karaoke/steps/ProcessStep.vue'
import LyricsSearchStep from '@/features/karaoke/steps/LyricsSearchStep.vue'
import TimingStep from '@/features/karaoke/steps/TimingStep.vue'
import SubtitleStep from '@/features/karaoke/steps/SubtitleStep.vue'
import HiResStep from '@/features/karaoke/steps/HiResStep.vue'
import { karaokeStore } from '@/features/karaoke/store'
import '@/features/karaoke/karaoke.css'

const steps: StepDef[] = [
  { name: '视频下载', sub: '下载在线视频' },
  { name: '音视频处理', sub: '波形对齐与音频分离' },
  { name: '歌词检索', sub: '搜索并获取歌词' },
  { name: '歌词打轴', sub: '逐字 / 逐句打轴' },
  { name: '字幕视频生成', sub: '渲染字幕样式' },
  { name: 'Hi-Res 混流', sub: '音视频混流导出' },
]

const views = [DownloadStep, ProcessStep, LyricsSearchStep, TimingStep, SubtitleStep, HiResStep].map(markRaw)
const compact = ref(localStorage.getItem('karaoke.stepperCompact') === '1')
const settingsVisible = ref(false)

function toggleCompact() {
  compact.value = !compact.value
  localStorage.setItem('karaoke.stepperCompact', compact.value ? '1' : '0')
}
</script>

<template>
  <div class="karaoke-view-root">
  <div class="karaoke-module">
    <KaraokeStepper
      :steps="steps"
      :current="karaokeStore.step"
      :compact="compact"
      @change="karaokeStore.setStep($event)"
      @toggle-compact="toggleCompact"
      @open-settings="settingsVisible = true"
    />
    <!-- 只缓存歌词检索页：切到打轴再切回时保留搜索结果与预览，其余步骤照常重建。 -->
    <div class="k-step-host">
      <KeepAlive include="LyricsSearchStep">
        <component :is="views[karaokeStore.step]" />
      </KeepAlive>
    </div>
  </div>
  <KaraokeSettingsModal :show="settingsVisible" @update:show="settingsVisible = $event" />
  <KaraokeToasts />
  </div>
</template>

<style scoped>
.karaoke-view-root {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
