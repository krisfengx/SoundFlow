import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  assignRoleByParentheses,
  autoRuby,
  evenLine,
  formatLrcTime,
  fromJson,
  moveBoundary,
  normalizeTrack,
  parseLrc,
  parseNicokara,
  punchChar,
  removeLine,
  shiftTrack,
  toEnhancedLrc,
  toJson,
} from '../src/features/karaoke/engine/timing.ts'
import {
  AI_MODEL_OPTIONS,
  AI_TIMING_ACTION,
  buildAiTimingPayload,
  parseAiTimingResult,
} from '../src/features/karaoke/engine/aiTiming.ts'
import type { KTrack } from '../src/features/karaoke/engine/types.ts'

const baseTrack = () => parseLrc('[00:01.00]abcde\n[00:03.00]fg\n')

describe('增强 LRC 解析与导出', () => {
  it('逐字解析并往返增强 LRC', () => {
    const source = '[ti:测试]\n[00:01.00]<00:01.00>你<00:01.25>好<00:02.00>世<00:02.30>界\n'
    const track = parseLrc(source)
    assert.equal(track.name, '测试')
    assert.equal(track.lines.length, 1)
    const line = track.lines[0]
    assert.deepEqual(line.chars.map(char => char.char), ['你', '好', '世', '界'])
    assert.deepEqual(line.chars.map(char => char.start), [1000, 1250, 2000, 2300])
    assert.equal(line.start, 1000)

    const lrc = toEnhancedLrc(track)
    assert.match(lrc, /\[00:01\.00\]<00:01\.00>你<00:01\.25>好<00:02\.00>世<00:02\.30>界/)
    const again = parseLrc(lrc)
    assert.deepEqual(again.lines[0].chars.map(char => char.start), [1000, 1250, 2000, 2300])
  })

  it('普通 LRC 按字数均摊行区间', () => {
    const track = parseLrc('[00:01.00]你好\n[00:03.00]世界\n')
    assert.equal(track.lines.length, 2)
    assert.deepEqual(track.lines[0].chars.map(char => [char.start, char.end]), [[1000, 2000], [2000, 3000]])
    assert.equal(track.lines[0].end, 3000)
  })

  it('兼容多时间戳、offset、重复行、@Ruby 注释与空行', () => {
    const source = [
      '[offset:200]',
      '[00:01.00][00:03.00]重复',
      '[00:05.00]@Ruby あ=ア',
      '[00:06.00]*',
      '',
      '@Ruby い=イ',
    ].join('\n')
    const track = parseLrc(source)
    assert.deepEqual(track.lines.map(line => line.start), [800, 2800, 5800])
    assert.deepEqual(track.lines[0].chars.map(char => char.char), ['重', '复'])
    assert.equal(track.lines[1].chars[0].char, '重')
    assert.equal(formatLrcTime(1250), '00:01.25')
    assert.equal(formatLrcTime(-1), '00:00.00')
  })
})

describe('Nicokara 变体', () => {
  it('解析角色标签、Shared 共享块、@Ruby 注音与停顿符', () => {
    const source = [
      '[T1][00:01.00]<00:01.00>あ<00:01.40>い',
      '[v2][00:03.00]<00:03.00>Shared う<00:03.40>え',
      '@Ruby あ=ア い=イ',
      '[00:05.00]<00:05.00>^',
    ].join('\n')
    const track = parseNicokara(source)
    assert.equal(track.lines.length, 3)
    assert.deepEqual(track.lines[0].chars.map(char => char.role), ['T1', 'T1'])
    assert.equal(track.lines[0].chars[0].ruby, 'ア')
    assert.deepEqual(track.lines[1].chars.map(char => char.role), ['T2', 'T2'])
    assert.equal(track.lines[1].chars[0].char, 'う')
    assert.equal(track.lines[2].chars[0].pause, true)
  })

  it('无法识别的字段降级为普通字符而不抛异常', () => {
    const track = parseNicokara('[00:01.00]<00:01.00>??<00:01.30>[unknown]文字\n')
    assert.equal(track.lines.length, 1)
    assert.deepEqual(track.lines[0].chars.map(char => char.char), ['?', '?', '[', 'u', 'n', 'k', 'n', 'o', 'w', 'n', ']', '文', '字'])
  })
})

