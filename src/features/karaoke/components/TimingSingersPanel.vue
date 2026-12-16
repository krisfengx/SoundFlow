<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { KRole } from '@/features/karaoke/engine/types.ts'

const props = defineProps<{ roles: KRole[] }>()
const emit = defineEmits<{
  'update:roles': [roles: KRole[]]
  notify: [text: string]
}>()

const PRESET_KEY = 'soundflow:karaoke:singerPresets'
const search = ref('')
const groupFilter = ref('all')
const selectedId = ref('')
const selectedIds = ref<Set<string>>(new Set())
const dragId = ref('')
const editing = ref(false)
const editName = ref('')
const editColor = ref('#ff6b81')
const editGroup = ref('未分组')

const groups = computed(() => Array.from(new Set(props.roles.map(role => role.group || '未分组'))))
const visibleRoles = computed(() => {
  const q = search.value.trim().toLowerCase()
  return props.roles.filter(role => {
    const inGroup = groupFilter.value === 'all' || (role.group || '未分组') === groupFilter.value
    const inSearch = !q || role.name.toLowerCase().includes(q) || role.id.toLowerCase().includes(q)
    return inGroup && inSearch
  })
})
const selected = computed(() => props.roles.find(role => role.id === selectedId.value) || null)
const enabledCount = computed(() => props.roles.filter(role => role.enabled !== false).length)

watch(() => props.roles, roles => {
  const valid = new Set(roles.map(role => role.id))
  selectedIds.value = new Set([...selectedIds.value].filter(id => valid.has(id)))
  if (!valid.has(selectedId.value)) {
    selectedId.value = roles[0]?.id || ''
    selectedIds.value = new Set(selectedId.value ? [selectedId.value] : [])
  }
}, { immediate: true })

watch(selected, role => {
  editing.value = false
  if (!role) return
  editName.value = role.name
  editColor.value = role.color
  editGroup.value = role.group || '未分组'
})

function selectRole(role: KRole, event: MouseEvent) {
  selectedId.value = role.id
  const current = props.roles.findIndex(item => item.id === role.id)
  if (event.shiftKey && selectedIds.value.size) {
    const anchor = props.roles.findIndex(item => item.id === [...selectedIds.value][0])
    const [from, to] = [Math.min(anchor, current), Math.max(anchor, current)]
    selectedIds.value = new Set(props.roles.slice(from, to + 1).map(item => item.id))
    return
  }
  if (event.ctrlKey || event.metaKey) {
    const next = new Set(selectedIds.value)
    if (next.has(role.id)) next.delete(role.id)
    else next.add(role.id)
    selectedIds.value = next
    return
  }
  selectedIds.value = new Set([role.id])
}

function targetIds(): string[] {
  return selectedIds.value.size ? [...selectedIds.value] : (selectedId.value ? [selectedId.value] : [])
}

function dropOn(targetId: string) {
  if (!dragId.value || dragId.value === targetId) return
  const next = [...props.roles]
  const from = next.findIndex(role => role.id === dragId.value)
  const to = next.findIndex(role => role.id === targetId)
  if (from < 0 || to < 0) return
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item)
  commit(next, '演唱者顺序已调整')
  dragId.value = ''
}

function commit(next: KRole[], notice?: string) {
  emit('update:roles', next)
  if (notice) emit('notify', notice)
}

function addRole() {
  const used = new Set(props.roles.map(role => role.id))
  let index = props.roles.length + 1
  while (used.has(`T${index}`)) index += 1
  const role: KRole = {
    id: `T${index}`,
    name: `未命名 ${index}`,
    color: '#ff6b81',
    group: '未分组',
    enabled: true,
  }
  commit([...props.roles, role], `已添加演唱者 ${role.id}`)
  selectedId.value = role.id
  editing.value = true
}

