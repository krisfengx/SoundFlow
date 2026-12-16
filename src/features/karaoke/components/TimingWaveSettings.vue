<script setup lang="ts">
// 波形高级设置：显示模式、公共设置、网格与节拍、时间标签、声谱参数。
// 纯展示组件：状态由父组件持有并持久化，这里只做双向绑定。
import { ref } from 'vue'
import type { WaveSettings } from '../engine/waveSettings.ts'

const props = defineProps<{ open: boolean; settings: WaveSettings }>()
const emit = defineEmits<{
  close: []
  patch: [patch: Partial<WaveSettings>]
  reset: []
}>()

type TabKey = 'common' | 'grid' | 'tags' | 'spectrum'
const activeTab = ref<TabKey>('common')
const tabs: Array<{ key: TabKey; label: string }> = [
  { key: 'common', label: '公共设置' },
  { key: 'grid', label: '网格与节拍' },
  { key: 'tags', label: '时间标签' },
  { key: 'spectrum', label: '声谱参数' },
]

const displayModes: Array<{ value: WaveSettings['displayMode']; label: string; hint: string }> = [
  { value: 'waveform', label: '波形图', hint: '波形图适合观察整体响度' },
  { value: 'spectrum', label: '声谱图', hint: '声谱图适合定位音高' },
  { value: 'both', label: '双语模式', hint: '双语模式上下并排显示两者' },
]

function patch(next: Partial<WaveSettings>) {
  emit('patch', next)
}
</script>

