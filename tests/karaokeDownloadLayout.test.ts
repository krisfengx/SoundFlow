import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const source = readFileSync(
  new URL('../src/features/karaoke/steps/DownloadStep.vue', import.meta.url),
  'utf8',
)

test('下载页左右栏宽度与参考项目一致', () => {
  assert.match(source, /grid-template-columns: minmax\(240px, 260px\) minmax\(0, 1fr\)/)
  assert.match(source, /grid-template-rows: minmax\(0, 1fr\)/)
  assert.match(source, /\.k-download__main \{ display: flex; flex-direction: column; gap: 10px; height: 100%; \}/)
  assert.match(source, /\.k-download__main > \.k-card:last-child \{[^}]*min-height: 240px;/)
})

test('下载列表撑满剩余高度，操作按钮在左、统计在右', () => {
  assert.match(source, /\.k-download__foot \{ margin-top: auto; padding-top: 10px; justify-content: flex-start; \}/)
  assert.match(source, /\.k-download__count \{ margin-left: auto; \}/)
  assert.match(source, /class="k-hint k-download__count"/)
})

test('卡片标题栏使用参考项目的删除/收起图标', () => {
  assert.match(source, /title="清除当前视频信息" @click="deleteCurrent">🗑/)
  assert.match(source, /:title="collapsed \? '展开面板' : '折叠面板'" @click="toggle">\{\{ collapsed \? '↓' : '↑' \}\}/)
})

test('打开下载设置会刷新工具状态，限流错误有友好提示', () => {
  assert.match(source, /settingsOpen\.value = true\s*\/\/ 每次打开都重新探测[\s\S]*?void probeDownloadTools\(\)/)
  assert.match(source, /if \(\/403\|rate limit\/i\.test\(message\)\)/)
  assert.match(source, /GitHub 检查更新被限流/)
})

test('工具探测有超时与错误处理，不会永久卡在「正在探测」', () => {
  assert.match(source, /const probingTools = ref\(false\)/)
  assert.match(source, /const toolsProbed = ref\(false\)/)
  assert.match(source, /setTimeout\(\(\) => finish\('下载工具探测超时，请重试'\), 10_000\)/)
  assert.match(source, /ev\.type === 'error'[\s\S]*?finish\(`下载工具探测失败：/)
  assert.match(source, /probingTools \? '正在探测 aria2c…' : '尚未探测 aria2c'/)
  assert.match(source, /probingTools \? '正在检测 yt-dlp…' : \(toolsProbed \? '当前运行时未安装 yt-dlp，可点右侧更新'/)
})

test('未检测到 aria2c 时提供一键下载', () => {
  assert.match(source, /const installingAria2 = ref\(false\)/)
  assert.match(source, /async function installAria2c\(\)/)
  assert.match(source, /startKaraokeTask\('download_tools_install_aria2'/)
  assert.match(source, /v-if="toolsProbed && !aria2cReady"/)
  assert.match(source, /⬇ 下载 aria2c/)
  assert.match(source, /\.venv\\\\tools\\\\aria2/)
})

test('yt-dlp 明确标注检测的是 Worker Python 环境', () => {
  assert.match(source, /const ytdlpEnv = ref\(''\)/)
  assert.match(source, /pythonPath = String\(ev\.payload\?\.pythonPath/)
  assert.match(source, /Worker Python \$\{pythonVersion/)
  assert.match(source, /yt-dlp（Worker Python\$\{ytdlpBackend/)
  assert.match(source, /检测环境：\$\{ytdlpEnv\}/)
  assert.match(source, /runtimeBackend/)
})

test('清空列表与删除任务逻辑对齐上游', () => {
  // _clear_task_list：有下载中的任务时拒绝清空
  assert.match(source, /if \(rows\.value\.some\(row => row\.status === 'downloading'\)\) \{\s*parseHint\.value = '当前还有下载任务在进行中，请先取消。'\s*return/)
  // _delete_current_task：下载中删除前确认并取消任务
  assert.match(source, /function deleteCurrent\(\)/)
  assert.match(source, /window\.confirm\('该视频正在下载，删除会取消下载并清理临时文件。确定要删除吗？'\)/)
  assert.match(source, /if \(row\.status === 'downloading' \|\| row\.status === 'pending'\) void cancelRow\(row\)/)
})
