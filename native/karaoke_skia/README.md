# Karaoke Skia sidecar（SoundFlow 移植）

本目录把参考项目 karaoke-studio 的原生 Skia 渲染侧车移植为独立 CMake 工程，产物为
`karaoke_skia_sidecar.exe`。渲染核心、确定性特效、数值模型、Clipper2 与 CPU Raster 后端
来自参考项目 `native/subtitle_renderer`，锁定版本见 `skia.lock.json`（Skia
`29d30fe30aa2e86c44302297d063dd3190c2c880`，chrome/m150）。

## 来源与许可

- 上游：karaoke-studio `native/subtitle_renderer`，GPL-3.0；版权头保留在移植文件中。
- 本目录新增的协议适配层、README 与 SoundFlow 包装脚本：AGPL-3.0（与 SoundFlow 一致）。
- Clipper2 使用其自带许可证（`thirdparty/clipper2/LICENSE`）；Skia 依赖许可证随检出源码附带。

## 移植范围

已移植并参与编译：

- `src/model`、`src/effects`：无 Qt 依赖的数值模型与确定性特效；
- `src/skia/core`、`src/skia/text`、`src/skia/raster`：Skia 绘图核心、字体/字形处理、CPU Raster；
- `thirdparty/clipper2`：上游锁定版本；
- `src/sidecar_main.cpp`、`src/json.hpp`：新增的 JSON 行协议适配层。

未移植（依赖 Qt 6.11 / GPU SDK；`src/backends/skia` 中相关文件仅保留为参考副本，
不参与 CMake/Ninja 构建）：

- `src/preview/qt_skia`；
- `src/scene` 中的 Qt IR 投影、`src/protocol` 的 QJson 协议、`src/backends/skia` 中依赖
  QJson/QColor 的 IR 解析层、`src/commands/skia` 的 QSharedMemory 帧环与 `src/runtime` 的
  owner-session。参考侧的 scene/effects/owner-session 测试可在无 Qt/Skia 环境单独构建，
  不属于本侧车产物。

因此本侧车当前暴露的是**简化配置合同**，不是上游完整的 `skia_layout` IR。上游完整的
`PreparedScene`/`ResolvedSubtitleInput` 渲染能力仍然可用，但布局必须先由宿主解析成
`SubtitleInput` 等价数据。

## 构建

```bash
python scripts/build-karaoke-skia.py --fetch-only
python scripts/build-karaoke-skia.py
```

默认缓存和产物都在仓库内：

- 源码/下载/GN/CMake 输出：`<repo>/.venv/cache/skia-deps/`
- 子进程临时文件：`<repo>/.tmp/karaoke-skia/`
- 侧车产物：`<repo>/.venv/cache/skia-deps/native/windows-x64-raster/karaoke_skia_sidecar.exe`

脚本强制 CPU-only（`is_component_build=false`、`skia_enable_ganesh=false`、
`skia_use_vulkan=false`、`skia_use_metal=false`），使用仓库自带的 MinGW GCC/CMake/Ninja，
不使用 Qt、MSVC、Windows SDK 或 GPU SDK。缓存路径由 `__file__` 推导，默认 ASCII；
可通过 `--cache-dir` 覆盖，但仍会校验 ASCII。

本机实测状态（2026-12-06）：

- `--fetch-only`：通过。Skia `29d30fe` 与 10 个依赖锁定版本全部落到
  `.venv/cache/skia-deps/`；GN/Ninja 也下载到该目录。
- 完整构建：通过。`gn gen` + `ninja` 产出 `libskia.a`、`libskshaper.a`、
  `libskunicode_icu.a`、`libskunicode_core.a`，侧车链接为
  `karaoke_skia_sidecar.exe`。
- 仓库自带 `.venv/mingw64/bin/cmake.exe` 缺少 `share/cmake` Modules 树，构建脚本检测到后
  自动改用项目内生成的 `build.ninja` 直接编译；`CMakeLists.txt` 仍保留为独立 CMake 工程定义，
  在安装完整 CMake 的环境可直接使用。
- 为让锁定版 Skia m150 在 MinGW/GCC 15 下编译，构建脚本会对**项目缓存内**的 Skia 源做两处
  幂等补丁：禁用 GCC 无法 lowering 的 `clang::musttail`；在 `BUILDCONFIG.gn` 增加
  `skia_use_gcc_toolchain` 开关以选择 gcc_like 工具链。补丁不会改动仓库跟踪的参考源码。