<template>
  <div v-if="props.open" class="kw-mask" @click.self="emit('close')">
    <div class="kw-modal">
      <header class="kw-head">
        <b>波形高级设置</b>
        <button class="kw-x" title="关闭" @click="emit('close')">×</button>
      </header>

      <section class="kw-section">
        <div class="kw-seg">
          <button
            v-for="mode in displayModes"
            :key="mode.value"
            class="kw-seg__btn"
            :class="{ 'kw-seg__btn--active': props.settings.displayMode === mode.value }"
            @click="patch({ displayMode: mode.value })"
          >{{ mode.label }}</button>
        </div>
        <p class="kw-hint">
          {{ displayModes.find(m => m.value === props.settings.displayMode)?.hint }}；双语模式上下并排显示两者
        </p>

        <div class="kw-line">
          <span>双层波形（RMS）</span>
          <button
            class="kw-switch"
            :class="{ 'kw-switch--on': props.settings.doubleWave }"
            @click="patch({ doubleWave: !props.settings.doubleWave })"
          ><i /></button>
        </div>
        <div class="kw-line">
          <span>显示高度</span>
          <input
            class="kw-range"
            type="range"
            min="60"
            max="260"
            step="10"
            :value="props.settings.height"
            @input="patch({ height: Number(($event.target as HTMLInputElement).value) })"
          />
          <span class="kw-val">{{ props.settings.height }}px</span>
        </div>
      </section>

      <section class="kw-section">
        <div class="kw-tabs">
          <button
            v-for="tab in tabs"
            :key="tab.key"
            class="kw-tab"
            :class="{ 'kw-tab--active': activeTab === tab.key }"
            type="button"
            @click="activeTab = tab.key"
          >{{ tab.label }}</button>
        </div>

        <template v-if="activeTab === 'common'">
          <div class="kw-grid">
            <div class="kw-line">
              <span>播放头居中</span>
              <button class="kw-switch" :class="{ 'kw-switch--on': props.settings.playheadCenter }" @click="patch({ playheadCenter: !props.settings.playheadCenter })"><i /></button>
            </div>
            <div class="kw-line">
              <span>加载后自动检测 BPM</span>
              <button class="kw-switch" :class="{ 'kw-switch--on': props.settings.autoDetectOnLoad }" @click="patch({ autoDetectOnLoad: !props.settings.autoDetectOnLoad })"><i /></button>
            </div>
          </div>
          <div class="kw-line">
            <span>对齐首音</span>
            <button class="kw-btn" :class="{ 'kw-btn--on': props.settings.alignPitch }" @click="patch({ alignPitch: !props.settings.alignPitch })">{{ props.settings.alignPitch ? '已对齐' : '对齐' }}</button>
          </div>
          <p class="kw-hint">公共设置同时作用于波形图与声谱图；播放头居中只影响可视窗口。</p>
        </template>

        <template v-else-if="activeTab === 'grid'">
          <div class="kw-grid">
            <div class="kw-line">
              <span>时间网格</span>
              <button class="kw-switch" :class="{ 'kw-switch--on': props.settings.timeGrid }" @click="patch({ timeGrid: !props.settings.timeGrid })"><i /></button>
            </div>
            <div class="kw-line">
              <span>BPM 网格</span>
              <button class="kw-switch" :class="{ 'kw-switch--on': props.settings.bpmGrid }" @click="patch({ bpmGrid: !props.settings.bpmGrid })"><i /></button>
            </div>
            <div class="kw-line">
              <span>节拍器</span>
              <button class="kw-switch" :class="{ 'kw-switch--on': props.settings.metronome }" @click="patch({ metronome: !props.settings.metronome })"><i /></button>
            </div>
          </div>
          <div class="kw-line">
            <span>BPM</span>
            <input class="kw-num" type="number" min="30" max="300" step="0.1"
                   :value="props.settings.bpm"
                   @input="patch({ bpm: Number(($event.target as HTMLInputElement).value) })" />
            <button class="kw-btn" :class="{ 'kw-btn--on': props.settings.autoDetectBpm }" @click="patch({ autoDetectBpm: !props.settings.autoDetectBpm })">自动检测</button>
          </div>
          <div class="kw-grid">
            <div class="kw-line">
              <span>网格线宽</span>
              <input class="kw-num" type="number" min="1" max="8" :value="props.settings.gridWidth"
                     @input="patch({ gridWidth: Number(($event.target as HTMLInputElement).value) })" />
              <span class="kw-unit">px</span>
            </div>
            <div class="kw-line">
              <span>BPM 网格偏移</span>
              <input class="kw-num" type="number" min="-500" max="500" step="5" :value="props.settings.bpmOffsetMs"
                     @input="patch({ bpmOffsetMs: Number(($event.target as HTMLInputElement).value) })" />
              <span class="kw-unit">ms</span>
            </div>
          </div>
          <div class="kw-line">
            <span>拍号</span>
            <select class="kw-select" :value="props.settings.timeSignature"
                    @change="patch({ timeSignature: ($event.target as HTMLSelectElement).value as WaveSettings['timeSignature'] })">
              <option value="4/4">4/4</option>
              <option value="3/4">3/4</option>
              <option value="6/8">6/8</option>
              <option value="2/4">2/4</option>
            </select>
          </div>
          <div class="kw-line">
            <span>节拍器音量</span>
            <input class="kw-range" type="range" min="0" max="100" :value="props.settings.metronomeVolume"
                   @input="patch({ metronomeVolume: Number(($event.target as HTMLInputElement).value) })" />
            <span class="kw-val">{{ props.settings.metronomeVolume }}%</span>
          </div>
          <p class="kw-hint">节拍器播放时按上述 BPM 与拍号打拍；重音与网格小线按拍号循环。</p>
        </template>

        <template v-else-if="activeTab === 'tags'">
          <div class="kw-line">
            <span>波形时间标签拖拽</span>
            <button class="kw-switch" :class="{ 'kw-switch--on': props.settings.tagEdit }" @click="patch({ tagEdit: !props.settings.tagEdit })"><i /></button>
          </div>
          <div class="kw-line">
            <span>波形标签显示字符</span>
            <button class="kw-switch" :class="{ 'kw-switch--on': props.settings.tagChar }" @click="patch({ tagChar: !props.settings.tagChar })"><i /></button>
          </div>
          <div class="kw-line">
            <span>波形标签显示注音</span>
            <button class="kw-switch" :class="{ 'kw-switch--on': props.settings.tagRuby }" @click="patch({ tagRuby: !props.settings.tagRuby })"><i /></button>
          </div>
          <p class="kw-hint">与打轴页波形上的时间标签共用；关闭拖拽后点击标签只跳转播放头。</p>
        </template>

        <template v-else>
          <div class="kw-line">
            <span>FFT 窗口</span>
            <select class="kw-select" :value="props.settings.fftSize" @change="patch({ fftSize: Number(($event.target as HTMLSelectElement).value) })">
              <option :value="256">256</option>
              <option :value="512">512</option>
              <option :value="1024">1024</option>
              <option :value="2048">2048</option>
              <option :value="4096">4096</option>
            </select>
            <span>重叠率</span>
            <select class="kw-select" :value="props.settings.overlap" @change="patch({ overlap: Number(($event.target as HTMLSelectElement).value) })">
              <option :value="0">0%</option>
              <option :value="0.5">50%</option>
              <option :value="0.75">75%</option>
              <option :value="0.875">87.5%</option>
            </select>
          </div>
          <div class="kw-line">
            <span>频率轴</span>
            <select class="kw-select" :value="props.settings.scale" @change="patch({ scale: ($event.target as HTMLSelectElement).value as WaveSettings['scale'] })">
              <option value="log">对数</option>
              <option value="linear">线性</option>
            </select>
            <span>配色</span>
            <select class="kw-select" :value="props.settings.colormap" @change="patch({ colormap: ($event.target as HTMLSelectElement).value as WaveSettings['colormap'] })">
              <option value="magma">Magma</option>
              <option value="viridis">Viridis</option>
              <option value="gray">灰度</option>
            </select>
          </div>
          <div class="kw-line">
            <span>动态范围</span>
            <input class="kw-range" type="range" min="20" max="120" step="5"
                   :value="props.settings.dynamicRange"
                   @input="patch({ dynamicRange: Number(($event.target as HTMLInputElement).value) })" />
            <span class="kw-val">{{ props.settings.dynamicRange }} dB</span>
          </div>
          <div class="kw-line">
            <span>最低频率</span>
            <input class="kw-num" type="number" min="0" max="4000" step="10" :value="props.settings.freqMin"
                   @input="patch({ freqMin: Number(($event.target as HTMLInputElement).value) })" />
            <span>最高频率</span>
            <input class="kw-num" type="number" min="1000" max="20000" step="100" :value="props.settings.freqMax"
                   @input="patch({ freqMax: Number(($event.target as HTMLInputElement).value) })" />
          </div>
          <div class="kw-line">
            <span>声谱高度</span>
            <input class="kw-range" type="range" min="60" max="300" step="10"
                   :value="props.settings.spectrumHeight"
                   @input="patch({ spectrumHeight: Number(($event.target as HTMLInputElement).value) })" />
            <span class="kw-val">{{ props.settings.spectrumHeight }}px</span>
          </div>
          <p class="kw-hint">修改声谱参数后会重新计算；频率轴与配色只影响显示。</p>
        </template>
      </section>

      <footer class="kw-foot">
        <button class="kw-btn" @click="emit('reset')">恢复默认</button>
        <span class="kw-spacer" />
        <button class="kw-btn kw-btn--primary" @click="emit('close')">关闭</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.kw-mask { position: fixed; inset: 0; z-index: 90; display: grid; place-items: center; background: rgba(0, 0, 0, 0.42); }
