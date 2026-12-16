// SoundFlow Karaoke Skia sidecar.
// Rendering core ported from karaoke-studio native/subtitle_renderer (GPL-3.0);
// this port and its protocol adapter are AGPL-3.0. See README.md.
#include "json.hpp"
#include "core/prepared_scene.h"
#include "raster/raster_surface.h"

#include "include/core/SkCanvas.h"
#include "include/core/SkColor.h"
#include "include/core/SkColorSpace.h"
#include "include/core/SkPixmap.h"
#include "include/core/SkSurface.h"

#include <cstdint>
#include <fstream>
#include <iostream>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

#ifndef KAROKE_SKIA_FINGERPRINT
#define KAROKE_SKIA_FINGERPRINT "unknown"
#endif

namespace {
using karaoke::skia::json::Array;
using karaoke::skia::json::Value;

std::string readFile(const std::string& path) {
    std::ifstream stream(path, std::ios::binary);
    if (!stream) throw std::runtime_error("cannot open font file: " + path);
    return std::string(std::istreambuf_iterator<char>(stream), std::istreambuf_iterator<char>());
}

std::uint32_t parseArgb(const Value* value, std::uint32_t fallback) {
    if (!value || !value->isString()) return fallback;
    const std::string text = value->stringValue();
    if (text.size() != 8) return fallback;
    std::uint32_t result = 0;
    for (const char c : text) {
        result <<= 4;
        if (c >= '0' && c <= '9') result |= static_cast<std::uint32_t>(c - '0');
        else if (c >= 'a' && c <= 'f') result |= static_cast<std::uint32_t>(c - 'a' + 10);
        else if (c >= 'A' && c <= 'F') result |= static_cast<std::uint32_t>(c - 'A' + 10);
        else return fallback;
    }
    return result;
}

std::vector<std::uint32_t> utf8Codepoints(const std::string& text) {
    std::vector<std::uint32_t> result;
    std::size_t i = 0;
    while (i < text.size()) {
        const unsigned char lead = static_cast<unsigned char>(text[i]);
        std::uint32_t codepoint = 0;
        std::size_t length = 1;
        if (lead < 0x80) codepoint = lead;
        else if ((lead & 0xe0) == 0xc0) { codepoint = lead & 0x1f; length = 2; }
        else if ((lead & 0xf0) == 0xe0) { codepoint = lead & 0x0f; length = 3; }
        else if ((lead & 0xf8) == 0xf0) { codepoint = lead & 0x07; length = 4; }
        else throw std::runtime_error("invalid UTF-8 in subtitle text");
        if (i + length > text.size()) throw std::runtime_error("truncated UTF-8 in subtitle text");
        for (std::size_t j = 1; j < length; ++j) {
            const unsigned char next = static_cast<unsigned char>(text[i + j]);
            if ((next & 0xc0) != 0x80) throw std::runtime_error("invalid UTF-8 continuation");
            codepoint = (codepoint << 6) | (next & 0x3f);
        }
        result.push_back(codepoint);
        i += length;
    }
    return result;
}

std::string hashBytes(const std::uint8_t* bytes, std::size_t size) {
    std::uint64_t hash = 1469598103934665603ULL;
    for (std::size_t i = 0; i < size; ++i) {
        hash ^= bytes[i];
        hash *= 1099511628211ULL;
    }
    static constexpr char kHex[] = "0123456789abcdef";
    std::string result;
    for (int shift = 60; shift >= 0; shift -= 4)
        result.push_back(kHex[(hash >> shift) & 0xf]);
    return result;
}

void writeReply(const Value& value) {
    std::cout << karaoke::skia::json::dump(value) << '\n' << std::flush;
}

Value ok(const std::string& event, const std::string& id = {}) {
    Value value = {{"ok", true}, {"event", event}};
    if (!id.empty()) value["id"] = id;
    return value;
}

Value failure(const std::string& message, const std::string& id = {}) {
    Value value = {{"ok", false}, {"event", "error"}, {"error", message}};
    if (!id.empty()) value["id"] = id;
    return value;
}

class Sidecar {
public:
    Value configure(const Value& request) {
        ::subtitle::skia::SubtitleInput input;
        input.width = request.find("width") ? request.find("width")->intValue() : 0;
        input.height = request.find("height") ? request.find("height")->intValue() : 0;
        if (input.width < 1 || input.height < 1 || input.width > 8192 || input.height > 8192)
            throw std::runtime_error("invalid canvas size (1..8192 required)");

        const Value* defaultFont = request.find("font_path");
        const Value* defaultFontBase64 = request.find("font_base64");
        for (const auto& line : request.find("lines") ? request.find("lines")->arrayValue() : Array{}) {
            if (!line.isObject()) throw std::runtime_error("each line must be an object");
            ::subtitle::skia::SubtitleLine prepared;
            const std::string fontBase64 = line.find("font_base64")
                ? line.find("font_base64")->stringValue()
                : (defaultFontBase64 ? defaultFontBase64->stringValue() : std::string{});
            if (!fontBase64.empty()) {
                const std::string decoded = karaoke::skia::json::base64Decode(fontBase64);
                prepared.fontBytes.assign(decoded.begin(), decoded.end());
            } else {
                const Value* fontPath = line.find("font_path") ? line.find("font_path") : defaultFont;
                if (!fontPath || fontPath->stringValue().empty())
                    throw std::runtime_error("configure requires font_path or font_base64");
                const std::string bytes = readFile(fontPath->stringValue());
                prepared.fontBytes.assign(bytes.begin(), bytes.end());
            }
            prepared.fontSize = static_cast<float>(line.find("font_size") ? line.find("font_size")->numberValue(40) : 40);
            prepared.letterSpacing = static_cast<float>(line.find("letter_spacing") ? line.find("letter_spacing")->numberValue() : 0);
            prepared.spaceWidth = static_cast<float>(line.find("space_width") ? line.find("space_width")->numberValue(8) : 8);
            prepared.centerX = static_cast<float>(line.find("center_x") ? line.find("center_x")->numberValue() : input.width / 2.0);
            prepared.bottomY = static_cast<float>(line.find("bottom_y") ? line.find("bottom_y")->numberValue() : input.height * 0.9);
            prepared.beforeArgb = parseArgb(line.find("before_argb"), 0xffffffffu);
            prepared.afterArgb = parseArgb(line.find("after_argb"), 0xffff5a6fu);
            prepared.visibleStartMs = line.find("start_ms") ? line.find("start_ms")->intValue() : 0;
            prepared.visibleEndMs = line.find("end_ms") ? line.find("end_ms")->intValue() : 60000;

            if (const Value* text = line.find("text")) {
                for (const std::uint32_t codepoint : utf8Codepoints(text->stringValue()))
                    prepared.cells.push_back({codepoint, prepared.visibleStartMs, prepared.visibleEndMs});
            }
            if (const Value* cells = line.find("cells")) {
                prepared.cells.clear();
                for (const auto& cell : cells->arrayValue()) {
                    if (!cell.isObject()) throw std::runtime_error("each cell must be an object");
                    std::uint32_t codepoint = cell.find("codepoint")
                        ? static_cast<std::uint32_t>(cell.find("codepoint")->intValue()) : 0;
                    if (cell.find("ch")) {
                        const auto points = utf8Codepoints(cell.find("ch")->stringValue());
                        if (points.size() != 1) throw std::runtime_error("cell.ch must contain one character");
                        codepoint = points.front();
                    }
                    prepared.cells.push_back({codepoint,
                        cell.find("start_ms") ? cell.find("start_ms")->intValue() : prepared.visibleStartMs,
                        cell.find("end_ms") ? cell.find("end_ms")->intValue() : prepared.visibleEndMs});
                }
            }
            input.lines.push_back(std::move(prepared));
        }
        if (input.lines.empty()) throw std::runtime_error("configure requires at least one line");
        scene_ = std::make_shared<::subtitle::skia::PreparedScene>(input);
        return ok("configured");
    }