function removeRole() {
  const ids = new Set(targetIds())
  if (!ids.size) return
  if (props.roles.length - ids.size < 1) {
    emit('notify', '至少保留一位演唱者')
    return
  }
  commit(props.roles.filter(role => !ids.has(role.id)), `已删除 ${ids.size} 位演唱者`)
}

function saveEdit() {
  if (!selected.value) return
  commit(props.roles.map(role => role.id === selectedId.value
    ? { ...role, name: editName.value.trim() || role.name, color: editColor.value, group: editGroup.value.trim() || '未分组' }
    : role), '演唱者信息已更新')
  editing.value = false
}

function setEnabled(enabled: boolean) {
  const ids = new Set(targetIds())
  if (!ids.size) return
  commit(props.roles.map(role => ids.has(role.id) ? { ...role, enabled } : role), `${ids.size} 位演唱者已${enabled ? '启用' : '禁用'}`)
}

function move(delta: number | 'top' | 'bottom') {
  const ids = new Set(targetIds())
  if (!ids.size) return
  const chosen = props.roles.filter(role => ids.has(role.id))
  const rest = props.roles.filter(role => !ids.has(role.id))
  const first = props.roles.findIndex(role => ids.has(role.id))
  const target = delta === 'top' ? 0
    : delta === 'bottom' ? rest.length
      : Math.max(0, Math.min(rest.length, first + delta))
  commit([...rest.slice(0, target), ...chosen, ...rest.slice(target)], '演唱者顺序已调整')
}

function savePreset() {
  try {
    localStorage.setItem(PRESET_KEY, JSON.stringify(props.roles))
    emit('notify', `已保存 ${props.roles.length} 位演唱者为软件预设`)
  } catch {
    emit('notify', '保存预设失败')
  }
}

function loadPreset() {
  try {
    const raw = localStorage.getItem(PRESET_KEY)
    const roles = raw ? JSON.parse(raw) as KRole[] : []
    if (!Array.isArray(roles) || !roles.length) {
      emit('notify', '还没有保存过演唱者预设')
      return
    }
    commit(roles, `已从软件预设加载 ${roles.length} 位演唱者`)
  } catch {
    emit('notify', '载入预设失败')
  }
}

async function copyName() {
  if (!selected.value) return
  try {
    await navigator.clipboard.writeText(selected.value.name)
    emit('notify', '演唱者名称已复制')
  } catch {
    emit('notify', '复制失败，请手动复制')
  }
}
</script>

