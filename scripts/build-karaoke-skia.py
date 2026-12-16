"""Build the SoundFlow Karaoke Skia sidecar entirely inside the repository.

The wrapper deliberately avoids the reference script's ~/.cache default and its
MSVC/Clang-only toolchain detection. It pins the same Skia revision/dependencies
from native/karaoke_skia/skia.lock.json, downloads GN/ninja into the project
cache, configures a CPU-only (Raster) GN build with the bundled MinGW GCC, then
builds native/karaoke_skia as a standalone CMake project.

All downloads, git checkouts, temporary files and build outputs stay under the
repository (default: <repo>/.venv/cache/skia-deps and <repo>/.tmp).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import urllib.request
import zipfile

REPO = Path(__file__).resolve().parents[1]
NATIVE = REPO / "native/karaoke_skia"
LOCK_PATH = NATIVE / "skia.lock.json"
DEFAULT_CACHE = REPO / ".venv/cache/skia-deps"
MINGW = REPO / ".venv/mingw64/bin"
LIBRARIES = ("skia", "skshaper", "skunicode_core", "skunicode_icu")
NATIVE_SOURCES = (
    "src/effects/unit_hash.cpp",
    "src/effects/noise.cpp",
    "src/effects/geometry.cpp",
    "src/effects/particles.cpp",
    "src/effects/particles/decoration.cpp",
    "src/effects/particles/energy.cpp",
    "src/effects/particles/falling.cpp",
    "src/effects/particles/scanline.cpp",
    "src/effects/scanline_column.cpp",
    "src/effects/scanline_image.cpp",
    "src/effects/signal_state.cpp",
    "src/skia/core/validation_scene.cpp",
    "src/skia/core/motion_probe.cpp",
    "src/skia/core/prepared_scene.cpp",
    "src/skia/core/solid_outline.cpp",
    "src/skia/core/wipe_group.cpp",
    "src/skia/core/particle_ring.cpp",
    "src/skia/core/prepared_line.cpp",
    "src/skia/core/noise_transition.cpp",
    "src/skia/core/visual_exit.cpp",
    "src/skia/core/shape_signal.cpp",
    "src/skia/core/signal_paths.cpp",
    "src/skia/core/volume_signal.cpp",
    "src/skia/core/subtitle_gradient.cpp",
    "src/skia/core/scanline_feather.cpp",
    "src/skia/core/scanline_shape.cpp",
    "src/skia/core/scanline_image.cpp",
    "src/skia/core/static_glow.cpp",
    "src/skia/core/post_filter.cpp",
    "src/skia/core/surface_material.cpp",
    "src/skia/core/bitmap_guide.cpp",
    "src/skia/core/line_band.cpp",
    "src/skia/core/line_band_effects.cpp",
    "src/skia/core/material_texture.cpp",
    "src/skia/text/font_instance.cpp",
    "src/skia/text/shaped_cell.cpp",
    "src/skia/text/glyph_outline.cpp",
    "src/skia/text/fallback_ranges.cpp",
    "src/skia/text/mixed_cell.cpp",
    "src/skia/text/font_shaping.cpp",
    "src/skia/raster/raster_surface.cpp",
    "thirdparty/clipper2/src/clipper.engine.cpp",
    "src/sidecar_main.cpp",
)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def output(command: list[str], *, cwd: Path | None = None) -> str:
    return subprocess.check_output(command, cwd=cwd, text=True, encoding="utf-8").strip()


def run(command: list[str], *, cwd: Path | None = None) -> None:
    print(subprocess.list2cmdline([str(c) for c in command]), flush=True)
    subprocess.run([str(c) for c in command], cwd=cwd, check=True)


def git_fetch(path: Path, revision: str) -> None:
    """Fetch a pinned revision with a few HTTP/1.1 attempts (no global git config)."""
    os.environ.setdefault("GIT_TERMINAL_PROMPT", "0")
    command = ["git", "-c", "http.version=HTTP/1.1", "-C", str(path),
               "fetch", "--depth", "1", "origin", revision]
    for attempt in range(1, 4):
        print(subprocess.list2cmdline(command), flush=True)
        result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if result.returncode == 0:
            return
        print((result.stderr or result.stdout).strip(), flush=True)
    raise RuntimeError(f"git fetch failed after 3 attempts for {revision} in {path}")


def checkout(path: Path, spec: dict) -> None:
    path.mkdir(parents=True, exist_ok=True)
    if not (path / ".git").exists():
        subprocess.run(["git", "init", str(path)], check=True, capture_output=True)
        subprocess.run(["git", "-C", str(path), "remote", "add", "origin", spec["url"]], check=True)
    git = ["git", "-C", str(path)]
    subprocess.run(git + ["config", "core.longpaths", "true"], check=True, capture_output=True)
    if output(git + ["remote", "get-url", "origin"]) != spec["url"]:
        raise RuntimeError(f"Unexpected dependency remote: {path}")
    if output(git + ["status", "--porcelain", "--untracked-files=no"]):
        raise RuntimeError(f"Modified dependency source; refusing to overwrite: {path}")
    head = subprocess.run(git + ["rev-parse", "HEAD"], capture_output=True, text=True)
    if head.returncode or head.stdout.strip() != spec["revision"]:
        git_fetch(path, spec["revision"])
        run(git + ["checkout", "--detach", spec["revision"]])
    if output(git + ["rev-parse", "HEAD"]) != spec["revision"]:
        raise RuntimeError(f"Dependency revision mismatch: {path}")


def download(directory: Path, name: str, spec: dict) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / name
    if not path.exists():
        temporary = path.with_suffix(path.suffix + ".partial")
        print(f"Downloading {name}", flush=True)
        urllib.request.urlretrieve(spec["url"], temporary)
        if sha256(temporary) != spec["sha256"]:
            raise RuntimeError(f"Download digest mismatch: {temporary}")
        temporary.replace(path)
    if sha256(path) != spec["sha256"]:
        raise RuntimeError(f"Cached download digest mismatch: {path}")
    return path


def fetch_tools(root: Path, lock: dict) -> dict[str, Path]:
    result: dict[str, Path] = {}
    for name, spec in lock["tools"]["windows-amd64"].items():
        archive = download(root / "downloads", f"{name}-windows-amd64.zip", spec)
        binary = root / "tools" / Path(spec["member"]).name
        binary.parent.mkdir(parents=True, exist_ok=True)
        if not binary.exists() or sha256(binary) != spec["binary_sha256"]:
            with zipfile.ZipFile(archive) as bundle:
                data = bundle.read(spec["member"])
            if hashlib.sha256(data).hexdigest() != spec["binary_sha256"]:
                raise RuntimeError(f"Tool digest mismatch: {name}")
            binary.write_bytes(data)
            binary.chmod(0o755)
        result[name] = binary
    return result


def fetch_sources(root: Path, lock: dict, cpu_only: bool) -> Path:
    source = root / "src/skia"
    checkout(source, lock["skia"])
    deps = subprocess.check_output(
        ["git", "-C", str(source), "show", lock["skia"]["revision"] + ":DEPS"])
    if hashlib.sha256(deps).hexdigest() != lock["skia"]["deps_sha256"]:
        raise RuntimeError("Upstream DEPS digest mismatch")
    dependencies = [item for item in lock["dependencies"] if not (
        cpu_only and item["path"].rsplit("/", 1)[-1]
        in {"vulkan-headers", "vulkanmemoryallocator"})]
    for item in dependencies:
        checkout(source / item["path"], item)
    return source


def write_compiler_wrappers(root: Path, options: argparse.Namespace) -> dict[str, Path]:
    """Create tiny native gcc/g++ shims that translate Skia's MSVC-only flags.

    A .cmd shim would let cmd.exe interpret Freetype's '-DFT_CONFIG...=<...>'
    defines as redirection, so the shims are compiled executables instead.
    """
    tools = root / "tools"
    tools.mkdir(parents=True, exist_ok=True)
    source = '''\
#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <process.h>
#include <sstream>
#include <string>
#include <vector>

#ifndef KAROKE_COMPILER
#define KAROKE_COMPILER "g++.exe"
#endif

static std::string lower(std::string value) {
    std::transform(value.begin(), value.end(), value.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return value;
}
static bool hasDefine(const std::vector<std::string>& args, const char* name) {
    const std::string needle = std::string("-D") + name;
    return std::find(args.begin(), args.end(), needle) != args.end();
}
int main(int argc, char** argv) {
    std::vector<std::string> input;
    for (int i = 1; i < argc; ++i) {
        const std::string arg = argv[i];
        if (arg.size() > 1 && arg[0] == '@') {
            std::ifstream stream(arg.substr(1));
            if (!stream) { std::fprintf(stderr, "cannot read response file: %s\\n", arg.c_str()); return 1; }
            std::istringstream tokens;
            std::string contents((std::istreambuf_iterator<char>(stream)), std::istreambuf_iterator<char>());
            tokens.str(contents);
            std::string token;
            while (tokens >> token) input.push_back(token);
        } else {
            input.push_back(arg);
        }
    }
    std::vector<std::string> filtered;
    for (std::size_t i = 0; i < input.size(); ++i) {
        const std::string arg = input[i];
        if (!arg.empty() && arg[0] == '/') {
            const std::string flag = lower(arg);
            if (flag == "/o2") filtered.push_back("-O2");
            else if (flag.rfind("/std:c++", 0) == 0) {
                std::string tail = arg.substr(1);
                const std::size_t colon = tail.find(':');
                if (colon != std::string::npos) tail[colon] = '=';
                filtered.push_back("-std=gnu++20");
            }
            else if (flag == "/utf-8") {
                filtered.push_back("-finput-charset=utf-8");
                filtered.push_back("-fexec-charset=utf-8");
            } else if (flag == "/fp:precise") filtered.push_back("-ffp-contract=off");
            else if (flag == "/imsvc") ++i;
            else if (flag.rfind("/libpath:", 0) == 0 && arg.size() > 9) filtered.push_back("-L" + arg.substr(9));
            // /bigobj, /wdDDDD, /W3, /WX, /Zc:*, /EHsc, /GR, /Z7, /OPT:*, etc. are ignored.
        } else {
            filtered.push_back(arg);
        }
    }
    bool hasStd = false, isCpp = false;
    for (const auto& arg : filtered) {
        if (arg.rfind("-std=", 0) == 0) hasStd = true;
        const std::size_t dot = arg.rfind('.');
        if (dot != std::string::npos &&
            (arg.substr(dot) == ".cc" || arg.substr(dot) == ".cpp" || arg.substr(dot) == ".cxx"))
            isCpp = true;
    }
    if (isCpp && !hasStd) filtered.push_back("-std=gnu++20");
    if (hasDefine(filtered, "ADLER32_SIMD_SSSE3")) filtered.push_back("-mssse3");
    if (hasDefine(filtered, "CRC32_SIMD_SSE42_PCLMUL")) {
        filtered.push_back("-msse4.2");
        filtered.push_back("-mpclmul");
    }
    if (hasDefine(filtered, "INFLATE_CHUNK_SIMD_SSE2") || hasDefine(filtered, "DEFLATE_SLIDE_HASH_SSE2"))
        filtered.push_back("-msse2");
    std::vector<char*> raw;
    raw.push_back(const_cast<char*>(KAROKE_COMPILER));
    for (const auto& item : filtered) raw.push_back(const_cast<char*>(item.c_str()));
    raw.push_back(nullptr);
    _execv(KAROKE_COMPILER, raw.data());
    std::fprintf(stderr, "cannot exec compiler: %s\\n", KAROKE_COMPILER);
    return 127;
}
'''
    result = {}
    for name, compiler in (("gcc", options.gcc), ("gxx", options.gxx)):
        generated = tools / f"karaoke_{name}_filter.cpp"
        generated.write_text(
            f'#define KAROKE_COMPILER "{str(compiler).replace(chr(92), "/")}"\n' + source,
            encoding="utf-8")
        binary = tools / f"karaoke-{name}.exe"
        subprocess.run([str(options.gxx), "-std=c++17", "-O2", str(generated),
                        "-o", str(binary)], check=True)
        result[name] = binary
    return result


def patch_gcc_compat(source: Path) -> None:
    """Apply two idempotent GCC/MinGW compatibility patches to the in-project cache.

    1. GCC 15 reports clang::musttail but cannot lower it; gate Skia's use on Clang.
    2. Skia hardwires the MSVC toolchain on Windows; add an opt-in gcc_like path so
       Windows port sources are still selected while MinGW does the compiling.
    Patched files are hidden from git status via assume-unchanged so pinned
    revision verification still succeeds on later runs.
    """
    patches = [
        ("src/core/SkRasterPipeline.h",
         "#if __has_cpp_attribute(clang::musttail)",
         "#if defined(__clang__) && __has_cpp_attribute(clang::musttail)"),
        ("gn/BUILDCONFIG.gn",
         '  clang_win = ""\n',
         '  clang_win = ""\n  skia_use_gcc_toolchain = false\n'),
        ("gn/BUILDCONFIG.gn",
         'if (is_win) {\n  # Windows tool chain\n',
         'if (is_win && !skia_use_gcc_toolchain) {\n  # Windows tool chain\n'),
    ]
    changed: set[str] = set()
    for relative, old, new in patches:
        path = source / relative
        text = path.read_text(encoding="utf-8")
        if relative == "gn/BUILDCONFIG.gn" and old.startswith('  clang_win') and "skia_use_gcc_toolchain" in text:
            continue
        if old in text:
            path.write_text(text.replace(old, new, 1), encoding="utf-8")
            changed.add(relative)
    for relative in sorted(changed):
        subprocess.run(["git", "-C", str(source), "update-index", "--assume-unchanged",
                        relative], check=True, capture_output=True)
        print(f"Applied GCC compatibility patch: {relative}", flush=True)


def cmake_usable(cmake: Path) -> bool:
    result = subprocess.run([str(cmake), "--version"], capture_output=True, text=True,
                            encoding="utf-8", errors="replace")
    return result.returncode == 0 and "Could not find CMAKE_ROOT" not in result.stderr


def library_path(gn_out: Path, library: str) -> Path:
    for candidate in (gn_out / f"{library}.lib", gn_out / f"lib{library}.a"):
        if candidate.exists():
            return candidate
    raise RuntimeError(f"GN build did not produce {library} (.lib or .a)")


def write_ninja(native_out: Path, source: Path, gn_out: Path, options: argparse.Namespace,
                fingerprint: str) -> None:
    """Generate a Ninja file directly when the bundled CMake lacks its Modules tree."""
    native_out.mkdir(parents=True, exist_ok=True)
    generated = native_out / "generated"
    generated.mkdir(parents=True, exist_ok=True)
    ice = generated / "flowing_ice_png.inc"
    cxx = str(options.gxx).replace("\\", "/")
    python = str(Path(sys.executable)).replace("\\", "/")

    def rel(path: Path) -> str:
        return os.path.relpath(path, native_out).replace("\\", "/")

    includes = [
        NATIVE / "src", NATIVE / "src/skia", source, generated,
        NATIVE / "thirdparty/clipper2/include",
        source / "third_party/externals/freetype/include",
    ]
    include_flags = " ".join(f"-I{rel(path)}" for path in includes)
    common_flags = (f"-std=c++20 -O2 -ffp-contract=off -DSK_RELEASE "
                    f'-DKAROKE_SKIA_FINGERPRINT=\\"{fingerprint}\\" {include_flags}')
    archives = [library_path(gn_out, name) for name in LIBRARIES]
    link_archives = " ".join(rel(path) for path in (
        archives[1], archives[3], archives[2], archives[0]))
    lines = [
        "# Generated by scripts/build-karaoke-skia.py (Ninja fallback).",
        "rule cxx",
        f"  command = {cxx} {common_flags} -MD -MF $out.d -c $in -o $out",
        "  depfile = $out.d",
        "  deps = gcc",
        "rule embed",
        f"  command = {python} {str(NATIVE / 'tools/embed_material_asset.py').replace(chr(92), '/')} $in $out",
        "rule link",
        f"  command = {cxx} $in -o $out -Wl,--start-group {link_archives} -Wl,--end-group -lole32 -luuid -static-libgcc -static-libstdc++",
        "",
        f"build {rel(ice)}: embed {rel(NATIVE / 'assets/flowing_ice.png')}",
    ]
    objects = []
    for relative in NATIVE_SOURCES:
        source_path = NATIVE / relative
        object_path = native_out / (relative.replace("/", "_") + ".o")
        object_path.parent.mkdir(parents=True, exist_ok=True)
        edge = f"build {rel(object_path)}: cxx {rel(source_path)}"
        if relative == "src/skia/core/material_texture.cpp":
            edge += f" | {rel(ice)}"
        lines.append(edge)
        objects.append(rel(object_path))
    binary = native_out / "karaoke_skia_sidecar.exe"
    lines.extend([
        f"build {rel(binary)}: link " + " ".join(objects),
        f"default {rel(binary)}",
        "",
    ])
    (native_out / "build.ninja").write_text("\n".join(lines), encoding="utf-8")
    (native_out / "build-fingerprint.json").write_text(
        json.dumps({"fingerprint": fingerprint, "generator": "ninja-fallback"}, indent=2) + "\n",
        encoding="utf-8")


def arguments(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--fetch-only", action="store_true")
    parser.add_argument("--clean", action="store_true")
    parser.add_argument("--jobs", type=int, default=min(8, os.cpu_count() or 1))
    parser.add_argument("--gcc", type=Path, default=MINGW / "gcc.exe")
    parser.add_argument("--gxx", type=Path, default=MINGW / "g++.exe")
    parser.add_argument("--cmake", type=Path, default=MINGW / "cmake.exe")
    parser.add_argument("--ninja", type=Path, help="Override the pinned GN ninja binary")
    options = parser.parse_args(argv)
    if options.jobs < 1:
        parser.error("--jobs must be positive")
    for name in ("gcc", "gxx", "cmake"):
        if not getattr(options, name).exists():
            parser.error(f"toolchain missing: {getattr(options, name)}")
    cache = Path(os.path.abspath(options.cache_dir))
    if not str(cache).isascii():
        parser.error("Windows GN requires an ASCII --cache-dir path")
    options.cache_dir = cache
    return options


def main(argv: list[str] | None = None) -> int:
    options = arguments(argv)
    lock = json.loads(LOCK_PATH.read_text(encoding="utf-8"))
    root = options.cache_dir
    root.mkdir(parents=True, exist_ok=True)
    # Keep every subprocess temp file inside the workspace as well.
    temp = REPO / ".tmp/karaoke-skia"
    temp.mkdir(parents=True, exist_ok=True)
    for key in ("TMP", "TEMP", "TMPDIR"):
        os.environ[key] = str(temp)
    os.environ["PATH"] = str(MINGW) + os.pathsep + os.environ.get("PATH", "")

    source = fetch_sources(root, lock, cpu_only=True)
    patch_gcc_compat(source)
    tools = fetch_tools(root, lock)
    ninja = options.ninja or tools["ninja"]
    # GN's copy tool calls python3 literally even with --script-executable.
    (root / "tools/python3.cmd").write_text(f'@"{sys.executable}" %*\n', encoding="utf-8")
    wrappers = write_compiler_wrappers(root, options)
    os.environ["PATH"] = str(root / "tools") + os.pathsep + os.environ["PATH"]

    gn_args = dict(lock["common_args"])
    gn_args.update({
        "target_cpu": "x64",
        # Patched BUILDCONFIG.gn adds this opt-in so Windows port sources are
        # kept while the gcc_like toolchain compiles them with MinGW.
        "skia_use_gcc_toolchain": True,
        "cc": wrappers["gcc"].as_posix(),
        "cxx": wrappers["gxx"].as_posix(),
        "skia_enable_ganesh": False,
        "skia_use_vulkan": False,
        "skia_use_metal": False,
        # skcms m150 emits [[clang::musttail]] in its HSW/SKX paths; GCC cannot
        # compile that attribute, and the portable baseline is sufficient here.
        "extra_cflags": [
            "-DSKCMS_DISABLE_HSW", "-DSKCMS_DISABLE_SKX", "-DSKCMS_HAS_MUSTTAIL=0",
            # SK_BUILD_FOR_WIN is set by GN's host detection but __forceinline is MSVC-only.
            "-DSK_ALWAYS_INLINE=inline", "-DSK_NEVER_INLINE=",
            # Skia's XPS source relies on an MSVC-era extern/static friend mismatch.
            "-fpermissive",
        ],
        # Skia's BUILDCONFIG.gn asserts these even for a non-MSVC compiler.
        # Point them at unused in-project locations so GN never calls find_msvc.py.
        "win_vc": (root / "unused-vc").as_posix(),
        "win_toolchain_version": "14.00.00000",
        "win_sdk": (root / "unused-sdk").as_posix(),
        "win_sdk_version": "10.0.00000.0",
    })
    identity = {
        "lock_sha256": sha256(LOCK_PATH),
        "cmake_sha256": sha256(options.cmake),
        "gn_sha256": sha256(tools["gn"]),
        "ninja_sha256": sha256(ninja),
        "compiler": output([str(options.gxx), "--version"]),
        "gn_args": gn_args,
    }
    fingerprint = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    key = "windows-x64-raster"
    gn_out = root / "out" / key
    native_out = root / "native" / key
    if options.fetch_only:
        print(json.dumps({
            "source": str(source),
            "cache": str(root),
            "fingerprint": fingerprint,
            "gn_args": gn_args,
            "tools": {name: str(path) for name, path in tools.items()},
        }, indent=2, ensure_ascii=False), flush=True)
        return 0

    if options.clean:
        for directory in (gn_out, native_out):
            if directory.exists():
                shutil.rmtree(directory)
    gn_out.mkdir(parents=True, exist_ok=True)
    (gn_out / "args.gn").write_text(
        "\n".join(f"{name} = {json.dumps(value)}" for name, value in sorted(gn_args.items())) + "\n",
        encoding="utf-8")
    (gn_out / "build-fingerprint.json").write_text(
        json.dumps({"fingerprint": fingerprint, "identity": identity}, indent=2) + "\n", encoding="utf-8")
    run([tools["gn"], "gen", gn_out, "--fail-on-unused-args",
         "--script-executable=" + sys.executable], cwd=source)
    run([ninja, "-C", gn_out, "-j", options.jobs, *LIBRARIES])
    for library in LIBRARIES:
        library_path(gn_out, library)

    native_out.mkdir(parents=True, exist_ok=True)
    if cmake_usable(options.cmake):
        cmake_args = {
            "KAROKE_SKIA_SOURCE": source.as_posix(),
            "KAROKE_SKIA_LIB_DIR": gn_out.as_posix(),
            "KAROKE_SKIA_FINGERPRINT": fingerprint,
            "KAROKE_PYTHON": Path(sys.executable).as_posix(),
            "CMAKE_BUILD_TYPE": "Release",
            "CMAKE_MAKE_PROGRAM": str(ninja).replace("\\", "/"),
            "CMAKE_CXX_COMPILER": str(options.gxx).replace("\\", "/"),
        }
        run([options.cmake, "-S", NATIVE, "-B", native_out, "-G", "Ninja",
             *[f"-D{name}={value}" for name, value in cmake_args.items()]])
        run([options.cmake, "--build", native_out, "--parallel", options.jobs])
    else:
        print(f"Bundled CMake has no Modules tree; using Ninja fallback: {options.cmake}", flush=True)
        write_ninja(native_out, source, gn_out, options, fingerprint)
        run([ninja, "-C", native_out, "-j", options.jobs])
    binary = native_out / "karaoke_skia_sidecar.exe"
    print(f"Built: {binary}\nFingerprint: {fingerprint}", flush=True)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (RuntimeError, subprocess.CalledProcessError) as error:
        print(f"Karaoke Skia build failed: {error}", file=sys.stderr)
        raise SystemExit(1)
