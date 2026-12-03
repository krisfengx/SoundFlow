#!/usr/bin/env node
/**
 * Keep the bundled lyrics application in sync with upstream and build it.
 *
 * Two kinds of content live here:
 *
 *   vendor/163MusicLyrics-src/      tracked in git — upstream source (3.7 MB, 117 files)
 *   vendor/163MusicLyrics/win-x64/  built payload, git-ignored (single-file .exe)
 *
 * So a clone carries the source and its provenance, while the 134 MB executable is
 * produced on demand instead of bloating history.
 *
 * Windows only for now: the module ships in the Windows packages and the release
 * pipeline builds this one binary. Adding another platform means adding its runtime
 * identifier here, a packaging step per installer, and a lookup candidate.
 *
 * Commands:
 *   node scripts/build-lyrics-app.mjs                  build the payload
 *   node scripts/build-lyrics-app.mjs --sync           fetch upstream HEAD, replay
 *                                                      patches, then build
 *   node scripts/build-lyrics-app.mjs --sync --source-only
 *                                                      fetch upstream HEAD and replay
 *                                                      patches, but never build; used
 *                                                      by the lyrics-sync workflow
 *   node scripts/build-lyrics-app.mjs --check          report source + payload state
 *   node scripts/build-lyrics-app.mjs --force          rebuild an existing payload
 *   node scripts/build-lyrics-app.mjs --public         also write the upload asset
 *   node scripts/build-lyrics-app.mjs --from-release v0.1.1
 *                                                      install the published payload
 *
 * Everything lands inside `vendor/` (git-ignored) or the tracked source folder:
 *   vendor/dotnet        project-local .NET SDK
 *   vendor/dotnet-home   DOTNET_CLI_HOME (never touches ~/.dotnet)
 *   vendor/nuget         NUGET_PACKAGES
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { pathToFileURL, fileURLToPath } from 'node:url'
import {
  createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync,
  rmSync, statSync, writeFileSync, cpSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const vendor = join(root, 'vendor')
const sdkVersion = '10.0.404'
const dotnetRoot = join(vendor, 'dotnet')
const dotnetExe = join(dotnetRoot, 'dotnet.exe')

const RID = 'win-x64'
const EXE = 'MusicLyricApp.exe'
const ASSET = 'MusicLyricApp-win-x64.exe'

const upstreamRepo = 'https://github.com/jitwxs/163MusicLyrics'
const sourceDir = join(vendor, '163MusicLyrics-src')
const appDir = join(sourceDir, 'MusicLyricApp')
const projectFile = join(appDir, 'MusicLyricApp.csproj')
const upstreamFile = join(sourceDir, 'UPSTREAM.txt')
const patchesDir = join(sourceDir, 'patches')
const payloadDir = join(vendor, '163MusicLyrics', RID)
const publicDir = join(vendor, 'lyrics-public')

const args = process.argv.slice(2)
function flagValue(name) {
  const index = args.indexOf(name)
  return index >= 0 ? (args[index + 1] || '').trim() : ''
}

const mode = {
  check: args.includes('--check'),
  sync: args.includes('--sync'),
  sourceOnly: args.includes('--source-only'),
  force: args.includes('--force'),
  public: args.includes('--public'),
  releaseTag: flagValue('--from-release'),
}

function log(message) {
  console.log(`[lyrics-app] ${message}`)
}

// ---------------------------------------------------------------- upstream

/**
 * Resolve upstream HEAD.
 *
 * `git ls-remote` is the cheapest route but it goes through git's own TLS stack,
 * which on some Windows setups (schannel behind a local proxy) fails while plain
 * HTTPS works. Fall back to the GitHub API so a sync does not depend on that.
 */
