// 颜色纯函数：渲染引擎与预览组件共用，不依赖 DOM/Canvas。

import type { KRole, KStyle } from './types.ts'

export interface RolePalette {
  /** 唱过后的填充色 */
  sung: string
  /** 未唱部分的填充色 */
  unsung: string
  /** 描边色 */
  outline: string
  /** 注音色 */
  ruby: string
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function parseHex(input: string): [number, number, number, number] | null {
  const hex = String(input ?? '').trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(hex)) {
    return [
      parseInt(hex[0] + hex[0], 16),
      parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16),
      1,
    ]
  }
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      1,
    ]
  }
  if (/^[0-9a-f]{8}$/i.test(hex)) {
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      parseInt(hex.slice(6, 8), 16) / 255,
    ]
  }
  return null
}

function parseColor(input: string): [number, number, number, number] | null {
  const hex = parseHex(input)
  if (hex) return hex
  const match = String(input ?? '').trim().match(/^rgba?\(([^)]+)\)$/i)
  if (!match) return null
  const parts = match[1].split(/[,/\s]+/).filter(Boolean).map(Number)
  if (parts.length < 3 || parts.some(value => !Number.isFinite(value))) return null
  return [parts[0], parts[1], parts[2], parts.length > 3 ? clamp01(parts[3]) : 1]
}

/** 把十六进制颜色转成 rgba(...) 字符串；非法输入回退为不透明黑色。 */
export function hexToRgba(hex: string, alpha = 1): string {
  const rgb = parseHex(hex)
  const a = clamp01(alpha) * (rgb ? rgb[3] : 1)
  if (!rgb) return `rgba(0, 0, 0, ${Number(a.toFixed(4))})`
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Number(a.toFixed(4))})`
}

/** 线性混合两个 CSS 颜色（支持 #rgb/#rrggbb/#rrggbbaa 与 rgb()/rgba()）。 */
export function mixColor(a: string, b: string, t: number): string {
  const ca = parseColor(a) ?? [0, 0, 0, 1]
  const cb = parseColor(b) ?? [0, 0, 0, 1]
  const k = clamp01(t)
  const channel = (index: number) => Math.round(ca[index] + (cb[index] - ca[index]) * k)
  const alpha = ca[3] + (cb[3] - ca[3]) * k
  return `rgba(${channel(0)}, ${channel(1)}, ${channel(2)}, ${Number(alpha.toFixed(4))})`
}

/** 角色覆盖优先，其次取全局样式，最后给出稳定回退色。 */
export function roleColors(role: KRole | undefined, style: KStyle): RolePalette {
  return {
    sung: role?.color || style.primary || '#ffffff',
    unsung: role?.beforeColor || style.secondary || '#8c8c96',
    outline: role?.outline || style.outline || '#000000',
    ruby: role?.rubyColor || style.rubyColor || '#ffd966',
  }
}

/** 渐变填充的起止色；未开启渐变时返回 null。 */
export function gradientStops(style: KStyle): [string, string] | null {
  if (!Array.isArray(style?.gradient) || style.gradient.length !== 2) return null
  const [from, to] = style.gradient
  if (typeof from !== 'string' || typeof to !== 'string') return null
  return [from, to]
}
