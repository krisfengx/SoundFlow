// 原生 Skia 导出 payload 构造的纯逻辑单测。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildNativeExportPayload,
  isNativeBackend,
  NATIVE_EXPORT_ACTION,
} from '../src/features/karaoke/engine/nativeExport.ts'

const track = { id: 't1', name: '测试', lines: [], roles: [] } as any
const style = { fontSize: 40 } as any

function base() {
  return {
    track,
    style,
    times: [0, 1000, 2000],
    width: 1920,
    height: 1080,
    fps: 30,
    outDir: 'data/outputs/subs',
    encoder: 'nvenc',
    codec: 'h264',
    crf: 18,
    preset: 'medium',
  }
}

test('payload 包含 native 后端标识与全部导出参数', () => {
  const payload = buildNativeExportPayload(base())
  assert.equal(payload.backend, 'native')
  assert.equal(payload.encoder, 'nvenc')
  assert.equal(payload.fps, 30)
  assert.deepEqual(payload.times, [0, 1000, 2000])
  assert.equal(NATIVE_EXPORT_ACTION, 'subtitle_export_native')
})

test('payload 夹住非法宽高/fps，保留可选音频与字体字段', () => {
  const payload = buildNativeExportPayload({
    ...base(), width: 99999, height: 0, fps: 999,
    audioPath: 'data/audio.wav', fontPath: 'C:/Windows/Fonts/simhei.ttf',
    framesTaskId: 'native_1', keepFrames: true,
  })
  assert.equal(payload.width, 7680)
  assert.equal(payload.height, 16)
  assert.equal(payload.fps, 120)
  assert.equal(payload.audioPath, 'data/audio.wav')
  assert.equal(payload.fontPath, 'C:/Windows/Fonts/simhei.ttf')
  assert.equal(payload.framesTaskId, 'native_1')
  assert.equal(payload.keepFrames, true)
})

test('空 times 与缺 track/style 抛中文错误', () => {
  assert.throws(() => buildNativeExportPayload({ ...base(), times: [] }), /times/)
  assert.throws(() => buildNativeExportPayload({ ...base(), track: null as any }), /track/)
})

test('isNativeBackend 识别 worker 回报', () => {
  assert.equal(isNativeBackend('skia-native'), true)
  assert.equal(isNativeBackend('gpu'), false)
  assert.equal(isNativeBackend(undefined), false)
})