async function upstreamCommit() {
  try {
    const output = execFileSync('git', ['ls-remote', `${upstreamRepo}.git`, 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
    const line = output.trim().split('\n')[0] || ''
    const commit = line.split(/\s+/)[0] || ''
    if (commit) return commit
  } catch (error) {
    log(`git ls-remote 失败，改用 GitHub API（${error instanceof Error ? error.message.split('\n')[0] : error}）`)
  }

  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
  const response = await fetch('https://api.github.com/repos/jitwxs/163MusicLyrics/commits/HEAD', {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'soundflow-lyrics-sync',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  })
  if (!response.ok) throw new Error(`无法读取上游提交: HTTP ${response.status}`)
  const data = await response.json()
  const commit = typeof data?.sha === 'string' ? data.sha : ''
  if (!commit) throw new Error('无法读取上游提交: 响应缺少 sha')
  return commit
}

function writeUpstreamFile(commit) {
  writeFileSync(upstreamFile, `Source: ${upstreamRepo}
Commit: ${commit}
Synced: ${new Date().toISOString().slice(0, 10)}
License: Apache-2.0 (upstream LICENSE is included next to this file)

Scope: cross-platform/MusicLyricApp only. archive-winform/, MusicLyricApp.Tests/
and prototype/ are not vendored; they stay available in the upstream repository.

Local adaptations: none in the vendored tree itself — patches/ holds them. The
integration relies on one upstream feature: MUSICLYRICAPP_DATA_DIR (upstream
master) lets the desktop app keep settings, search cache and logs inside the data
root passed in by the host, instead of %APPDATA%.

Platform: win-x64 only. The module ships with the Windows packages; another
platform would need its own runtime identifier, package step and lookup entry.

Updating (single commit, review the diff, then rebuild):
  pnpm lyrics:sync     # re-download upstream HEAD, replay patches/, refresh this file
  pnpm lyrics:app      # rebuild vendor/163MusicLyrics/win-x64/
  pnpm lyrics:build    # package the installer

The same sync runs in CI: Actions → "Sync 163MusicLyrics upstream" → Run workflow.
It refreshes this tree, builds the payload to prove the tree compiles, and then
commits the source (directly or as a pull request).
`, 'utf8')
}

async function download(url, target, attempts = 3) {
  log(`download ${url}`)
  mkdirSync(dirname(target), { recursive: true })
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, { redirect: 'follow' })
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
      await pipeline(Readable.fromWeb(response.body), createWriteStream(target))
      return
    } catch (error) {
      lastError = error
      log(`attempt ${attempt}/${attempts} failed: ${error instanceof Error ? error.message : error}`)
      if (attempt < attempts) await new Promise((done) => setTimeout(done, attempt * 1500))
    }
  }
  throw new Error(`下载失败: ${url} (${lastError instanceof Error ? lastError.message : lastError})`)
}

/**
 * Extract a zip with whatever the platform provides. Git Bash ships GNU tar,
 * which cannot read zip, so the Windows bsdtar is tried explicitly first.
 */
function extractZip(archive, destination) {
  mkdirSync(destination, { recursive: true })
  const local = (value) => value.replace(/\\/g, '/')
  const attempts = [
    [join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe'),
      ['-xf', local(archive), '-C', local(destination)]],
    ['unzip', ['-q', local(archive), '-d', local(destination)]],
    ['tar', ['-xf', local(archive), '-C', local(destination)]],
  ]

  let lastError = null
  for (const [command, argv] of attempts) {
    try {
      execFileSync(command, argv, { stdio: 'pipe' })
      return
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`解压失败，请安装 unzip 或使用 Windows 自带的 tar: ${lastError instanceof Error ? lastError.message : lastError}`)
}

/** Remove a build artifact without failing the run when the OS keeps a handle. */
function removeQuietly(target) {
  try {
    rmSync(target, { recursive: true, force: true })
  } catch (error) {
    log(`cleanup skipped for ${target}: ${error instanceof Error ? error.message : error}`)
  }
}

/** Relative file paths under a directory, excluding build output. */
function listFiles(directory, prefix = '') {
  const found = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (entry.name === 'bin' || entry.name === 'obj' || entry.name === '.git') continue
      found.push(...listFiles(join(directory, entry.name), name))
    } else if (entry.isFile()) {
      found.push(name)
    }
  }
  return found
}

/**
 * Replay our local patches after a sync.
 *
 * Each `patches/*.mjs` declares file + literal replacements. `git apply` is not
 * used: the vendored tree is git-ignored, and `git apply` silently skips ignored
 * paths (exit code 0, "Skipped patch"), which would ship an unpatched payload.
 */
