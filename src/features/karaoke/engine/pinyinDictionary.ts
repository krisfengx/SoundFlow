// 参考项目自带 pypinyin 的单字读音表（完整码位映射），转为可直接给 autoRuby 用的字典。
// 值取第一个读音，剥离声调记号并做 ü→v 归一化，保持和现有 PINYIN 字典风格一致。
import { PINYIN_DICT_RAW } from '../data/pinyinDict.ts'

const TONE_MARKS = /[\u0300-\u036f]/u

function stripTone(value: string): string {
  return value.normalize('NFD').replace(TONE_MARKS, '').normalize('NFC').toLowerCase()
}

const dictionary: Record<string, string> = {}
for (const [code, readings] of Object.entries(PINYIN_DICT_RAW)) {
  const char = String.fromCodePoint(Number(code))
  const first = String(readings ?? '').split(',')[0]?.trim()
  if (!char || !first) continue
  dictionary[char] = stripTone(first).replace(/ü/g, 'v')
}

export function pinyinDictionary(): Record<string, string> {
  return dictionary
}

export function pinyinForChar(char: string): string | undefined {
  return dictionary[char]
}
