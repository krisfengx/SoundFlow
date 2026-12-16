import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const source = readFileSync(
  fileURLToPath(new URL('../src/features/karaoke/steps/DownloadStep.vue', import.meta.url)),
  'utf8',
)

test('B 站二维码只在用户点击时获取', () => {
  // 进页面只读账号状态，不再顺手取票。
  assert.match(source, /onMounted\(\(\) => \{\s*void refreshAccountStatus\(true\)/)
  assert.doesNotMatch(source, /省掉一次「扫码登录」点击/)
  // 刷新状态、切换来源、退出登录都不再自动开新二维码。
  assert.doesNotMatch(source, /if \(manual && platform\.value === 'Bilibili' && !loggedIn\.value\.Bilibili\) void startQrSession\(\)/)
  assert.match(source, /if \(value !== 'Bilibili' \|\| loggedIn\.value\.Bilibili\) resetQrSession\(\)/)
  assert.doesNotMatch(source, /已退出登录，正在生成新的二维码/)
})

test('退出登录清掉旧二维码与「登录成功」残留', () => {
  assert.match(source, /function resetQrSession\(message = INITIAL_QR_STATE\.message\)/)
  assert.match(source, /qrTicket\.value = null/)
  assert.match(source, /qrState\.value = \{ phase: 'idle', message \}/)
  assert.match(source, /await accountBridge\.logout\(\)\s*resetQrSession\('已退出登录，请点击「获取二维码」重新登录'\)/)
  assert.match(source, /biliPresence\.value !== 'logged-in' && qrState\.value\.phase === 'success'/)
  // 退出登录时仍在飞的轮询结果不能把账号重新标成已登录。
  assert.match(source, /generation !== qrSessionGeneration \|\| ticket !== qrTicket\.value/)
})

test('二维码过期后不自续期，需用户再次点击', () => {
  assert.match(source, /qrDeadline\.value = 0/) // 停表即清零，倒计时不会自己续上
  assert.match(source, /phase === 'idle' \|\| qrState\.phase === 'expired' \|\| qrState\.phase === 'error'/)
  assert.match(source, /qrState\.phase === 'idle' \? '获取二维码' : '重新获取二维码'/)
  assert.match(source, /尚未获取二维码/)
})
