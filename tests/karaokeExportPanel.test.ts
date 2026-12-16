import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildExportPayload,
  formatEta,
  normalizeEncoder,
} from '../src/features/karaoke/engine/exportOptions.ts'

test('normalizeEncoder accepts v2 values and legacy ffmpeg names', () => {
  assert.equal(normalizeEncoder('cpu'), 'cpu')
  assert.equal(normalizeEncoder('auto'), 'auto')
  assert.equal(normalizeEncoder('nvenc'), 'nvenc')
  assert.equal(normalizeEncoder('QSV'), 'qsv')
  assert.equal(normalizeEncoder('amf'), 'amf')
  assert.equal(normalizeEncoder('VideoToolbox'), 'videotoolbox')
  assert.equal(normalizeEncoder('nvidia'), 'nvenc')
  assert.equal(normalizeEncoder('h264_nvenc'), 'nvenc')
  assert.equal(normalizeEncoder('libx265'), 'cpu')
})

test('normalizeEncoder falls back to cpu for empty, unknown and non-string values', () => {
  assert.equal(normalizeEncoder(''), 'cpu')
  assert.equal(normalizeEncoder('  '), 'cpu')
  assert.equal(normalizeEncoder('mystery-encoder'), 'cpu')
  assert.equal(normalizeEncoder(undefined), 'cpu')
  assert.equal(normalizeEncoder(null), 'cpu')
  assert.equal(normalizeEncoder(42), 'cpu')
})

test('buildExportPayload maps the full option set', () => {
  const payload = buildExportPayload({
    lrcText: '[00:01.00]你好',
    enhancedLrc: '[00:01.00]{x1}你好',
    background: '/tmp/bg.mp4',
    template: '全局默认',
    outDir: '/tmp/out',
    encoder: 'nvidia',
    codec: 'h265',
    crf: 23,
    preset: 'slow',
    fps: 120,
    workers: 8,
    backend: 'cpu',
    range: { startMs: 1500, endMs: 9250 },
    keepIntermediates: true,
  })
  assert.deepEqual(payload, {
    lrcText: '[00:01.00]你好',
    enhancedLrc: '[00:01.00]{x1}你好',
    background: '/tmp/bg.mp4',
    template: '全局默认',
    outDir: '/tmp/out',
    encoder: 'nvenc',
    codec: 'hevc',
    crf: 23,
    preset: 'slow',
    fps: 120,
    workers: 8,
    backend: 'cpu',
    keepIntermediates: true,
    range: { startMs: 1500, endMs: 9250 },
  })
  assert.ok(!('trackJson' in payload))
})

test('buildExportPayload preserves workers=auto and omits optional fields', () => {
  const payload = buildExportPayload({ lrcText: '', workers: 'auto' })
  assert.equal(payload.workers, 'auto')
  assert.equal(payload.encoder, 'cpu')
  assert.equal(payload.codec, 'h264')
  assert.equal(payload.backend, 'gpu')
  assert.equal(payload.keepIntermediates, false)
  assert.ok(!('range' in payload))
  assert.ok(!('enhancedLrc' in payload))
})

test('buildExportPayload normalizes invalid numbers and ranges', () => {
  const payload = buildExportPayload({
    crf: 999,
    preset: 'not-a-preset',
    fps: 24,
    workers: -5,
    backend: 'svg',
    range: { startMs: 10000, endMs: 3000 },
  })
  assert.equal(payload.crf, 51)
  assert.equal(payload.preset, 'medium')
  assert.equal(payload.fps, 60)
  assert.equal(payload.workers, 1)
  assert.equal(payload.backend, 'gpu')
  assert.ok(!('range' in payload))
})

test('buildExportPayload coerces numeric strings and clamps workers', () => {
  const payload = buildExportPayload({ crf: '18.6', fps: '30', workers: '999', range: { startMs: 0, endMs: 2000 } })
  assert.equal(payload.crf, 19)
  assert.equal(payload.fps, 30)
  assert.equal(payload.workers, 64)
  assert.deepEqual(payload.range, { startMs: 0, endMs: 2000 })
})

test('formatEta handles sub-minute, minute and hour values', () => {
  assert.equal(formatEta(0), '0 秒')
  assert.equal(formatEta(12.4), '12 秒')
  assert.equal(formatEta(59.4), '59 秒')
  assert.equal(formatEta(59.6), '1 分')
  assert.equal(formatEta(65), '1 分 5 秒')
  assert.equal(formatEta(180), '3 分')
  assert.equal(formatEta(3720), '1 小时 2 分')
  assert.equal(formatEta(7200), '2 小时')
})

test('formatEta shows placeholder for invalid or negative values', () => {
  assert.equal(formatEta(NaN), '计算中…')
  assert.equal(formatEta(Infinity), '计算中…')
  assert.equal(formatEta(-1), '计算中…')
  assert.equal(formatEta('abc'), '计算中…')
})