describe('逐字编辑', () => {
  it('打点后相邻边界单调不倒退，且原 track 不变', () => {
    const track = baseTrack()
    const before = JSON.stringify(track)
    const edited = punchChar(track, 'L1', 2, 2000)
    assert.equal(JSON.stringify(track), before)
    const chars = edited.lines[0].chars
    assert.equal(chars[2].start, 2000)
    assert.equal(chars[1].end, 1800)
    for (let index = 1; index < chars.length; index += 1) {
      assert.ok(chars[index].start >= chars[index - 1].end)
    }
    assert.equal(edited.lines[0].start, 1000)
    assert.equal(edited.lines[0].end, 3000)
  })

  it('拖动边界同步左右字符', () => {
    const edited = punchChar(baseTrack(), 'L1', 2, 2000)
    const moved = moveBoundary(edited, 'L1', 2, 100)
    assert.equal(moved.lines[0].chars[1].end, 2100)
    assert.equal(moved.lines[0].chars[2].start, 2100)
    assert.equal(edited.lines[0].chars[2].start, 2000)
  })

  it('均摊跳过 pause 字符', () => {
    const track: KTrack = normalizeTrack({
      id: 'track',
      name: 'pause',
      lines: [{
        id: 'L1',
        start: 0,
        end: 1000,
        page: 1,
        row: 0,
        chars: [
          { char: 'a', start: 0, end: 250 },
          { char: '^', start: 250, end: 250, pause: true },
          { char: 'b', start: 250, end: 500 },
          { char: 'c', start: 500, end: 1000 },
        ],
      }],
      roles: [],
    })
    const even = evenLine(track, 'L1')
    const chars = even.lines[0].chars
    assert.deepEqual(chars.map(char => char.start), [0, 333, 333, 667])
    assert.equal(chars[1].end, chars[1].start)
    assert.equal(chars[3].end, 1000)
  })

  it('整轨平移不产生负时间', () => {
    const shifted = shiftTrack(baseTrack(), -1500)
    assert.equal(shifted.lines[0].start, 0)
    assert.equal(shifted.lines[1].start, 1500)
    assert.equal(baseTrack().lines[0].start, 1000)
  })

  it('括号分角色与注音补全不覆盖已有字段', () => {
    const track = normalizeTrack({
      id: 'track',
      name: 'roles',
      lines: [{
        id: 'L1',
        start: 0,
        end: 1000,
        page: 1,
        row: 0,
        chars: [
          { char: 'A', start: 0, end: 100 },
          { char: '（', start: 100, end: 200 },
          { char: '歌', start: 200, end: 300, role: 'T1' },
          { char: '心', start: 300, end: 400 },
          { char: '）', start: 400, end: 500 },
          { char: 'D', start: 500, end: 600 },
        ],
      }],
      roles: [],
    })
    const assigned = assignRoleByParentheses(track, 'T2')
    assert.equal(assigned.lines[0].chars[2].role, 'T1')
    assert.equal(assigned.lines[0].chars[3].role, 'T2')
    assert.equal(assigned.lines[0].chars[1].role, undefined)
    assert.equal(assigned.lines[0].chars[5].role, undefined)
    const rubied = autoRuby(assigned, { 心: 'こころ' })
    assert.equal(rubied.lines[0].chars[3].ruby, 'こころ')
    assert.equal(rubied.lines[0].chars[2].ruby, 'うた')
  })
})

describe('序列化与 AI 结果映射', () => {
  it('JSON 往返完整保真', () => {
    const track = parseLrc('[00:01.00]<00:01.00>你<00:01.50>好\n[00:03.00]世界\n')
    assert.deepEqual(fromJson(toJson(track)), track)
    assert.deepEqual(fromJson('{broken'), { id: 'track', name: '', lines: [], roles: track.roles })
  })

  it('删除行返回新对象', () => {
    const track = baseTrack()
    assert.deepEqual(removeLine(track, 'L2').lines.map(line => line.id), ['L1'])
    assert.equal(track.lines.length, 2)
  })

  it('task_done lines 映射为字级 KTrack', () => {
    const track = parseAiTimingResult({
      lines: [{
        id: 'L1',
        text: '你好',
        start: 1000,
        end: 2000,
        words: [
          { char: '你', start: 1000, end: 1500 },
          { char: '好', start: 1500, end: 2000 },
        ],
      }],
    }, { name: 'AI 打轴' })
    assert.equal(track.name, 'AI 打轴')
    assert.deepEqual(track.lines[0].chars.map(char => [char.char, char.start, char.end]), [
      ['你', 1000, 1500],
      ['好', 1500, 2000],
    ])
  })

  it('兼容 timing_ai 的 role/is_background/translation 字段', () => {
    const track = parseAiTimingResult({
      lines: [{
        id: 'L0001',
        text: '你好',
        start: 1000,
        end: 2000,
        words: [
          { char: '你', start: 1000, end: 1500 },
          { char: '好', start: 1500, end: 2000 },
        ],
        role: 'v1',
        is_background: true,
        translation: 'hello',
      }],
    })
    assert.deepEqual(track.lines[0].chars.map(char => char.role), ['T1', 'T1'])
    assert.equal(track.lines[0].row, 1)
    assert.equal(track.lines[0].translation, 'hello')
  })

  it('后端只回 LRC 文本时回退 parseLrc', () => {
    const track = parseAiTimingResult({ lrc: '[00:01.00]你好\n[00:02.00]世界' })
    assert.deepEqual(track.lines.map(line => line.start), [1000, 2000])
    assert.deepEqual(track.lines[0].chars.map(char => char.char), ['你', '好'])
  })

  it('payload 契约与模型选项固定', () => {
    // 与歌词模块「歌词对齐」模型仓库一致（名称/ID 复用，不重复下载）
    assert.deepEqual(AI_MODEL_OPTIONS.map(option => option.value),
      ['qwen-ultra-head', 'qwen-ultra', 'qwen', 'mms', 'tifa', 'paraformer'])
    assert.deepEqual(AI_MODEL_OPTIONS.map(option => option.id),
      ['qwen3-fa-ultra-head', 'qwen3-fa-ultra', 'qwen3-fa', 'mms-fa', 'tifa-aligner', 'paraformer-zh'])
    const payload = buildAiTimingPayload({ audio: '/tmp/a.wav', text: '你好', model: 'tifa', language: 'zh' })
    assert.equal(payload.action, AI_TIMING_ACTION)
    assert.equal(payload.action, 'timing_ai')
    assert.equal(payload.engine, 'tifa')
    assert.equal(payload.modelSize, null)
    assert.equal(payload.input, '/tmp/a.wav')
    assert.equal(payload.lyricsText, '你好')
    assert.equal(payload.language, 'zh')
  })
})
