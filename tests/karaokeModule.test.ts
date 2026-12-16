import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { appRoutes } from '../src/router/routes.ts'
import { assetFromPath, karaokeStore } from '../src/features/karaoke/store.ts'

describe('Karaoke studio module', () => {
  it('registers the six-step workbench route', () => {
    const route = appRoutes.find(item => item.name === 'karaoke')
    assert.ok(route, 'missing /karaoke route')
    assert.equal(route?.path, '/karaoke')
  })

  it('clamps step navigation to the six workflow pages', () => {
    karaokeStore.setStep(-1)
    assert.equal(karaokeStore.step, 0)
    karaokeStore.setStep(99)
    assert.equal(karaokeStore.step, 5)
    karaokeStore.setStep(2)
    assert.equal(karaokeStore.step, 2)
  })

  it('hands assets forward and keeps instrumental tracks unique', () => {
    const video = assetFromPath('D:\\songs\\demo\\video.mp4')
    assert.equal(video.name, 'video.mp4')
    karaokeStore.handoff('video', video)
    assert.equal(karaokeStore.video?.path, video.path)

    karaokeStore.instrumental = []
    karaokeStore.addInstrumental(assetFromPath('/tmp/off.wav'))
    karaokeStore.addInstrumental(assetFromPath('/tmp/off.wav'))
    assert.equal(karaokeStore.instrumental.length, 1)
    karaokeStore.removeInstrumental('/tmp/off.wav')
    assert.equal(karaokeStore.instrumental.length, 0)
  })

  it('keeps a bounded, level-tagged log', () => {
    karaokeStore.clearLogs()
    karaokeStore.log('开始', 'info')
    karaokeStore.log('完成', 'ok')
    assert.deepEqual(karaokeStore.logs.map(line => line.level), ['info', 'ok'])
    for (let i = 0; i < 405; i += 1) karaokeStore.log(`line-${i}`)
    assert.equal(karaokeStore.logs.length, 400)
  })
})
