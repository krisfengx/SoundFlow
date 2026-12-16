import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { KaraokeEvent, KaraokeTask } from '../src/features/karaoke/api.ts'
import {
  ACCOUNT_ACTIONS,
  INITIAL_QR_STATE,
  QR_CODES,
  QR_LOGIN_TIMEOUT_MS,
  QR_POLL_INTERVAL_MS,
  accountLabel,
  accountMessage,
  createWorkerAccountBridge,
  platformPresence,
  profileAvatar,
  qrCountdown,
  qrPollFromCode,
  reduceQrPoll,
  shouldStopPolling,
  statusFromPayload,
  youtubeLabel,
  youtubeMessage,
  youtubePresence,
  type StartKaraokeTask,
} from '../src/features/karaoke/engine/account.ts'

function fakeStart(
  payloadFor: (action: string, payload: Record<string, unknown>) => Record<string, unknown>,
  calls: { action: string; payload: Record<string, unknown> }[] = [],
): StartKaraokeTask {
  return async (action, payload, onEvent) => {
    calls.push({ action, payload })
    const event: KaraokeEvent = {
      type: 'task_done',
      payload: payloadFor(action, payload),
    }
    onEvent(event)
    return { taskId: `${action}_1`, stop: () => {} } as KaraokeTask
  }
}

describe('账号状态映射', () => {
  it('按 loggedIn 区分已登录与未登录', () => {
    assert.equal(statusFromPayload({ loggedIn: true }), 'logged-in')
    assert.equal(statusFromPayload({ loggedIn: false }), 'logged-out')
    assert.equal(statusFromPayload(null), 'error')
    assert.equal(statusFromPayload({}), 'error')
  })

  it('中文状态文案有明确回退，nav 失败时标注未验证', () => {
    assert.equal(accountLabel({ loggedIn: true, label: '已登录' }, 'logged-in'), '已登录')
    assert.equal(accountLabel({ loggedIn: true, label: '已登录', verified: false }, 'logged-in'), '已登录（未验证）')
    assert.equal(accountLabel({}, 'logged-out'), '未登录')
    assert.equal(accountLabel({}, 'error'), '检测失败')
    assert.equal(accountMessage({}, 'logged-out'), '尚未保存 Bilibili 登录信息，可扫码登录')
    assert.match(accountMessage({}, 'error'), /检测失败/)
  })

  it('下载资料里的昵称和头像可用', () => {
    const payload = {
      loggedIn: true,
      profile: { nickname: '测试用户', avatarDataUrl: 'data:image/png;base64,AA==', uid: '42', level: 5 },
    }
    assert.equal(profileAvatar(payload), 'data:image/png;base64,AA==')
    assert.equal(profileAvatar({ loggedIn: true, profile: { avatarUrl: 'https://example.com/avatar.png' } }), 'https://example.com/avatar.png')
    assert.equal(profileAvatar({ loggedIn: true, avatarUrl: 'https://example.com/top-level.png' }), 'https://example.com/top-level.png')
    assert.equal(profileAvatar({ loggedIn: false }), '')
  })

  it('倒计时不为负', () => {
    assert.equal(qrCountdown(1000, 0), 1)
    assert.equal(qrCountdown(1000, 2000), 0)
  })
})

describe('YouTube 账号状态', () => {
  it('映射未登录/已导入待验证；不做在线验证时不标已验证', () => {
    assert.equal(youtubePresence('未登录'), 'logged-out')
    assert.equal(youtubePresence('已导入，待验证'), 'imported')
    assert.equal(youtubePresence('已验证'), 'imported')
    assert.equal(youtubePresence('未知'), 'error')
    assert.equal(youtubePresence(undefined), 'unknown')
  })

  it('平台状态与文案从统一 payload 派生', () => {
    const payload = {
      loggedIn: true,
      youtube: { status: '已导入，待验证', label: '已导入，待验证', message: '未进行在线账号验证' },
    }
    assert.equal(platformPresence(payload, 'Bilibili'), 'logged-in')
    assert.equal(platformPresence(payload, 'YouTube'), 'imported')
    assert.match(youtubeLabel(payload.youtube, 'imported'), /待验证/)
    assert.match(youtubeMessage(payload.youtube, 'imported'), /未进行在线账号验证/)
    assert.match(youtubeMessage({}, 'logged-out'), /尚未保存 YouTube/)
  })
})

