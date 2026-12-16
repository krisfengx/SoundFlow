<script setup lang="ts">
// 波形对齐页的素材卡：空态 / 半导入 / 双导入三态。
// 结构与状态机对齐参考软件 krok_helper/alignment/drop_card.py 的 set_display_mode：
//   empty → 大卡展示标题与支持格式；ready → 压成一行文件信息 + 「已就绪」徽章；
//   chip  → 两样都齐了，收成单行，只留「文件名 · 时长」与「更换」。
import { computed } from 'vue'
import { assetChipLabel, formatClock, type AlignCardMode } from '../engine/alignView'
import type { KAsset } from '../store'

const props = withDefaults(defineProps<{
  kind: 'video' | 'audio'
  asset?: KAsset | null
  mode: AlignCardMode
  /** 支持格式说明，仅空态显示。 */
  formats: string
  /** 窗口级拖拽悬停：整卡高亮。 */
  dropActive?: boolean
  /** 拖进来的文件类型不支持。 */
  dropRejected?: boolean
  /** 空态补充提示，例如「还需导入原唱音频」。 */
  missingText?: string
}>(), {
  asset: null,
  dropActive: false,
  dropRejected: false,
  missingText: '',
})

const emit = defineEmits<{ pick: []; clear: [] }>()

const isVideo = computed(() => props.kind === 'video')
const title = computed(() => (isVideo.value ? '字幕视频' : '原唱音源'))
const icon = computed(() => (isVideo.value ? '🎬' : '♫'))
const filled = computed(() => Boolean(props.asset?.path))
const chipLabel = computed(() => assetChipLabel(props.asset?.name || '', props.asset?.durationMs))
const durationLabel = computed(() => formatClock(props.asset?.durationMs))

function pick() {
  emit('pick')
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    pick()
  }
}
</script>

<template>
  <div
    class="k-dropcard"
    :class="[
      `k-dropcard--${kind}`,
      `k-dropcard--${mode}`,
      { 'k-dropcard--active': dropActive, 'k-dropcard--reject': dropRejected },
    ]"
    role="button"
    tabindex="0"
    :aria-label="`${title}：${filled ? asset?.name : '未选择文件'}`"
    @click="pick"
    @keydown="onKeydown"
  >
    <template v-if="mode === 'empty'">
      <div class="k-dropcard__head">
        <span class="k-dropcard__icon" aria-hidden="true">{{ icon }}</span>
        <span class="k-dropcard__headtext">
          <b class="k-dropcard__title">{{ title }}</b>
          <span class="k-dropcard__formats">{{ formats }}</span>
        </span>
      </div>
      <div class="k-dropcard__file">
        <span class="k-dropcard__filename">未选择文件</span>
        <span class="k-dropcard__duration">时长未知</span>
      </div>
      <div class="k-dropcard__action">
        <span>点击选择文件，或直接拖拽进入区域</span>
        <small v-if="missingText">{{ missingText }}</small>
      </div>
    </template>

    <template v-else-if="mode === 'ready'">
      <span class="k-dropcard__icon" aria-hidden="true">{{ icon }}</span>
      <span class="k-dropcard__body">
        <b class="k-dropcard__filename" :title="asset?.path || ''">{{ asset?.name }}</b>
        <span class="k-dropcard__meta">
          <span class="k-dropcard__ready">✓ 已就绪</span>
          <span class="k-dropcard__duration">{{ durationLabel }}</span>
        </span>
      </span>
      <button class="k-dropcard__replace" type="button" @click.stop="pick">更换</button>
    </template>

    <template v-else>
      <span class="k-dropcard__icon" aria-hidden="true">{{ icon }}</span>
      <b class="k-dropcard__chip" :title="chipLabel">{{ chipLabel }}</b>
      <button class="k-dropcard__replace" type="button" @click.stop="pick">更换</button>
    </template>
  </div>
</template>

