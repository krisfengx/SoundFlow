<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { SeparationTask } from '@/stores/task'
import { taskRecoveryAction, type TaskRecoveryAction } from '@/features/tasks/recovery'

const props = defineProps<{
  task: Pick<SeparationTask, 'status' | 'errorCode' | 'runConfig'>
}>()

const emit = defineEmits<{
  recover: [action: TaskRecoveryAction]
}>()

const { t } = useI18n()

const action = computed(() => taskRecoveryAction(props.task))
const label = computed(() => action.value ? t('taskRecovery.action.' + action.value) : '')

function recover() {
  if (action.value) emit('recover', action.value)
}
</script>

<template>
  <n-button
    v-if="action"
    size="tiny"
    secondary
    type="primary"
    class="task-recovery-action"
    :title="label"
    :aria-label="label"
    @click="recover"
  >
    {{ label }}
  </n-button>
</template>

<style scoped>
.task-recovery-action {
  align-self: center;
  vertical-align: middle;
  color: var(--primary);
  font-size: 12px;
}

.task-recovery-action:hover {
  color: var(--primary-strong);
}

.task-recovery-action:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}

.task-recovery-action:disabled {
  color: var(--on-surface-muted);
}
</style>
