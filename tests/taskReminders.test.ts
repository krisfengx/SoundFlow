import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { describeTaskReminder, type ReminderTranslate } from '../src/features/tasks/reminders.ts'

// The stub keeps the key visible so the tests assert which copy the caller picks, not the wording.
const t: ReminderTranslate = (key, named) => (named && 'count' in named ? `${key}#${named.count}` : key)

describe('task reminders', () => {
  it('reports a fully successful separation batch', () => {
    assert.deepEqual(describeTaskReminder(t, 'model', { done: 3, failed: 0, cancelled: 0 }), {
      title: 'settings.taskNotification.separation.completed',
      body: 'settings.taskNotification.allCompleted#3',
    })
  })

  it('uses the workflow wording for workflow batches', () => {
    assert.equal(describeTaskReminder(t, 'workflow', { done: 1, failed: 0, cancelled: 0 }).title,
      'settings.taskNotification.workflow.completed')
  })

  it('keeps a partial failure visible instead of claiming success', () => {
    const text = describeTaskReminder(t, 'model', { done: 2, failed: 1, cancelled: 0 })
    assert.equal(text.title, 'settings.taskNotification.separation.partialFailure')
    assert.equal(text.body, 'settings.taskNotification.completedCount#2settings.taskNotification.separatorsettings.taskNotification.failedCount#1')
  })

  it('reports a batch where everything failed', () => {
    assert.deepEqual(describeTaskReminder(t, 'model', { done: 0, failed: 4, cancelled: 0 }), {
      title: 'settings.taskNotification.separation.failed',
      body: 'settings.taskNotification.allFailed#4',
    })
  })

  it('reports a cancelled batch as finished, not as an error', () => {
    const text = describeTaskReminder(t, 'model', { done: 0, failed: 0, cancelled: 2 })
    assert.equal(text.title, 'settings.taskNotification.separation.finished')
    assert.equal(text.body, 'settings.taskNotification.cancelledCount#2')
  })

  it('lists all three counts when a batch mixed outcomes', () => {
    const text = describeTaskReminder(t, 'workflow', { done: 1, failed: 2, cancelled: 3 })
    assert.equal(text.title, 'settings.taskNotification.workflow.partialFailure')
    for (const key of ['completedCount#1', 'failedCount#2', 'cancelledCount#3']) {
      assert.ok(text.body.includes(key), `body should mention ${key}`)
    }
  })

  it('omits zero counts from the mixed body', () => {
    const text = describeTaskReminder(t, 'model', { done: 0, failed: 1, cancelled: 2 })
    assert.ok(!text.body.includes('completedCount'))
  })
})
