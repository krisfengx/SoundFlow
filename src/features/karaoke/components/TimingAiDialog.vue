<script setup lang="ts">
// AI 打轴对话框：模型直接复用歌词模块「歌词对齐」分类的已下载模型，
// 名称/状态/下载源都与歌词模块一致，不再单独下载一份。
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { AI_MODEL_OPTIONS, type AiAlignChoice } from '../engine/aiTiming.ts'

const props = defineProps<{
  open: boolean
  audioName: string
  audioDuration: string
  hasLyrics: boolean
  hasVocals: boolean
  vocalsName?: string
  /** 歌词模块使用的模型根目录（settings.modelDir） */
  modelDir: string
}>()

const emit = defineEmits<{
  close: []
  run: [choice: AiAlignChoice]
  goto: [step: number]
  gotoModels: []
  log: [text: string]
}>()

interface L2tModelStatus {
  id: string
  name: string
  category: string
  complete: boolean
  approxSize: number
  cacheDir: string
}

const DOWNLOAD_SOURCES = [
  { label: '默认（ModelScope 优先）', value: '' },
  { label: 'ModelScope 魔搭', value: 'modelscope' },
  { label: 'HuggingFace 官方', value: 'hf' },
  { label: 'HF-Mirror 镜像', value: 'hf-mirror' },
  { label: 'GitHub', value: 'github' },
]

const choice = ref<AiAlignChoice>({
  alignModel: 'qwen-ultra-head',
  device: 'auto',
  alignRange: 'full',
  mirror: '',
})
const showAdvanced = ref(false)
const showStorage = ref(false)
const modelStatuses = ref<L2tModelStatus[]>([])
const modelsRoot = ref('')
let unlistenStatus: UnlistenFn | null = null

const selectedOption = computed(() =>
  AI_MODEL_OPTIONS.find(item => item.value === choice.value.alignModel) ?? AI_MODEL_OPTIONS[0])

const selectedStatus = computed(() =>
  modelStatuses.value.find(item => item.id === selectedOption.value.id))

/** 模型是否已下载；查询失败时不阻塞，让用户仍可尝试。 */
const modelReady = computed(() => selectedStatus.value?.complete ?? null)

/** 模型缓存目录（与歌词模块模型管理显示的对齐分类目录一致）。 */
const modelCacheDir = computed(() => selectedStatus.value?.cacheDir || modelsRoot.value)