    Value renderFrame(const Value& request) const {
        if (!scene_) throw std::runtime_error("configure must be called before render_frame");
        const int timeMs = request.find("time_ms") ? request.find("time_ms")->intValue() : 0;
        const int width = scene_->width(), height = scene_->height();
        auto surface = ::subtitle::skia::makeRasterSurface(width, height);
        if (!surface) throw std::runtime_error("raster surface creation failed");
        auto* canvas = surface->getCanvas();
        canvas->clear(SK_ColorTRANSPARENT);
        scene_->draw(*canvas, timeMs);
        const auto info = SkImageInfo::Make(width, height, kRGBA_8888_SkColorType,
                                            kUnpremul_SkAlphaType, SkColorSpace::MakeSRGB());
        std::vector<std::uint8_t> pixels(static_cast<std::size_t>(width) * height * 4);
        if (!surface->readPixels(info, pixels.data(), static_cast<std::size_t>(width) * 4, 0, 0))
            throw std::runtime_error("raster readback failed");
        Value reply = ok("frame");
        reply["width"] = width;
        reply["height"] = height;
        reply["time_ms"] = timeMs;
        reply["pixel_format"] = "rgba8888";
        reply["checksum"] = hashBytes(pixels.data(), pixels.size());
        if (request.find("pixels") && request.find("pixels")->stringValue() == "base64")
            reply["pixels_base64"] = karaoke::skia::json::base64Encode(pixels.data(), pixels.size());
        return reply;
    }

private:
    std::shared_ptr<const ::subtitle::skia::PreparedScene> scene_;
};

Value handle(const Value& request, Sidecar& sidecar, bool& running, const std::string& id) {
    const std::string cmd = request.find("cmd") ? request.find("cmd")->stringValue() : "";
    if (cmd == "ping") {
        Value reply = ok("pong", id);
        if (request.find("echo")) reply["echo"] = *request.find("echo");
        return reply;
    }
    if (cmd == "backend_info") {
        Value reply = ok("backend_info", id);
        reply["backend"] = "skia";
        reply["api"] = "raster";
        reply["execution_target"] = "raster";
        reply["hardware"] = false;
        reply["adapter_name"] = "Skia Raster (CPU)";
        reply["pixel_format"] = "rgba8888";
        reply["alpha_type"] = "unpremultiplied";
        reply["origin"] = "top_left";
        reply["color_space"] = "srgb";
        reply["fingerprint"] = KAROKE_SKIA_FINGERPRINT;
        reply["protocol"] = 1;
        return reply;
    }
    if (cmd == "configure") {
        Value reply = sidecar.configure(request);
        if (!id.empty()) reply["id"] = id;
        return reply;
    }
    if (cmd == "render_frame") {
        Value reply = sidecar.renderFrame(request);
        if (!id.empty()) reply["id"] = id;
        return reply;
    }
    if (cmd == "shutdown") {
        running = false;
        return ok("shutdown", id);
    }
    throw std::runtime_error("unsupported command: " + (cmd.empty() ? "<empty>" : cmd));
}

}  // namespace

int main() {
    using namespace karaoke::skia::json;
    Value ready = ok("ready");
    ready["backend"] = "skia";
    ready["api"] = "raster";
    ready["execution_targets"] = Array{Value("raster")};
    ready["pixel_formats"] = Array{Value("rgba8888")};
    ready["fingerprint"] = KAROKE_SKIA_FINGERPRINT;
    writeReply(ready);

    Sidecar sidecar;
    bool running = true;
    std::string line;
    while (running && std::getline(std::cin, line)) {
        if (line.empty()) continue;
        std::string id;
        try {
            const Value request = parse(line);
            if (!request.isObject()) throw std::runtime_error("request must be a JSON object");
            if (const Value* value = request.find("id")) id = value->stringValue();
            writeReply(handle(request, sidecar, running, id));
        } catch (const std::exception& error) {
            writeReply(failure(error.what(), id));
        }
    }
    return 0;
}
