import type { SeparationTask } from '@/stores/task'

export type TaskRecoveryAction = 'runtime' | 'parameters' | 'models' | 'input'

/**
 * Maps a failed task's worker error code to the one settings area that can fix it.
 * Codes that carry no actionable target return null so the UI stays quiet.
 */
export function taskRecoveryAction(task: Pick<SeparationTask, 'status' | 'errorCode' | 'runConfig'>): TaskRecoveryAction | null {
  if (task.status !== 'failed') return null
  const code = task.errorCode || ''
  if (['INPUT_NOT_FOUND', 'INPUT_AUDIO_STREAM_MISSING', 'INPUT_MEDIA_UNSUPPORTED'].includes(code)) return 'input'
  if (['MODEL_NOT_FOUND', 'MODEL_DOWNLOAD_FAILED'].includes(code)) return 'models'
  // Parameters belong to a single model. Workflow runs, including ensembles, fall through to the runtime.
  if (['ROCM_OUT_OF_MEMORY', 'INFERENCE_PARAMS_INVALID'].includes(code)) {
    return task.runConfig?.runMode === 'workflow' ? 'runtime' : 'parameters'
  }
  if (['RUNTIME_OUTDATED', 'DEVICE_CONFIG_INVALID', 'WORKER_NATIVE_CRASH', 'ROCM_CONTEXT_LOST',
    'ROCM_OUT_OF_MEMORY', 'ROCM_TARGET_MISSING', 'ROCM_RUNTIME_INCOMPATIBLE', 'ROCM_NATIVE_CHECK_FAILED'].includes(code)) return 'runtime'
  return null
}

/** One representative task per recovery destination, first failure wins. */
export function taskRecoveryActions<T extends Pick<SeparationTask, 'status' | 'errorCode' | 'runConfig'>>(tasks: readonly T[]): { action: TaskRecoveryAction; task: T }[] {
  const result = new Map<TaskRecoveryAction, T>()
  for (const task of tasks) {
    const action = taskRecoveryAction(task)
    if (action && !result.has(action)) result.set(action, task)
  }
  return [...result].map(([action, task]) => ({ action, task }))
}
