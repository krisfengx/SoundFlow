import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_ALIGNED_NAME_TEMPLATE,
  KARAOKE_FFMPEG_DIR_KEY,
  KARAOKE_GLOBAL_SETTINGS_KEY,
  KARAOKE_NAME_TEMPLATE_KEY,
  LEGACY_SUG_DESTINATION,
  buildAlignedName,
  classifyLegacySugFiles,
  normalizeCheckIntervalHours,
  normalizeKaraokeProxyMode,
  normalizeUpdateSourceOrder,
  readKaraokeLocalSettings,
  readStoredString,
  toBackendProxyMode,
  writeKaraokeLocalSettings,
  writeStoredString,
  type StorageLike,
} from '../src/features/karaoke/engine/exportOptions.ts'

function fakeStorage(seed: Record<string, string> = {}): StorageLike {
  const values = new Map(Object.entries(seed))
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: key => { values.delete(key) },
  }
}

test('buildAlignedName renders both placeholders and appends mp4', () => {
  assert.equal(buildAlignedName('demo.mp4', 'vocal.flac', '{video_name}_{audio_name}'), 'demo_vocal.mp4')
  assert.equal(buildAlignedName('demo.mp4', 'vocal.flac', ''), 'demo_aligned.mp4')
  assert.equal(buildAlignedName('demo.mp4', 'vocal.flac', '   '), 'demo_aligned.mp4')
})

test('buildAlignedName uses default template constant for empty template', () => {
  assert.equal(DEFAULT_ALIGNED_NAME_TEMPLATE, '{video_name}_aligned')
  assert.equal(buildAlignedName('song.mkv', 'sing.wav', DEFAULT_ALIGNED_NAME_TEMPLATE), 'song_aligned.mp4')
})

test('buildAlignedName accepts only audio placeholder and missing names', () => {
  assert.equal(buildAlignedName('/a/b/video.mp4', '/c/d/audio.wav', '伴奏_{audio_name}'), '伴奏_audio.mp4')
  assert.equal(buildAlignedName('', '', '{video_name}{audio_name}'), 'videoaudio.mp4')
})

test('buildAlignedName strips paths and illegal characters', () => {
  const name = buildAlignedName('C:\\ clips\\a:b?*.mp4', ' vocals/final.flac', '{video_name}|{audio_name}')
  assert.equal(name, 'a_b___final.mp4')
})

test('buildAlignedName keeps mp4 extension and avoids duplicate names', () => {
  const used = ['demo_aligned.mp4', 'DEMO_ALIGNED_2.MP4']
  assert.equal(buildAlignedName('demo.mp4', 'vocal.wav', '{video_name}_aligned.mp4', used), 'demo_aligned_3.mp4')
  assert.equal(buildAlignedName('demo.mp4', 'vocal.wav', '{video_name}_aligned', []), 'demo_aligned.mp4')
})

test('proxy mode supports four values and falls back to system', () => {
  assert.equal(normalizeKaraokeProxyMode('system'), 'system')
  assert.equal(normalizeKaraokeProxyMode('auto'), 'auto')
  assert.equal(normalizeKaraokeProxyMode('custom'), 'custom')
  assert.equal(normalizeKaraokeProxyMode('none'), 'none')
  assert.equal(normalizeKaraokeProxyMode('AUTO'), 'auto')
  assert.equal(normalizeKaraokeProxyMode('unknown'), 'system')
  assert.equal(normalizeKaraokeProxyMode(null), 'system')
})

test('proxy mode maps to the three backend values used by settings store', () => {
  assert.equal(toBackendProxyMode('auto'), 'system')
  assert.equal(toBackendProxyMode('system'), 'system')
  assert.equal(toBackendProxyMode('custom'), 'custom')
  assert.equal(toBackendProxyMode('none'), 'none')
})

