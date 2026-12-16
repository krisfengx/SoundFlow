// Task-completion reminders. The copy is built from counts so a batch that half failed says so,
// and the toast itself is raised by the Rust side (Windows WinRT). Everything here is pure
// except the two invoke wrappers, which keeps the copy testable without a Tauri runtime.
import { invoke } from '@tauri-apps/api/core'

export type TaskReminderMode = 'model' | 'workflow'

export type TaskReminderCounts = {
  done: number
  failed: number
  cancelled: number
}

export type TaskReminderText = { title: string; body: string }

/** `vue-i18n`'s `t` with named parameters, narrowed so tests can pass a stub. */
export type ReminderTranslate = (key: string, named?: Record<string, unknown>) => string

function plural(t: ReminderTranslate, key: string, count: number) {
  return t(key, { count })
}

/**
 * Title and body for one finished batch.
 *
 * Nothing was cancelled and nothing failed reads as "completed"; a partial failure keeps the
 * failed count visible instead of claiming success, and a fully cancelled batch is reported as
 * finished rather than as an error.
 */
export function describeTaskReminder(
  t: ReminderTranslate,
  mode: TaskReminderMode,
  { done, failed, cancelled }: TaskReminderCounts,
): TaskReminderText {
  const kind = mode === 'workflow' ? 'workflow' : 'separation'
  const outcome = failed ? (done ? 'partialFailure' : 'failed') : (cancelled ? 'finished' : 'completed')
  const title = t(`settings.taskNotification.${kind}.${outcome}`)

  if (!failed && !cancelled) return { title, body: plural(t, 'settings.taskNotification.allCompleted', done) }
  if (failed && !done && !cancelled) return { title, body: plural(t, 'settings.taskNotification.allFailed', failed) }

  const parts: string[] = []
  if (done) parts.push(plural(t, 'settings.taskNotification.completedCount', done))
  if (failed) parts.push(plural(t, 'settings.taskNotification.failedCount', failed))
  if (cancelled) parts.push(plural(t, 'settings.taskNotification.cancelledCount', cancelled))
  return { title, body: parts.join(t('settings.taskNotification.separator')) }
}

/** Whether this build can raise a system notification at all. */
export async function taskNotificationsSupported() {
  try {
    return await invoke<boolean>('task_notification_supported')
  } catch {
    return false
  }
}

/** Shows one toast; resolves `false` when the platform declined or the app is not registered. */
export async function notifyTaskReminder(text: TaskReminderText) {
  if (!text.title.trim() && !text.body.trim()) return false
  try {
    return await invoke<boolean>('notify_task_result', { title: text.title, body: text.body })
  } catch {
    // A notification is never a reason to surface an error dialog for a finished batch.
    return false
  }
}