async function applyPatches() {
  if (!existsSync(patchesDir)) return
  const patches = readdirSync(patchesDir).filter((entry) => entry.endsWith('.mjs')).sort()
  for (const name of patches) {
    const module = await import(pathToFileURL(join(patchesDir, name)).href)
    const patch = module.default || module.patch
    if (!patch || !patch.file || !Array.isArray(patch.replaces)) {
      throw new Error(`补丁 ${name} 缺少 file/replaces`)
    }
    const target = join(sourceDir, patch.file)
    if (!existsSync(target)) throw new Error(`补丁 ${name} 的目标不存在: ${patch.file}`)
    let text = readFileSync(target, 'utf8')
    let changed = false
    for (const [index, rule] of patch.replaces.entries()) {
      if (text.includes(rule.to)) continue
      if (!text.includes(rule.from)) {
        throw new Error(`补丁 ${name} 第 ${index + 1} 段上下文已变化（${patch.file}），请先人工核对`)
      }
      text = text.replace(rule.from, rule.to)
      changed = true
    }
    if (changed) {
      writeFileSync(target, text, 'utf8')
      log(`applied ${name}`)
    } else {
      log(`patch already applied: ${name}`)
    }
  }
}

async function syncSource() {
  const commit = await upstreamCommit()
  if (!commit) throw new Error('未能解析上游提交')
  const archive = join(vendor, 'upstream-source.zip')
  await download(`https://codeload.github.com/jitwxs/163MusicLyrics/zip/${commit}`, archive)

  const staging = join(vendor, `upstream-staging-${Date.now()}`)
  extractZip(archive, staging)
  const inner = readdirSync(staging).find((name) => statSync(join(staging, name)).isDirectory())
  if (!inner) throw new Error('上游压缩包结构异常')
  const upstreamApp = join(staging, inner, 'cross-platform', 'MusicLyricApp')
  if (!existsSync(join(upstreamApp, 'MusicLyricApp.csproj'))) throw new Error('上游压缩包缺少 MusicLyricApp 项目')

  // Copy over the existing tree instead of deleting it first: the build cache stays
  // valid, and only files that upstream dropped need a delete afterwards.
  mkdirSync(appDir, { recursive: true })
  cpSync(upstreamApp, appDir, { recursive: true, force: true })
  const upstreamFiles = new Set(listFiles(upstreamApp))
  for (const rel of listFiles(appDir)) {
    if (upstreamFiles.has(rel)) continue
    rmSync(join(appDir, rel), { force: true })
    log(`removed stale ${rel}`)
  }
  const license = join(staging, inner, 'LICENSE')
  if (existsSync(license)) cpSync(license, join(sourceDir, 'LICENSE'))
  writeUpstreamFile(commit)
  await applyPatches()

  removeQuietly(staging)
  removeQuietly(archive)
  log(`source synced at ${commit.slice(0, 12)}`)
}

// ------------------------------------------------------------------ build

async function ensureSdk() {
  if (existsSync(dotnetExe)) return
  const archive = join(vendor, 'dotnet-sdk.zip')
  await download(`https://builds.dotnet.microsoft.com/dotnet/Sdk/${sdkVersion}/dotnet-sdk-${sdkVersion}-win-x64.zip`, archive)
  extractZip(archive, dotnetRoot)
  rmSync(archive, { force: true })
}

function publish() {
  mkdirSync(payloadDir, { recursive: true })
  log(`dotnet publish ${RID} → ${payloadDir}`)
  execFileSync(dotnetExe, ['publish', projectFile,
    '-c', 'Release', '-r', RID, '--self-contained', 'true',
    '-p:PublishSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true',
    '-p:DebugType=None', '-p:DebugSymbols=false',
    '-o', payloadDir,
  ], {
    stdio: 'inherit',
    env: {
      ...process.env,
      DOTNET_ROOT: dotnetRoot,
      DOTNET_CLI_HOME: join(vendor, 'dotnet-home'),
      NUGET_PACKAGES: join(vendor, 'nuget'),
      DOTNET_NOLOGO: '1',
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    },
  })

  for (const name of readdirSync(payloadDir)) {
    if (name.endsWith('.pdb')) rmSync(join(payloadDir, name), { force: true })
  }
  // The app reads NLog.config next to the executable and fails to start without it.
  // MSBuild does not reliably re-copy content into an existing publish folder.
  const loggingConfig = join(appDir, 'NLog.config')
  if (existsSync(loggingConfig)) cpSync(loggingConfig, join(payloadDir, 'NLog.config'))
  for (const required of [EXE, 'NLog.config']) {
    if (!existsSync(join(payloadDir, required))) {
      throw new Error(`发布产物缺少 ${required}，请重新执行 pnpm lyrics:app -- --force`)
    }
  }
}

