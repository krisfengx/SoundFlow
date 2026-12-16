import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ALIGN_LABEL_WIDTH,
  ALIGN_MAX_PPS,
  ALIGN_MIN_PPS,
  ALIGN_RIGHT_RESERVED,
  ALIGN_ZOOM_SLIDER_MAX,
  ALIGN_ZOOM_SLIDER_MIN,
  alignCardMode,
  alignExportDurationMs,
  alignExportKind,
  alignExportLabel,
  alignMaterialStatus,
  assetChipLabel,
  audioShiftMs,
  autoAlignStatusText,
  clampViewStart,
  fitPixelsPerSecond,
  formatClock,
  formatOffset,
  headModeEnabled,
  offsetTrack,
  plotWidth,
  ppsToSlider,
  resolveHeadMode,
  rulerLabel,
  rulerStepSeconds,
  rulerTicks,
  sliderToPps,
  timeToX,
  videoShiftMs,
  visibleSeconds,
  waveformResolution,
  xToTime,
} from '../src/features/karaoke/engine/alignView.ts'

describe('对齐视图几何', () => {
  it('绘图区扣掉标签列与右侧留白', () => {
    assert.equal(plotWidth(1000), 1000 - ALIGN_LABEL_WIDTH - ALIGN_RIGHT_RESERVED)
    assert.equal(plotWidth(100), 1)
  })

  it('适应窗口时固定展示 15 秒（参考软件口径）', () => {
    const pps = fitPixelsPerSecond(1000)
    const plot = plotWidth(1000)
    assert.ok(Math.abs(visibleSeconds(plot, pps) - 15) < 0.001)
  })

  it('时间与像素互为反函数', () => {
    const pps = 80
    const left = ALIGN_LABEL_WIDTH
    const x = timeToX(12.5, left, 3, pps)
    assert.equal(x, left + (12.5 - 3) * pps)
    assert.ok(Math.abs(xToTime(x, left, 3, pps) - 12.5) < 1e-9)
  })

  it('标尺步长保证标签不重叠，刻度覆盖当前视图', () => {
    assert.equal(rulerStepSeconds(120), 1)
    assert.equal(rulerStepSeconds(20), 5)
    assert.equal(rulerStepSeconds(2), 60)
    const ticks = rulerTicks(10, 15, 5)
    assert.deepEqual(ticks.slice(0, 3), [10, 15, 20])
    assert.equal(rulerLabel(2.5, 0.5), '2.5s')
    assert.equal(rulerLabel(30, 15), '30s')
  })

  it('视图左边界不会越过 0 或滚过末尾', () => {
    assert.equal(clampViewStart(-5, 100, 15), 0)
    assert.equal(clampViewStart(200, 100, 15), 85)
    assert.equal(clampViewStart(40, 100, 15), 40)
  })
})

describe('偏移语义（移动目标轨道）', () => {
  it('对齐字幕视频时只移动视频轨，对齐原唱音源时只移动音源轨', () => {
    assert.equal(offsetTrack('subtitle'), 'video')
    assert.equal(offsetTrack('vocals'), 'audio')
    assert.equal(videoShiftMs(-4893, 'subtitle'), -4893)
    assert.equal(audioShiftMs(-4893, 'subtitle'), 0)
    assert.equal(videoShiftMs(-4893, 'vocals'), 0)
    assert.equal(audioShiftMs(-4893, 'vocals'), -4893)
  })

  it('偏移显示为 +0.000s / -4.893s', () => {
    assert.equal(formatOffset(0), '+0.000s')
    assert.equal(formatOffset(4893), '+4.893s')
    assert.equal(formatOffset(-4893), '-4.893s')
    assert.equal(formatOffset(Number.NaN), '+0.000s')
  })
})

describe('片头档位随偏移符号切换', () => {
  it('视频提前只能裁剪，视频延后只能补画面', () => {
    assert.equal(headModeEnabled('crop', -1200), true)
    assert.equal(headModeEnabled('black', -1200), false)
    assert.equal(headModeEnabled('crop', 1200), false)
    assert.equal(headModeEnabled('white', 1200), true)
  })

  it('切换符号后自动落到可用档位，并记住上次的补画面档位', () => {
    assert.equal(resolveHeadMode('black', -1200), 'crop')
    assert.equal(resolveHeadMode('crop', 1200, 'white'), 'white')
    assert.equal(resolveHeadMode('crop', 1200, 'crop'), 'black')
    assert.equal(resolveHeadMode('white', 0, 'black'), 'white')
  })
})

describe('导出模式与时长', () => {
  it('对齐原唱音源导出 WAV，对齐字幕视频导出 MP4', () => {
    assert.equal(alignExportKind('vocals'), 'wav')
    assert.equal(alignExportKind('subtitle'), 'video')
    assert.equal(alignExportLabel('vocals'), '导出对齐 WAV  Ctrl+S')
    assert.equal(alignExportLabel('subtitle'), '导出对齐视频  Ctrl+S')
  })

  it('视频时长随视频位移增减（截图：3:58.250 - 4.893s）', () => {
    const duration = alignExportDurationMs({
      target: 'subtitle', videoMs: 238250, audioMs: 238250, offsetMs: -4893,
    })
    assert.equal(duration, 233357)
  })

  it('音频时长随音源位移增减', () => {
    assert.equal(alignExportDurationMs({
      target: 'vocals', videoMs: 238250, audioMs: 238250, offsetMs: 0,
    }), 238250)
    assert.equal(alignExportDurationMs({
      target: 'vocals', videoMs: 238250, audioMs: 238250, offsetMs: 1200,
    }), 239450)
  })

  it('尾裁点取更短的一段，时长未知返回 null', () => {
    assert.equal(alignExportDurationMs({
      target: 'subtitle', videoMs: 238250, audioMs: 238250, offsetMs: 0, trimEndMs: 120000,
    }), 120000)
    assert.equal(alignExportDurationMs({
      target: 'subtitle', videoMs: 0, audioMs: 0, offsetMs: 0,
    }), null)
    assert.equal(alignExportDurationMs({
      target: 'vocals', videoMs: 1000, audioMs: 1000, offsetMs: -2000,
    }), null)
  })

  it('片尾「找到音频末尾」把视频裁到音频结束', () => {
    assert.equal(alignExportDurationMs({
      target: 'subtitle', videoMs: 300000, audioMs: 238250, offsetMs: 0, tailMode: 'audio-end',
    }), 238250)
  })
})