function fmtSize(bytes: number): string {
  if (!bytes) return ''
  const mb = bytes / 1024 / 1024
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`
}

/** 和歌词模块一样走 start_lyrics 的 l2t_status 任务，status 里的 id 就是 manifest id。 */
async function refreshModelStatus() {
  unlistenStatus?.()
  unlistenStatus = null
  const taskId = `lyr_l2t_s_ai_${Date.now()}`
  try {
    unlistenStatus = await listen<Record<string, unknown>>(
      'pymss://worker-event', (ev) => {
        const msg = ev.payload
        if (!msg || msg.taskId !== taskId || msg.type !== 'task_done') return
        const data = (msg.payload && typeof msg.payload === 'object' ? msg.payload : msg) as Record<string, unknown>
        const models = data.models
        modelStatuses.value = Array.isArray(models) ? models as L2tModelStatus[] : []
        modelsRoot.value = String(data.root ?? '')
      })
    await invoke('start_lyrics', {
      payload: { taskId, action: 'l2t_status', modelDir: props.modelDir || null },
    })
  } catch {
    modelStatuses.value = []
  }
}

watch(() => props.open, (open) => {
  if (!open) return
  void refreshModelStatus()
})

onBeforeUnmount(() => {
  unlistenStatus?.()
  unlistenStatus = null
})

/** 执行前体检：只保留会真正阻塞的事实。 */
const checks = computed(() => [
  {
    key: 'audio',
    label: '原始音频',
    value: props.audioName ? `${props.audioName}${props.audioDuration ? ` · ${props.audioDuration}` : ''}` : '尚未加载音频',
    ok: Boolean(props.audioName),
    step: undefined as number | undefined,
  },
  {
    key: 'lyrics',
    label: '歌词标注',
    value: props.hasLyrics ? '已导入' : '缺少歌词文本',
    ok: props.hasLyrics,
    step: 2,
  },
  {
    key: 'vocals',
    label: '人声素材',
    value: props.hasVocals ? `复用 ${props.vocalsName || '已分离人声'}` : '未分离（可用原唱，和声段可能错位）',
    ok: props.hasVocals,
    step: 1,
  },
])

const blockers = computed(() => checks.value.filter(item => !item.ok))
const ready = computed(() => Boolean(props.audioName && props.hasLyrics))

function gotoStep(step?: number) {
  if (step !== undefined) emit('goto', step)
}

function run() {
  if (!ready.value) return
  emit('run', { ...choice.value })
}
</script>

<template>
  <div v-if="props.open" class="ai-mask" @click.self="emit('close')">
    <div class="ai-modal" role="dialog" aria-label="AI 打轴">
      <header class="ai-head">
        <div class="ai-head__title">
          <b>AI 打轴</b>
          <span class="ai-tag">Beta</span>
        </div>
        <button class="ai-x" title="关闭" @click="emit('close')">×</button>
      </header>

      <p class="ai-desc">
        复用歌词模块已下载的模型，把歌词标注对齐到人声。成功后覆盖时间戳，可撤销一次；结果请人工校准。
      </p>

      <section class="ai-section ai-section--model">
        <div class="ai-section__title">对齐模型<span class="ai-section__hint">与歌词模块共用，无需重复下载</span></div>
        <div class="ai-model-pick">
          <select v-model="choice.alignModel" class="ai-select">
            <option v-for="item in AI_MODEL_OPTIONS" :key="item.value" :value="item.value">{{ item.label }}</option>
          </select>
          <span class="ai-model-state" :class="modelReady === true ? 'ai-ok' : modelReady === false ? 'ai-bad' : ''">
            {{ modelReady === true ? `已下载${selectedStatus?.approxSize ? ` · ${fmtSize(selectedStatus.approxSize)}` : ''}` : modelReady === false ? '未下载 · 首次运行自动下载' : '状态未知' }}
          </span>
        </div>
        <button v-if="modelReady === false" class="ai-link" @click="emit('gotoModels')">未下载？前往歌词模块模型管理 →</button>
      </section>

      <section v-if="blockers.length" class="ai-section ai-section--checks">
        <div class="ai-section__title">执行前检查</div>
        <div class="ai-checks">
          <button
            v-for="item in blockers"
            :key="item.key"
            class="ai-check"
            :class="{ 'ai-check--action': item.step !== undefined }"
            @click="gotoStep(item.step)"
          >
            <span class="ai-check__label">{{ item.label }}</span>
            <span class="ai-check__value">{{ item.value }}</span>
            <span v-if="item.step !== undefined" class="ai-check__go">前往 →</span>
          </button>
        </div>
      </section>
      <p v-else class="ai-ready-line">✓ 素材齐备，可以开始对齐</p>

      <div class="ai-toggles">
        <button class="ai-link" @click="showAdvanced = !showAdvanced">
          {{ showAdvanced ? '收起高级选项' : '高级选项' }} <span class="ai-link__caret">{{ showAdvanced ? '▴' : '▾' }}</span>
        </button>
        <button class="ai-link" @click="showStorage = !showStorage">
          {{ showStorage ? '收起存储位置' : '存储位置' }} <span class="ai-link__caret">{{ showStorage ? '▴' : '▾' }}</span>
        </button>
      </div>

      <div v-if="showAdvanced" class="ai-section ai-section--advanced">
        <div class="ai-row">
          <label>设备</label>
          <select v-model="choice.device" class="ai-select ai-select--sm">
            <option value="auto">自动</option>
            <option value="cpu">CPU</option>
            <option value="cuda">CUDA</option>
            <option value="mps">MPS（Apple 芯片）</option>
          </select>
          <label>对齐范围</label>
          <select v-model="choice.alignRange" class="ai-select ai-select--sm">
            <option value="full">整曲（默认）</option>
            <option value="perLine">按歌词行分窗</option>
          </select>
        </div>
        <div class="ai-row">
          <label>下载镜像</label>
          <select v-model="choice.mirror" class="ai-select ai-select--sm">
            <option v-for="item in DOWNLOAD_SOURCES" :key="item.value" :value="item.value">{{ item.label }}</option>
          </select>
          <span class="ai-row__hint">模型未下载时，可在歌词模块按此源下载</span>
        </div>
      </div>

      <div v-if="showStorage" class="ai-section ai-section--storage">
        <div class="ai-path"><span>模型根目录</span><code>{{ modelsRoot || props.modelDir || '（默认）' }}</code></div>
        <div class="ai-path"><span>当前模型缓存</span><code>{{ modelCacheDir || '—' }}</code></div>
        <div class="ai-path"><span>AI 缓存</span><code>&lt;项目目录&gt;/data/temp/karaoke_timing</code></div>
      </div>

      <p class="ai-warn">含和声、重叠人声或伴唱的段落可能错位，完成后请人工复查。</p>

      <footer class="ai-foot">
        <button class="ai-btn" @click="emit('close')">取消</button>
        <button class="ai-btn ai-btn--primary" :disabled="!ready" @click="run">开始对齐</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.ai-mask { position: fixed; inset: 0; z-index: 90; display: grid; place-items: center; background: rgba(0, 0, 0, 0.4); }
.ai-modal {
  width: min(540px, calc(100vw - 32px));
  max-height: calc(100vh - 48px);
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 15px 17px;
  border: 1px solid var(--k-border);
  border-radius: 12px;
  background: var(--k-card);
  color: var(--k-text);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.3);
  font-size: 11px;
}
.ai-head { display: flex; align-items: center; justify-content: space-between; }
.ai-head__title { display: flex; align-items: center; gap: 8px; }
.ai-head b { font-size: 15px; }
.ai-tag { padding: 1px 6px; border-radius: 99px; background: var(--k-accent-soft); color: var(--k-accent); font-size: 10px; }
.ai-x { border: 0; background: transparent; color: var(--k-muted); font-size: 20px; cursor: pointer; line-height: 1; }
.ai-desc { margin: 0; color: var(--k-muted); line-height: 1.6; }
.ai-section { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border: 1px solid var(--k-border); border-radius: 8px; background: var(--k-card-2); }
.ai-section__title { display: flex; align-items: baseline; gap: 8px; font-size: 12px; font-weight: 600; }
.ai-section__hint { color: var(--k-muted); font-size: 10px; font-weight: 400; }
.ai-model-pick { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ai-select { flex: 1; min-width: 200px; background: var(--k-card); border: 1px solid var(--k-border); border-radius: 6px; color: var(--k-text); padding: 6px 8px; font-size: 11px; }
.ai-select--sm { flex: 0 1 150px; min-width: 120px; }
.ai-model-state { font-size: 10px; color: var(--k-muted); white-space: nowrap; }
.ai-ok { color: var(--k-green); }
.ai-bad { color: var(--k-warning); }
.ai-link { align-self: flex-start; border: 0; background: transparent; color: var(--k-accent); padding: 0; font-size: 11px; cursor: pointer; }
.ai-link__caret { font-size: 9px; }
.ai-toggles { display: flex; gap: 16px; }
.ai-section--advanced { gap: 10px; }
.ai-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ai-row label { color: var(--k-muted); min-width: 52px; }
.ai-row__hint { color: var(--k-muted); font-size: 10px; }
.ai-checks { display: flex; flex-wrap: wrap; gap: 6px; }
.ai-check { display: inline-flex; align-items: center; gap: 6px; padding: 5px 9px; border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card); color: var(--k-text); font-size: 11px; cursor: default; }
.ai-check--action { cursor: pointer; }
.ai-check--action:hover { border-color: var(--k-accent); }
.ai-check__label { color: var(--k-muted); }
.ai-check__value { color: var(--k-warning); }
.ai-check__go { color: var(--k-accent); }
.ai-ready-line { margin: 0; padding: 8px 10px; border-radius: 6px; background: color-mix(in srgb, var(--k-green) 12%, transparent); color: var(--k-green); }
.ai-section--storage { gap: 6px; }
.ai-path { display: flex; gap: 8px; align-items: baseline; }
.ai-path span { color: var(--k-muted); min-width: 82px; }
.ai-path code { font-family: ui-monospace, Consolas, monospace; font-size: 10px; color: var(--k-text); word-break: break-all; }
.ai-warn { margin: 0; padding: 7px 10px; border-radius: 6px; background: color-mix(in srgb, var(--k-warning) 12%, transparent); color: var(--k-warning); line-height: 1.5; font-size: 10px; }
.ai-foot { display: flex; justify-content: flex-end; gap: 8px; padding-top: 2px; }
.ai-btn { border: 1px solid var(--k-border); border-radius: 6px; background: var(--k-card-2); color: var(--k-text); padding: 6px 16px; font-size: 11px; cursor: pointer; }
.ai-btn--primary { background: var(--k-accent); border-color: var(--k-accent); color: var(--surface-1); font-weight: 600; }
.ai-btn:disabled { opacity: 0.45; cursor: not-allowed; }
</style>