// --------------------------------------------------------------- releases

function releaseRepo() {
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim()
    const match = url.match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/)
    if (match) return `${match[1]}/${match[2]}`
  } catch {
    // fall through
  }
  return 'krisfengx/SoundFlow'
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Install the published payload. Fixed URLs only, no GitHub API call. */
async function installFromRelease(tag) {
  if (!tag) throw new Error('--from-release 需要版本标签，例如 --from-release v0.1.1')
  const repo = releaseRepo()
  const base = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`
  mkdirSync(payloadDir, { recursive: true })

  const downloadTo = join(vendor, ASSET)
  await download(`${base}/${ASSET}`, downloadTo)
  try {
    const response = await fetch(`${base}/${ASSET}.sha256`)
    if (!response.ok) throw new Error(String(response.status))
    const expected = (await response.text()).trim().split(/\s+/)[0].toLowerCase()
    const actual = sha256(downloadTo)
    if (expected && expected !== actual) {
      throw new Error(`校验和不匹配：发布 ${expected.slice(0, 12)}…，下载 ${actual.slice(0, 12)}…`)
    }
    log('checksum ok')
  } catch (error) {
    log(`跳过校验（未取到 .sha256：${error instanceof Error ? error.message : error}）`)
  }
  cpSync(downloadTo, join(payloadDir, EXE))
  removeQuietly(downloadTo)
  log(`payload installed from ${repo}@${tag}`)
}

/** Copy the payload into the publish-ready asset layout (exe + checksum). */
function publicAssets() {
  if (!existsSync(join(payloadDir, EXE))) {
    throw new Error('缺少载荷，先执行 pnpm lyrics:app')
  }
  mkdirSync(publicDir, { recursive: true })
  const target = join(publicDir, ASSET)
  cpSync(join(payloadDir, EXE), target)
  writeFileSync(`${target}.sha256`, `${sha256(target)}\n`, 'utf8')
  log(`public asset ${target} (${(statSync(target).size / 1024 / 1024).toFixed(0)} MB)`)
}

// ------------------------------------------------------------------ report

function report() {
  const sourceReady = existsSync(projectFile)
  log(`source: ${sourceReady ? projectFile : 'missing (run pnpm lyrics:sync)'}`)
  const executable = join(payloadDir, EXE)
  const payloadReady = existsSync(executable)
  if (payloadReady) {
    log(`payload: ${executable} (${(statSync(executable).size / 1024 / 1024).toFixed(0)} MB)`)
  } else {
    log('payload: missing (run pnpm lyrics:app)')
  }
  return sourceReady && payloadReady
}

// -------------------------------------------------------------------- main

async function main() {
  if (mode.check) {
    process.exit(report() ? 0 : 1)
  }
  if (mode.releaseTag) {
    await installFromRelease(mode.releaseTag)
    process.exit(report() ? 0 : 1)
  }
  if (mode.sync) await syncSource()
  // --source-only stops before any .NET work: the lyrics-sync workflow commits the
  // refreshed tree first and validates the build as a separate step, so a missing
  // payload on a fresh clone is not treated as a failure here.
  if (mode.sourceOnly) {
    if (!existsSync(projectFile)) throw new Error('同步后仍缺少 MusicLyricApp.csproj')
    log('source-only: payload skipped')
    return
  }
  if (!existsSync(projectFile)) {
    throw new Error('缺少 vendor/163MusicLyrics-src，请先执行 pnpm lyrics:sync')
  }
  await applyPatches()

  if (mode.force || !existsSync(join(payloadDir, EXE))) {
    await ensureSdk()
    publish()
  } else {
    log('payload already exists; pass --force or --sync to rebuild')
  }
  if (!report()) throw new Error('构建结束但载荷不完整')
  if (mode.public) publicAssets()
}

main().catch((error) => {
  console.error(`[lyrics-app] ${error instanceof Error ? error.message : error}`)
  process.exit(1)
})
