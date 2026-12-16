import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { taskRecoveryAction, taskRecoveryActions } from '../src/features/tasks/recovery.ts'
import type { SeparationTask } from '../src/stores/task.ts'

type RecoveryInput = Parameters<typeof taskRecoveryAction>[0]

// The worker protocol only needs status/errorCode/runMode to pick a destination, so tests build
// partial run configs instead of a full SeparationRunConfig snapshot.
function task(status: SeparationTask['status'], errorCode?: string, runMode?: 'model' | 'workflow'): RecoveryInput {
  if (!runMode) return { status, errorCode }
  return { status, errorCode, runConfig: { runMode } as unknown as RecoveryInput['runConfig'] }
}

describe('task recovery mapping', () => {
  it('routes missing or unsupported inputs to the input picker', () => {
    for (const code of ['INPUT_NOT_FOUND', 'INPUT_AUDIO_STREAM_MISSING', 'INPUT_MEDIA_UNSUPPORTED']) {
      assert.equal(taskRecoveryAction(task('failed', code)), 'input')
    }
  })

  it('routes missing or undownloadable models to the model manager', () => {
    for (const code of ['MODEL_NOT_FOUND', 'MODEL_DOWNLOAD_FAILED']) {
      assert.equal(taskRecoveryAction(task('failed', code)), 'models')
    }
  })

  it('routes invalid single-model parameters to the parameter panel', () => {
    assert.equal(taskRecoveryAction(task('failed', 'INFERENCE_PARAMS_INVALID')), 'parameters')
    assert.equal(taskRecoveryAction(task('failed', 'INFERENCE_PARAMS_INVALID', 'model')), 'parameters')
    assert.equal(taskRecoveryAction(task('failed', 'ROCM_OUT_OF_MEMORY')), 'parameters')
    assert.equal(taskRecoveryAction(task('failed', 'ROCM_OUT_OF_MEMORY', 'model')), 'parameters')
  })

  it('falls through to the runtime for workflow runs', () => {
    assert.equal(taskRecoveryAction(task('failed', 'INFERENCE_PARAMS_INVALID', 'workflow')), 'runtime')
    assert.equal(taskRecoveryAction(task('failed', 'ROCM_OUT_OF_MEMORY', 'workflow')), 'runtime')
  })

  it('routes runtime and device failures to the runtime settings', () => {
    const codes = [
      'RUNTIME_OUTDATED',
      'DEVICE_CONFIG_INVALID',
      'WORKER_NATIVE_CRASH',
      'ROCM_CONTEXT_LOST',
      'ROCM_TARGET_MISSING',
      'ROCM_RUNTIME_INCOMPATIBLE',
      'ROCM_NATIVE_CHECK_FAILED',
    ]
    for (const code of codes) assert.equal(taskRecoveryAction(task('failed', code)), 'runtime')
    assert.equal(taskRecoveryAction(task('failed', 'RUNTIME_OUTDATED', 'workflow')), 'runtime')
  })

  it('ignores tasks that did not fail', () => {
    for (const status of ['queued', 'preparing', 'running', 'done', 'cancelled'] as SeparationTask['status'][]) {
      assert.equal(taskRecoveryAction(task(status, 'MODEL_NOT_FOUND')), null)
    }
  })

  it('returns null for failures with no actionable destination', () => {
    assert.equal(taskRecoveryAction(task('failed', 'INFERENCE_FAILED')), null)
    assert.equal(taskRecoveryAction(task('failed', 'MODEL_DIR_MISSING')), null)
    assert.equal(taskRecoveryAction(task('failed')), null)
    assert.equal(taskRecoveryAction(task('failed', '')), null)
  })
})

describe('task recovery aggregation', () => {
  const first = { id: 'a', status: 'failed' as const, errorCode: 'MODEL_NOT_FOUND' }
  const second = { id: 'b', status: 'failed' as const, errorCode: 'MODEL_DOWNLOAD_FAILED' }
  const third = { id: 'c', status: 'failed' as const, errorCode: 'RUNTIME_OUTDATED' }
  const fourth = { id: 'd', status: 'failed' as const, errorCode: 'INFERENCE_FAILED' }

  it('keeps one action per destination and the first matching task', () => {
    const actions = taskRecoveryActions([fourth, first, third, second])
    assert.deepEqual(actions.map(entry => entry.action), ['models', 'runtime'])
    assert.equal(actions[0]!.task.id, 'a')
    assert.equal(actions[1]!.task.id, 'c')
  })

  it('returns nothing when no task is recoverable', () => {
    assert.deepEqual(taskRecoveryActions([fourth]), [])
    assert.deepEqual(taskRecoveryActions([]), [])
  })
})