.kw-modal { width: min(460px, calc(100vw - 32px)); max-height: calc(100vh - 64px); overflow: auto; display: flex; flex-direction: column; gap: 12px; padding: 16px; border: 1px solid var(--k-border); border-radius: 12px; background: var(--k-card); color: var(--k-text); box-shadow: 0 18px 48px rgba(0, 0, 0, 0.3); }
.kw-head { display: flex; align-items: center; justify-content: space-between; }
.kw-head b { font-size: 14px; }
.kw-x { border: 0; background: transparent; color: var(--k-muted); font-size: 18px; cursor: pointer; line-height: 1; }
.kw-section { display: flex; flex-direction: column; gap: 9px; padding: 12px; border: 1px solid var(--k-border); border-radius: 8px; background: var(--k-card-2); }
.kw-seg { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; padding: 3px; border: 1px solid var(--k-border); border-radius: 8px; background: var(--k-card); }
.kw-seg__btn { border: 0; border-radius: 6px; padding: 7px 4px; background: transparent; color: var(--k-muted); font-size: 12px; cursor: pointer; }
.kw-seg__btn--active { background: var(--k-accent); color: var(--surface-1); font-weight: 600; }
.kw-hint { margin: 0; font-size: 10px; color: var(--k-muted); line-height: 1.6; }
.kw-line { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--k-text); }
.kw-line > span:first-child { flex: 1; min-width: 0; color: var(--k-muted); }
.kw-val { color: var(--k-accent); font-size: 11px; min-width: 42px; text-align: right; }
.kw-unit { color: var(--k-muted); font-size: 10px; }
.kw-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 14px; }
.kw-range { flex: 0 0 120px; accent-color: var(--k-accent); }
.kw-num { width: 74px; background: var(--k-card); border: 1px solid var(--k-border); border-radius: 6px; color: var(--k-text); padding: 5px 6px; font-size: 11px; }
.kw-select { width: 92px; background: var(--k-card); border: 1px solid var(--k-border); border-radius: 6px; color: var(--k-text); padding: 5px 6px; font-size: 11px; }
.kw-btn { border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card); color: var(--k-text); padding: 5px 10px; font-size: 11px; cursor: pointer; }
.kw-btn:hover { border-color: var(--k-accent); }
.kw-btn--on { border-color: var(--k-accent); color: var(--k-accent); }
.kw-btn--primary { background: var(--k-accent); border-color: var(--k-accent); color: var(--surface-1); font-weight: 600; }
.kw-switch { width: 34px; height: 18px; flex: 0 0 auto; border-radius: 99px; border: 0; background: var(--k-border-strong); position: relative; cursor: pointer; }
.kw-switch i { position: absolute; left: 2px; top: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--k-muted); transition: left 0.15s; }
.kw-switch--on { background: var(--k-accent); }
.kw-switch--on i { left: 18px; background: var(--surface-1); }
.kw-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--k-border); }
.kw-tab { border: 0; border-bottom: 2px solid transparent; background: transparent; padding: 6px 10px; font-size: 11px; color: var(--k-muted); cursor: pointer; }
.kw-tab--active { color: var(--k-accent); border-bottom-color: var(--k-accent); }
.kw-foot { display: flex; align-items: center; gap: 8px; }
.kw-spacer { flex: 1; }
</style>