<template>
  <div class="tm-singers">
    <div class="tm-page-head">
      <h2>演唱者管理</h2>
      <p>管理演唱者：双击编辑；Ctrl/Shift 多选可批量操作；拖动可调整顺序。</p>
    </div>
    <div class="tm-singers__filters">
      <input v-model="search" class="k-input" placeholder="搜索演唱者名称…" />
      <label>分组
        <select v-model="groupFilter" class="k-select">
          <option value="all">全部</option>
          <option v-for="group in groups" :key="group" :value="group">{{ group }}</option>
        </select>
      </label>
    </div>
    <div class="tm-singers__body">
      <div class="tm-singers__list">
        <button
          v-for="role in visibleRoles"
          :key="role.id"
          class="tm-singers__row"
          :class="{ 'tm-singers__row--active': selectedIds.has(role.id) }"
          :style="{ background: role.color }"
          draggable="true"
          :title="`${role.id} · ${role.name}（${role.group || '未分组'}）`"
          @click="selectRole(role, $event)"
          @dblclick="selectedId = role.id; editing = true"
          @dragstart="dragId = role.id"
          @dragover.prevent
          @drop.prevent="dropOn(role.id)"
        >
          {{ role.name }} [{{ role.id }}]{{ role.enabled === false ? '（已禁用）' : '' }}
        </button>
        <p v-if="!visibleRoles.length" class="k-hint">没有匹配的演唱者。</p>
      </div>
      <aside class="tm-singers__preview">
        <div class="k-label">颜色预览</div>
        <div class="tm-singers__swatch" :style="{ background: selected?.color || '#333' }" />
        <span class="k-hint">{{ selected?.name || '未选中' }}</span>
      </aside>
    </div>

    <div v-if="editing && selected" class="tm-singers__edit">
      <input v-model="editName" class="k-input" placeholder="名称" />
      <input v-model="editGroup" class="k-input" placeholder="分组" />
      <input v-model="editColor" type="color" class="tm-singers__color" />
      <button class="k-btn k-btn--primary" @click="saveEdit">保存</button>
      <button class="k-btn k-btn--ghost" @click="editing = false">取消</button>
    </div>

    <div class="tm-singers__tools">
      <button class="k-btn k-btn--primary" @click="addRole">＋ 添加</button>
      <button class="k-btn" :disabled="!selected" @click="editing = true">✎ 编辑</button>
      <button class="k-btn" :disabled="!selected" @click="removeRole">🗑 删除</button>
      <button class="k-btn" :disabled="!selected" @click="editing = true">◇ 设置分组</button>
      <button class="k-btn" :disabled="!selected" @click="setEnabled(true)">✓ 启用</button>
      <button class="k-btn" :disabled="!selected" @click="setEnabled(false)">✕ 禁用</button>
      <button class="k-btn" :disabled="!selected" @click="move('top')">↑ 置顶</button>
      <button class="k-btn" :disabled="!selected" @click="move(-1)">↑ 上移</button>
      <button class="k-btn" :disabled="!selected" @click="move(1)">↓ 下移</button>
      <button class="k-btn" :disabled="!selected" @click="move('bottom')">↓ 置底</button>
      <button class="k-btn" @click="savePreset">保存为软件预设</button>
      <button class="k-btn" @click="loadPreset">从软件预设加载</button>
      <button class="k-btn" :disabled="!selected" @click="copyName">复制演唱者名称</button>
    </div>
    <footer class="tm-singers__foot">共 {{ roles.length }} 位演唱者（{{ enabledCount }} 位启用）</footer>
  </div>
</template>

<style scoped>
.tm-singers { display: flex; flex-direction: column; gap: 12px; flex: 1; min-height: 0; }
.tm-page-head h2 { margin: 0; color: var(--k-heading); font-size: 18px; font-weight: 600; }
.tm-page-head p { margin: 4px 0 0; color: var(--k-muted); font-size: 11px; }
.tm-singers__filters { display: flex; gap: 10px; align-items: center; }
.tm-singers__filters input { flex: 1; }
.tm-singers__filters label { display: flex; align-items: center; gap: 6px; color: var(--k-muted); font-size: 11px; }
.tm-singers__body { display: grid; grid-template-columns: minmax(0, 1fr) 130px; gap: 12px; flex: 1; min-height: 240px; }
.tm-singers__list { border: 1px solid var(--k-border); border-radius: 6px; padding: 8px; background: var(--k-card); overflow: auto; }
.tm-singers__row { display: block; width: 100%; margin-bottom: 5px; padding: 8px 10px; border: 0; border-radius: 5px; color: #fff; text-align: left; cursor: pointer; font-size: 12px; }
.tm-singers__row--active { outline: 2px solid var(--k-accent); outline-offset: 1px; }
.tm-singers__preview { display: flex; flex-direction: column; gap: 6px; }
.tm-singers__swatch { width: 100%; aspect-ratio: 1.4; border: 1px solid var(--k-border); border-radius: 4px; }
.tm-singers__edit { display: flex; gap: 8px; align-items: center; }
.tm-singers__edit input[type='text'], .tm-singers__edit input:not([type]) { flex: 1; }
.tm-singers__color { width: 44px; height: 30px; padding: 0; }
.tm-singers__tools { display: flex; flex-wrap: wrap; gap: 6px; }
.tm-singers__foot { color: var(--k-muted); font-size: 11px; }
</style>