<style scoped>
.k-dropcard {
  --dc-accent: var(--k-blue);
  display: flex;
  gap: 12px;
  min-width: 0;
  border: 1px solid var(--k-border);
  border-radius: 10px;
  background: var(--k-card-2);
  color: var(--k-text);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s, background 0.15s;
}
.k-dropcard--video { --dc-accent: var(--k-red); }
.k-dropcard--audio { --dc-accent: var(--k-blue); }
.k-dropcard:focus-visible { outline: 2px solid var(--dc-accent); outline-offset: 1px; }
.k-dropcard--active {
  border-color: var(--dc-accent);
  background: color-mix(in srgb, var(--dc-accent) 10%, var(--k-card));
}
.k-dropcard--reject {
  border-color: var(--k-red);
  background: color-mix(in srgb, var(--k-red) 12%, var(--k-card));
}

/* ── 空态：竖排三段，与参考软件的大卡结构一致 ── */
.k-dropcard--empty {
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  align-items: stretch;
}
.k-dropcard__head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.k-dropcard__icon {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  background: color-mix(in srgb, var(--dc-accent) 14%, var(--k-card));
  color: var(--dc-accent);
  font-size: 15px;
  line-height: 1;
}
.k-dropcard--empty .k-dropcard__headtext { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.k-dropcard__title { font-size: 12px; font-weight: 600; color: var(--dc-accent); }
.k-dropcard__formats {
  font-size: 10px;
  color: var(--k-muted);
  line-height: 1.5;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.k-dropcard__file {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}
.k-dropcard--empty .k-dropcard__filename { font-size: 11px; color: var(--k-muted); }
.k-dropcard--empty .k-dropcard__duration { flex: 0 0 auto; font-size: 11px; color: var(--k-muted); }
.k-dropcard__action {
  display: flex;
  flex-direction: column;
  gap: 2px;
  align-items: center;
  justify-content: center;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--dc-accent) 22%, var(--k-border));
  border-radius: 8px;
  background: color-mix(in srgb, var(--dc-accent) 7%, var(--k-card));
  color: var(--dc-accent);
  font-size: 11px;
  text-align: center;
}
.k-dropcard__action small { color: var(--k-muted); font-size: 10px; }

/* ── 半导入：一行文件信息 + 已就绪徽章 ── */
.k-dropcard--ready {
  align-items: center;
  padding: 10px 12px;
  border-color: color-mix(in srgb, var(--dc-accent) 45%, var(--k-border));
  background: color-mix(in srgb, var(--dc-accent) 8%, var(--k-card));
}
.k-dropcard--ready .k-dropcard__icon {
  width: 26px;
  height: 26px;
  font-size: 13px;
  background: color-mix(in srgb, var(--dc-accent) 16%, var(--k-card));
}
.k-dropcard__body { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1 1 auto; }
.k-dropcard__filename {
  font-size: 11px;
  font-weight: 600;
  color: var(--k-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.k-dropcard__meta { display: flex; align-items: center; gap: 8px; min-width: 0; }
.k-dropcard__ready { font-size: 10px; font-weight: 600; color: var(--k-green); }
.k-dropcard__duration { font-size: 10px; color: var(--k-muted); font-variant-numeric: tabular-nums; }

/* ── chip：两样都齐了，收成单行 ── */
.k-dropcard--chip {
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-color: color-mix(in srgb, var(--dc-accent) 30%, var(--k-border));
  background: color-mix(in srgb, var(--dc-accent) 8%, var(--k-card));
}
.k-dropcard--chip .k-dropcard__icon {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: transparent;
  font-size: 12px;
}
.k-dropcard__chip {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 11px;
  font-weight: 600;
  color: var(--dc-accent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── 更换按钮 ── */
.k-dropcard__replace {
  flex: 0 0 auto;
  padding: 3px 12px;
  border: 1px solid var(--k-border);
  border-radius: 6px;
  background: var(--k-card);
  color: var(--k-text);
  font-size: 11px;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}
.k-dropcard__replace:hover { border-color: var(--dc-accent); color: var(--dc-accent); }
</style>
