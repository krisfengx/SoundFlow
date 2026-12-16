import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_OUTPUT_NAME_TEMPLATE,
  buildOutputFileName,
  presetForSize,
  resolutionFor,
} from '../src/features/karaoke/engine/exportNaming.ts'

describe('导出命名', () => {
  it('默认模板用素材名生成 *_yurika出力.mp4', () => {
    const name = buildOutputFileName(DEFAULT_OUTPUT_NAME_TEMPLATE, { sourceName: 'D:/media/爱在西元前.mp4' })
    assert.equal(name, '爱在西元前_yurika出力.mp4')
  })

  it('支持全部占位符并清理非法字符', () => {
    const name = buildOutputFileName('{video_name}-{audio_name}-{track_name}', {
      videoName: 'C:/media/a.mp4',
      audioName: 'c:d.wav',
      trackName: 'e?f',
      sourceName: 'src.mp4',
    })
    // 路径只取文件名部分（a.mp4 → a），非法字符替换成下划线
    assert.equal(name, 'a-c_d-e_f.mp4')
  })

  it('缺少素材时回落到未命名，且自动补 .mp4', () => {
    assert.equal(buildOutputFileName('', {}), '未命名_yurika出力.mp4')
    assert.equal(buildOutputFileName('custom', {}), 'custom.mp4')
    assert.equal(buildOutputFileName('already.mp4', {}), 'already.mp4')
  })
})

describe('分辨率档位', () => {
  it('固定档位返回标准尺寸', () => {
    assert.deepEqual(resolutionFor('1080p'), { width: 1920, height: 1080, exact: true })
    assert.deepEqual(resolutionFor('720p'), { width: 1280, height: 720, exact: true })
    assert.deepEqual(resolutionFor('4k'), { width: 3840, height: 2160, exact: true })
  })

  it('跟随原视频与 2× 使用原尺寸并偶数化', () => {
    assert.deepEqual(resolutionFor('source', 1919, 1079), { width: 1918, height: 1078, exact: true })
    assert.deepEqual(resolutionFor('source2x', 1280, 720), { width: 2560, height: 1440, exact: true })
  })

  it('未知原尺寸回落到 1920×1080，自定义档位不强制', () => {
    assert.deepEqual(resolutionFor('source', 0, 0), { width: 1920, height: 1080, exact: true })
    assert.deepEqual(resolutionFor('custom', 1000, 500), { width: 1000, height: 500, exact: false })
  })

  it('由尺寸反推档位', () => {
    assert.equal(presetForSize(1920, 1080), '1080p')
    assert.equal(presetForSize(1000, 500), 'custom')
  })
})
