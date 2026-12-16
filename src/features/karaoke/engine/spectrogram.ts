// 声谱图计算：把解码后的单声道 PCM 转成「列 × 频带」的 8bit 强度矩阵。
// 纯计算，不依赖 DOM / Vue，便于单测；解码与绘制由调用方负责。

/** 原地基 2 FFT（radix-2，输入长度必须是 2 的幂）。 */
export function fftInPlace(re: Float32Array, im: Float32Array): void {
  const n = re.length
  if (n <= 1) return
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr
      const ti = im[i]; im[i] = im[j]; im[j] = ti
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = -2 * Math.PI / len
    const wRe = Math.cos(angle)
    const wIm = Math.sin(angle)
    for (let i = 0; i < n; i += len) {
      let curRe = 1
      let curIm = 0
      for (let k = 0; k < len / 2; k += 1) {
        const aRe = re[i + k]
        const aIm = im[i + k]
        const bRe = re[i + k + len / 2] * curRe - im[i + k + len / 2] * curIm
        const bIm = re[i + k + len / 2] * curIm + im[i + k + len / 2] * curRe
        re[i + k] = aRe + bRe
        im[i + k] = aIm + bIm
        re[i + k + len / 2] = aRe - bRe
        im[i + k + len / 2] = aIm - bIm
        const nextRe = curRe * wRe - curIm * wIm
        curIm = curRe * wIm + curIm * wRe
        curRe = nextRe
      }
    }
  }
}

export interface SpectrogramData {
  /** 每列的频带强度，0-255，行优先：columns[col][band] */
  columns: Uint8Array[]
  /** 频带数 */
  bands: number
  /** 采样率（用于画频率刻度） */
  sampleRate: number
  /** 每列代表的时间跨度（毫秒） */
  hopMs: number
}

export interface SpectrogramOptions {
  /** FFT 窗长，必须是 2 的幂 */
  windowSize?: number
  /** 相邻窗跳距（采样点） */
  hop?: number
  /** 输出频带数 */
  bands?: number
  /** 最多输出多少列（超出时按 hop 自动放大） */
  maxColumns?: number
  sampleRate?: number
}

/** 对数频率分带，低频更细，贴近听感。 */
function bandEdges(bands: number, binCount: number): Int32Array {
  const edges = new Int32Array(bands + 1)
  const minBin = 1
  const maxBin = binCount - 1
  for (let index = 0; index <= bands; index += 1) {
    const t = index / bands
    edges[index] = Math.min(maxBin, Math.max(minBin, Math.round(minBin * Math.pow(maxBin / minBin, t))))
  }
  return edges
}

/**
 * 计算声谱图。samples 为 -1..1 的单声道 PCM。
 * 返回按列存储的 8bit 强度，绘制侧只需按时间取列。
 */
export function computeSpectrogram(samples: Float32Array, options: SpectrogramOptions = {}): SpectrogramData {
  const windowSize = options.windowSize ?? 512
  const bands = options.bands ?? 96
  const maxColumns = options.maxColumns ?? 2400
  const sampleRate = options.sampleRate ?? 22050
  const total = samples.length
  const baseHop = options.hop ?? Math.max(64, Math.floor(windowSize / 4))
  const hop = Math.max(baseHop, Math.ceil(total / Math.max(1, maxColumns)))
  const columns: Uint8Array[] = []
  if (!total) return { columns, bands, sampleRate, hopMs: 0 }

  const window = new Float32Array(windowSize)
  for (let index = 0; index < windowSize; index += 1) {
    // Hann 窗，减少频谱泄漏
    window[index] = 0.5 - 0.5 * Math.cos(2 * Math.PI * index / (windowSize - 1))
  }
  const re = new Float32Array(windowSize)
  const im = new Float32Array(windowSize)
  const edges = bandEdges(bands, windowSize / 2)

  let maxMagnitude = 1e-9
  const raw: Float32Array[] = []
  for (let start = 0; start + windowSize <= total; start += hop) {
    for (let index = 0; index < windowSize; index += 1) {
      re[index] = samples[start + index] * window[index]
      im[index] = 0
    }
    fftInPlace(re, im)
    const column = new Float32Array(bands)
    for (let band = 0; band < bands; band += 1) {
      const from = edges[band]
      const to = Math.max(from + 1, edges[band + 1])
      let sum = 0
      for (let bin = from; bin < to && bin < windowSize / 2; bin += 1) {
        sum += Math.sqrt(re[bin] * re[bin] + im[bin] * im[bin])
      }
      const value = sum / (to - from)
      column[band] = value
      if (value > maxMagnitude) maxMagnitude = value
    }
    raw.push(column)
  }

  // 对数压缩到 0-255，避免弱频段被强频段压平
  const scale = 255 / Math.log1p(maxMagnitude)
  for (const column of raw) {
    const out = new Uint8Array(bands)
    for (let band = 0; band < bands; band += 1) {
      out[band] = Math.max(0, Math.min(255, Math.round(Math.log1p(column[band]) * scale)))
    }
    columns.push(out)
  }
  return {
    columns,
    bands,
    sampleRate,
    hopMs: (hop / sampleRate) * 1000,
  }
}

/** 从 AudioBuffer 取单声道混合数据（多声道取平均）。 */
export function mixdownToMono(buffer: AudioBuffer): Float32Array {
  const channels = buffer.numberOfChannels
  const length = buffer.length
  const out = new Float32Array(length)
  for (let channel = 0; channel < channels; channel += 1) {
    const data = buffer.getChannelData(channel)
    for (let index = 0; index < length; index += 1) out[index] += data[index]
  }
  if (channels > 1) {
    for (let index = 0; index < length; index += 1) out[index] /= channels
  }
  return out
}

/** 简单线性重采样到目标采样率，降低 FFT 成本。 */
export function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (!samples.length || fromRate <= 0 || toRate <= 0 || fromRate === toRate) return samples
  const ratio = fromRate / toRate
  const length = Math.max(1, Math.floor(samples.length / ratio))
  const out = new Float32Array(length)
  for (let index = 0; index < length; index += 1) {
    const position = index * ratio
    const left = Math.floor(position)
    const right = Math.min(samples.length - 1, left + 1)
    const frac = position - left
    out[index] = samples[left] * (1 - frac) + samples[right] * frac
  }
  return out
}