- 编译器 shim（`karaoke-gcc.exe` / `karaoke-gxx.exe`）把 Skia GN 生成的 MSVC 风格参数翻译为
  GCC 参数，并补齐 zlib SIMD 需要的 `-mssse3/-mpclmul` 与 ICU 的 `gnu++20` 模式。

## JSON 行协议

进程启动后先输出一行 `ready` 事件。之后每个请求是一行紧凑 JSON，可选 `id` 字段会被原样回显。

- `{"cmd":"backend_info"}` → `event: backend_info`，包含 backend/api/pixel_format/fingerprint；
- `{"cmd":"configure","width":W,"height":H,"font_path":"...","lines":[...]}` → `event: configured`；
  `lines[*]` 支持 `text` 或 `cells`、`font_path`/`font_base64`、`start_ms`/`end_ms`、
  `font_size`、`letter_spacing`、`space_width`、`center_x`、`bottom_y`、`before_argb`/`after_argb`；
- `{"cmd":"render_frame","time_ms":T,"pixels":"base64"}` → `event: frame`，返回 RGBA8888
  尺寸、FNV-1a checksum；请求 `pixels:"base64"` 时附带原始直 RGBA 数据；
- `{"cmd":"ping"}` → `event: pong`；
- `{"cmd":"shutdown"}` → `event: shutdown` 后进程退出。

错误回复为 `{"ok":false,"event":"error","error":"..."}`。协议适配层版本为 `1`，与上游
`skia_protocol=29` 不同（上游 IR 合同未移植）。

**Unicode 字形（2026-12-06 起）**：`configure` 的 `cells[*].ch` / `text` 接受任意可打印
Unicode 码位。`sidecar_main.cpp::utf8Codepoints` 解码 UTF-8，`PreparedScene` P04 通过
`SkFont::unicharToGlyph` + `getPath` 逐码位取字形，因此中文/日文/韩文只要字体快照包含
对应字形即可直接渲染（已实测 SimHei 渲染「故事的小黄花」）。仅 C0/C1 控制符、UTF-16
代理项与超过 U+10FFFF 的码位会被拒绝。GPOS 连字/组合音标 shaping 仍属 P05 范畴。

字体：Python 侧 `karaoke_skia_render.discover_cjk_font()` 按平台只读探测系统 CJK 字体
（Windows SimHei/微软雅黑，macOS PingFang，Linux Noto/WenQuanYi），也可由调用方显式传
`font_path`/`font_base64`。不复制、不写入系统目录。

Python 侧接口见 `python/karaoke_skia_bridge.py`：`KaraokeSkiaBridge.start()`、
`backend_info()`、`configure()`、`render_frame()`、`render_rgba()`、`shutdown()`。
心跳线程发送 `ping`，所有命令带 `id` 关联和超时。

真实产物实测：
- 以 Skia 自带的 `NotoMono-Regular.ttf` 配置 320x180 "HELLO" 场景，`render_frame(500)`
  返回 320x180 RGBA8888 帧（230400 字节）和稳定 checksum，`shutdown()` 正常退出。
  单元测试 `tests/python/test_karaoke_skia_bridge.py` 7/7 通过。
- 中文：以系统 `simhei.ttf` 渲染「故事的小黄花」，codepoint 逐字取字形，画面为完整汉字
  （非豆腐块/`?`）。经 `subtitle_export_native` worker action 实测：真实中文逐字时间轴
  → 侧车 4 帧 PNG → ffmpeg 合成 H.264 640x360@30fps MP4，ffprobe 校验通过。
- 单元测试 `tests/python/test_karaoke_skia_render.py` 17/17、`test_worker_karaoke_gpu.py`
  含原生导出 17/17、`tests/karaokeNativeExport.test.ts` 4/4 通过。

## SoundFlow 卡拉OK工作台接入

字幕视频导出页「渲染后端」下拉新增 **原生 Skia（支持中文）** 档（`native`）：选中后走
`subtitle_export_native` worker action —— 本地 C++ 侧车逐帧渲染（CPU Raster）→ 项目内
`data/temp/karaoke_native_frames/` 落盘 → 复用 GPU 导出链的 ffmpeg 硬编/软编回退与音轨
合成。预览仍用 WebView 内建渲染（浏览器字体已覆盖中文，高频重绘不必逐帧启动侧车）。
侧车不可用时给出明确中文错误，不静默回退 libass。