test('local settings read and write merge without losing existing keys', () => {
  const storage = fakeStorage({ [KARAOKE_GLOBAL_SETTINGS_KEY]: JSON.stringify({ autoUpdate: false, checkInterval: 'weekly' }) })
  const next = writeKaraokeLocalSettings({ proxyMode: 'auto', ffmpegDir: 'D:/ffmpeg/bin' }, storage)
  assert.equal(next.autoUpdate, false)
  assert.equal(next.checkInterval, 'weekly')
  assert.equal(next.proxyMode, 'auto')
  assert.equal(readKaraokeLocalSettings(storage).ffmpegDir, 'D:/ffmpeg/bin')
  assert.equal(readKaraokeLocalSettings(storage).autoUpdate, false)
  assert.equal(JSON.parse(storage.getItem(KARAOKE_GLOBAL_SETTINGS_KEY)!).ffmpegDir, 'D:/ffmpeg/bin')
})

test('local settings tolerate invalid JSON and missing storage', () => {
  assert.deepEqual(readKaraokeLocalSettings(fakeStorage({ [KARAOKE_GLOBAL_SETTINGS_KEY]: '{bad' })), {})
  assert.deepEqual(readKaraokeLocalSettings(null), {})
})

test('stored string keys persist ffmpeg dir and name template, empty removes key', () => {
  const storage = fakeStorage()
  writeStoredString(KARAOKE_FFMPEG_DIR_KEY, 'C:/tools/ffmpeg/bin', storage)
  writeStoredString(KARAOKE_NAME_TEMPLATE_KEY, '{video_name}_{audio_name}', storage)
  assert.equal(readStoredString(KARAOKE_FFMPEG_DIR_KEY, storage), 'C:/tools/ffmpeg/bin')
  assert.equal(readStoredString(KARAOKE_NAME_TEMPLATE_KEY, storage), '{video_name}_{audio_name}')
  writeStoredString(KARAOKE_FFMPEG_DIR_KEY, '  ', storage)
  assert.equal(storage.getItem(KARAOKE_FFMPEG_DIR_KEY), null)
})

test('check interval hours accepts legacy select values and clamps numbers', () => {
  assert.equal(normalizeCheckIntervalHours('hours6'), 6)
  assert.equal(normalizeCheckIntervalHours('daily'), 24)
  assert.equal(normalizeCheckIntervalHours('weekly'), 168)
  assert.equal(normalizeCheckIntervalHours('never'), 0)
  assert.equal(normalizeCheckIntervalHours('12'), 12)
  assert.equal(normalizeCheckIntervalHours(-5), 24)
  assert.equal(normalizeCheckIntervalHours(99999), 8760)
})

test('update source order deduplicates and fills missing sources', () => {
  assert.deepEqual(normalizeUpdateSourceOrder(['ghproxy-2', 'github', 'ghproxy-2']), [
    'ghproxy-2', 'github', 'ghproxy-1', 'ghproxy-3', 'modelscope',
  ])
  assert.deepEqual(normalizeUpdateSourceOrder(undefined), [
    'github', 'ghproxy-1', 'ghproxy-2', 'ghproxy-3', 'modelscope',
  ])
})

test('legacy SUG classification counts presets and dictionaries without audio files', () => {
  assert.equal(LEGACY_SUG_DESTINATION, 'data/settings/karaoke/legacy-sug/')
  const scan = classifyLegacySugFiles([
    'singer_preset.json',
    { name: '读音词典.txt', path: '/sug/读音词典.txt' },
    { name: '读音词典.txt', path: '/sug/读音词典.txt' },
    'track.wav',
    'notes.md',
    'custom.yaml',
    'project.sug',
  ])
  assert.deepEqual(scan.singerPresets, ['singer_preset.json'])
  assert.deepEqual(scan.pronunciationDictionaries, ['读音词典.txt'])
  assert.deepEqual(scan.otherFiles, ['custom.yaml', 'project.sug'])
  assert.equal(scan.total, 4)
})