describe('工具栏缩放滑杆', () => {
  it('滑杆两端对上 pps 两端', () => {
    assert.equal(sliderToPps(ALIGN_ZOOM_SLIDER_MIN), ALIGN_MIN_PPS)
    assert.ok(Math.abs(sliderToPps(ALIGN_ZOOM_SLIDER_MAX) - ALIGN_MAX_PPS) < 1e-6)
  })

  it('对数映射：中点是几何平均而非算术平均', () => {
    const middle = sliderToPps((ALIGN_ZOOM_SLIDER_MIN + ALIGN_ZOOM_SLIDER_MAX) / 2)
    assert.ok(Math.abs(middle - Math.sqrt(ALIGN_MIN_PPS * ALIGN_MAX_PPS)) < 1e-6)
    // 相邻两格的比例变化一致
    const ratioA = sliderToPps(2) / sliderToPps(1)
    const ratioB = sliderToPps(400) / sliderToPps(399)
    assert.ok(Math.abs(ratioA - ratioB) < 1e-3)
  })

  it('ppsToSlider 是 sliderToPps 的逆运算', () => {
    for (const slider of [1, 120, 400, 800]) {
      assert.equal(ppsToSlider(sliderToPps(slider)), slider)
    }
    assert.equal(ppsToSlider(0), ALIGN_ZOOM_SLIDER_MIN)
    assert.equal(ppsToSlider(99999), ALIGN_ZOOM_SLIDER_MAX)
  })

  it('默认 120 px/s 落在滑杆偏放大的一侧', () => {
    // 120 远大于几何中点 24.5 px/s，所以滑杆值应在中位右侧。
    const slider = ppsToSlider(120)
    assert.ok(slider > 500 && slider < 650, `实际 ${slider}`)
  })
})

describe('波形峰值分辨率', () => {
  it('3:58 歌曲按每秒 80 点生成，约 19040 点（不再固定 4000 点）', () => {
    assert.equal(waveformResolution(238250), 19060)
  })

  it('短素材不少于 4000 点，超长素材不超过后端上限', () => {
    assert.equal(waveformResolution(1000), 4000)
    assert.equal(waveformResolution(2000000), 120000)
    assert.equal(waveformResolution(0), 4000)
    assert.equal(waveformResolution(Number.POSITIVE_INFINITY), 4000)
  })
})

describe('素材输入区', () => {
  it('三态由已导入数量决定', () => {
    assert.equal(alignCardMode(false, false), 'empty')
    assert.equal(alignCardMode(true, false), 'ready')
    assert.equal(alignCardMode(false, true), 'ready')
    assert.equal(alignCardMode(true, true), 'chip')
  })

  it('状态文案与「清空」可见性', () => {
    const empty = alignMaterialStatus(false, false)
    assert.equal(empty.text, '① 先导入素材')
    assert.equal(empty.tone, 'warn')
    assert.equal(empty.clearVisible, false)

    const halfVideo = alignMaterialStatus(true, false)
    assert.equal(halfVideo.text, '● 已导入 1/2 · 还差原唱音频')
    assert.equal(halfVideo.clearVisible, true)

    const halfAudio = alignMaterialStatus(false, true)
    assert.equal(halfAudio.text, '● 已导入 1/2 · 还差字幕视频')

    const full = alignMaterialStatus(true, true)
    assert.equal(full.text, '已导入 2/2')
    assert.equal(full.tone, 'muted')
  })

  it('chip 文案保留完整时长', () => {
    assert.equal(assetChipLabel('爱在西元前-周杰伦.mp4', 238250), '爱在西元前-周杰伦.mp4 · 3:58.250')
    assert.equal(assetChipLabel('a.wav', undefined), 'a.wav · 时长未知')
    assert.equal(assetChipLabel('', 0), '未选择文件 · 时长未知')
  })

  it('时长格式化补零到毫秒', () => {
    assert.equal(formatClock(4000), '0:04.000')
    assert.equal(formatClock(238250), '3:58.250')
    assert.equal(formatClock(-1), '时长未知')
  })

  it('自动对齐状态只报置信度', () => {
    assert.equal(autoAlignStatusText(0.97), '自动对齐完成，置信度 97%')
    assert.equal(autoAlignStatusText(97), '自动对齐完成，置信度 97%')
    assert.equal(autoAlignStatusText(Number.NaN), '自动对齐完成，置信度 0%')
  })
})

describe('单张素材卡的态', () => {
  it('两样齐了都是 chip；只导入一半时有文件的那张 ready、空的仍 empty', async () => {
    const { alignZoneMode } = await import('../src/features/karaoke/engine/alignView.ts')
    assert.equal(alignZoneMode(true, true), 'chip')
    assert.equal(alignZoneMode(false, true), 'chip')
    assert.equal(alignZoneMode(true, false), 'ready')
    assert.equal(alignZoneMode(false, false), 'empty')
  })
})
