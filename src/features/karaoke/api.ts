// 工作台到后台 worker 的唯一通道。
// 每个步骤用 startKaraokeTask 启动任务并只接收自己 taskId 的事件，互不串台。
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

export interface KaraokeEvent {
  type: string
  taskId?: string
  payload?: Record<string, any>
}

export interface KaraokeTask {
  taskId: string
  /** 只停止监听，后台任务继续跑（用于 fire-and-forget 任务）。 */
  stop: () => void
  /** 停止监听并请求后台取消任务。 */
  cancel: () => void
}

/** 正在占用运行时锁的音频任务；插件更新/安装前用它做前置检查。 */
const activeKaraokeTasks = new Set<string>()
let trackingListener: UnlistenFn | undefined
let trackingPromise: Promise<void> | undefined

/** 独立于各组件监听器：即使组件 stop() 不再监听，也能在任务终止时释放活跃标记。 */
async function ensureTaskTracking(): Promise<void> {
  if (trackingListener) return
  if (!trackingPromise) {
    trackingPromise = listen<KaraokeEvent>('pymss://worker-event', (ev) => {
      const taskId = ev.payload?.taskId
      if (!taskId || !activeKaraokeTasks.has(taskId)) return
      if (['task_done', 'error', 'task_cancelled'].includes(String(ev.payload?.type))) {
        activeKaraokeTasks.delete(taskId)
      }
    }).then((unlisten) => { trackingListener = unlisten }).finally(() => { trackingPromise = undefined })
  }
  await trackingPromise
}

export function hasActiveKaraokeTask(): boolean {
  return activeKaraokeTasks.size > 0
}

export async function cancelKaraokeTask(taskId: string): Promise<void> {
  try {
    await invoke('cancel_task', { taskId })
  } catch {
    // 任务可能已经结束，取消失败不影响后续。
  }
}

export async function startKaraokeTask(
  action: string,
  payload: Record<string, unknown>,
  onEvent: (event: KaraokeEvent) => void,
): Promise<KaraokeTask> {
  const taskId = `karaoke_${action}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  activeKaraokeTasks.add(taskId)
  await ensureTaskTracking().catch(() => { /* 跟踪失败不阻塞任务 */ })
  const unlisten: UnlistenFn = await listen<KaraokeEvent>('pymss://worker-event', (ev) => {
    if (ev.payload?.taskId !== taskId) return
    onEvent(ev.payload)
  })
  try {
    await invoke('start_karaoke_task', { payload: { ...payload, taskId, action } })
  } catch (error) {
    activeKaraokeTasks.delete(taskId)
    unlisten()
    throw error
  }
  return {
    taskId,
    stop: () => unlisten(),
    cancel: () => {
      unlisten()
      void cancelKaraokeTask(taskId)
    },
  }
}

export async function pickMediaFiles(): Promise<string[]> {
  return await invoke<string[]>('pick_media_files')
}

/** 音频合成素材：音频或视频 / 音频 / 视频 三个过滤器，多选。 */
export async function pickMergeMediaFiles(): Promise<string[]> {
  return await invoke<string[]>('pick_merge_media_files')
}

export async function pickAudioFile(): Promise<string | null> {
  return await invoke<string | null>('pick_single_audio_file')
}

/** 原唱音源：音频或视频都可选（参考项目用 mp4 作对齐音源）。 */
export async function pickMediaFile(): Promise<string | null> {
  return await invoke<string | null>('pick_single_media_file')
}

export async function pickOutputFolder(): Promise<string | null> {
  return await invoke<string | null>('pick_output_folder')
}

export async function revealDirectory(path: string): Promise<void> {
  await invoke('reveal_directory', { path })
}

/** 与上游 _open_align_output_dir 一致：目录不存在时先创建再打开。 */
export async function revealDirectoryCreating(path: string): Promise<void> {
  await invoke('reveal_path', { path, create_directory: true })
}

export function eventMessage(event: KaraokeEvent): string {
  return String(event.payload?.message ?? event.payload?.error ?? '')
}

export function eventResults<T>(event: KaraokeEvent): T[] {
  const results = event.payload?.results
  return Array.isArray(results) ? results as T[] : []
}