describe('扫码轮询状态机', () => {
  it('映射 B 站返回码', () => {
    assert.equal(qrPollFromCode(QR_CODES.waiting).phase, 'waiting')
    assert.equal(qrPollFromCode(QR_CODES.scanned).phase, 'scanned')
    assert.equal(qrPollFromCode(QR_CODES.expired).phase, 'expired')
    assert.equal(qrPollFromCode(QR_CODES.success).phase, 'success')
    assert.equal(qrPollFromCode(12345).phase, 'waiting')
    assert.match(qrPollFromCode(12345).message, /未知/)
  })

  it('等待→已扫码→成功且终态不再回退', () => {
    let state = INITIAL_QR_STATE
    state = reduceQrPoll(state, QR_CODES.waiting)
    assert.equal(state.phase, 'waiting')
    state = reduceQrPoll(state, QR_CODES.scanned)
    assert.equal(state.phase, 'scanned')
    state = reduceQrPoll(state, QR_CODES.success)
    assert.equal(state.phase, 'success')
    assert.equal(reduceQrPoll(state, QR_CODES.waiting).phase, 'success')
    assert.equal(shouldStopPolling(state), true)
  })

  it('过期和取消停止轮询，未知状态继续轮询（对齐参考项目）', () => {
    assert.equal(shouldStopPolling(reduceQrPoll(INITIAL_QR_STATE, QR_CODES.expired)), true)
    assert.equal(shouldStopPolling({ phase: 'cancelled', message: '已取消' }), true)
    assert.equal(shouldStopPolling(qrPollFromCode(999)), false)
    assert.equal(shouldStopPolling(qrPollFromCode(QR_CODES.waiting)), false)
  })

  it('轮询间隔与超时对齐参考项目', () => {
    assert.equal(QR_POLL_INTERVAL_MS, 1800)
    assert.equal(QR_LOGIN_TIMEOUT_MS, 180000)
  })
})

describe('worker 桥接', () => {
  it('使用约定的 action 名与 payload', async () => {
    const calls: { action: string; payload: Record<string, unknown> }[] = []
    const bridge = createWorkerAccountBridge(fakeStart((action) => {
      if (action === ACCOUNT_ACTIONS.status) return {
        loggedIn: true, label: '已登录', youtube: { status: '已导入，待验证' },
      }
      if (action === ACCOUNT_ACTIONS.qrTicket) return { qrcodeKey: 'key-1', imageDataUrl: 'data:image/png;base64,AA==' }
      if (action === ACCOUNT_ACTIONS.qrPoll) return { code: 0, message: '登录成功', success: true }
      if (action === ACCOUNT_ACTIONS.youtubeImportFile) return { status: '已导入，待验证', path: '/tmp/cookies.txt' }
      if (action === ACCOUNT_ACTIONS.youtubeImportBrowser) return { status: '已导入，待验证' }
      return { loggedOut: true }
    }, calls))
    const status = await bridge.accountStatus()
    assert.equal(statusFromPayload(status), 'logged-in')
    assert.equal(platformPresence(status, 'YouTube'), 'imported')
    const ticket = await bridge.qrTicket()
    assert.equal(ticket.qrcodeKey, 'key-1')
    const poll = await bridge.qrPoll('key-1')
    assert.equal(poll.code, QR_CODES.success)
    await bridge.logout()
    const imported = await bridge.youtubeImportFile('/tmp/cookies.txt')
    assert.equal(imported.status, '已导入，待验证')
    await bridge.youtubeImportBrowser('firefox')
    await bridge.youtubeLogout()
    assert.deepEqual(calls.map(call => call.action), [
      'account_status', 'account_qr_ticket', 'account_qr_poll', 'account_logout',
      'account_youtube_import_file', 'account_youtube_import_browser', 'account_youtube_logout',
    ])
    assert.deepEqual(calls[2].payload, { qrcodeKey: 'key-1' })
    assert.deepEqual(calls[4].payload, { path: '/tmp/cookies.txt' })
    assert.deepEqual(calls[5].payload, { browser: 'firefox' })
  })

  it('任务错误事件转成失败', async () => {
    const bridge = createWorkerAccountBridge(async (_action, _payload, onEvent) => {
      onEvent({ type: 'error', payload: { message: '未知 action' } })
      return { taskId: 'x', stop: () => {} } as KaraokeTask
    })
    await assert.rejects(() => bridge.accountStatus(), /未知 action/)
  })
})
