import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_DOWNLOAD_SETTINGS,
  downloadPayload,
  normalizeDownloadSettings,
} from '../src/features/karaoke/engine/downloadSettings.ts'

describe('下载设置', () => {
  it('默认值与参考软件一致：并发 3 / 超时 10 / 重试 3 / aria2c 开', () => {
    assert.deepEqual(DEFAULT_DOWNLOAD_SETTINGS, {
      concurrency: 3,
      timeoutSec: 10,
      retries: 3,
      useAria2c: true,
    })
  })

  it('越界值夹到区间内', () => {
    const settings = normalizeDownloadSettings({ concurrency: 99, timeoutSec: 0, retries: -5, useAria2c: 'yes' })
    assert.equal(settings.concurrency, 8)
    assert.equal(settings.timeoutSec, 1)
    assert.equal(settings.retries, 1)
    assert.equal(settings.useAria2c, true)
  })

  it('非法输入回落到默认值', () => {
    assert.deepEqual(normalizeDownloadSettings(null), DEFAULT_DOWNLOAD_SETTINGS)
    assert.deepEqual(normalizeDownloadSettings({ concurrency: 'x' }), DEFAULT_DOWNLOAD_SETTINGS)
  })

  it('payload 字段名与 worker 约定一致', () => {
    const payload = downloadPayload({ concurrency: 4, timeoutSec: 30, retries: 5, useAria2c: false })
    assert.deepEqual(payload, { concurrency: 4, timeoutSec: 30, retries: 5, useAria2c: false })
  })
})
