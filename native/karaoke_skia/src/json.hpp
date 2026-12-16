// Minimal dependency-free JSON reader/writer for the Karaoke Skia sidecar.
// This file is part of the SoundFlow port of karaoke-studio's native renderer.
// Upstream project: GPL-3.0; this port is distributed under AGPL-3.0.
#pragma once

#include <array>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <map>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>
#include <variant>
#include <vector>

namespace karaoke::skia::json {

struct Value;
using Object = std::map<std::string, Value>;
using Array = std::vector<Value>;

struct Value {
    std::variant<std::monostate, bool, double, std::string, Array, Object> data;

    Value() = default;
    Value(bool v) : data(v) {}
    Value(int v) : data(static_cast<double>(v)) {}
    Value(std::uint64_t v) : data(static_cast<double>(v)) {}
    Value(double v) : data(v) {}
    Value(const char* v) : data(std::string(v)) {}
    Value(std::string v) : data(std::move(v)) {}
    Value(Array v) : data(std::move(v)) {}
    Value(Object v) : data(std::move(v)) {}
    Value(std::initializer_list<std::pair<const char*, Value>> entries) : data(Object{}) {
        for (const auto& entry : entries)
            (*this)[entry.first] = entry.second;
    }

    bool isNull() const { return std::holds_alternative<std::monostate>(data); }
    bool isBool() const { return std::holds_alternative<bool>(data); }
    bool isNumber() const { return std::holds_alternative<double>(data); }
    bool isString() const { return std::holds_alternative<std::string>(data); }
    bool isArray() const { return std::holds_alternative<Array>(data); }
    bool isObject() const { return std::holds_alternative<Object>(data); }

    bool boolValue(bool fallback = false) const {
        return isBool() ? std::get<bool>(data) : fallback;
    }
    double numberValue(double fallback = 0) const {
        return isNumber() ? std::get<double>(data) : fallback;
    }
    int intValue(int fallback = 0) const {
        return isNumber() ? static_cast<int>(std::get<double>(data)) : fallback;
    }
    std::string stringValue(const std::string& fallback = {}) const {
        return isString() ? std::get<std::string>(data) : fallback;
    }
    const Array& arrayValue() const {
        static const Array empty;
        return isArray() ? std::get<Array>(data) : empty;
    }
    const Object& objectValue() const {
        static const Object empty;
        return isObject() ? std::get<Object>(data) : empty;
    }
    const Value* find(const std::string& key) const {
        if (!isObject()) return nullptr;
        const auto& object = std::get<Object>(data);
        const auto it = object.find(key);
        return it == object.end() ? nullptr : &it->second;
    }
    Value& operator[](const std::string& key) {
        if (!isObject()) data = Object{};
        return std::get<Object>(data)[key];
    }
    Value& operator=(std::initializer_list<std::pair<const char*, Value>> entries) {
        data = Object{};
        for (const auto& entry : entries)
            (*this)[entry.first] = entry.second;
        return *this;
    }
    void push(Value value) {
        if (!isArray()) data = Array{};
        std::get<Array>(data).push_back(std::move(value));
    }
};

namespace detail {

class Parser {
public:
    explicit Parser(const std::string& text) : text_(text) {}

    Value parse() {
        skipWhitespace();
        Value value = parseValue();
        skipWhitespace();
        if (position_ != text_.size()) fail("trailing characters");
        return value;
    }

private:
    const std::string& text_;
    std::size_t position_ = 0;
    int depth_ = 0;

    [[noreturn]] void fail(const char* reason) const {
        throw std::runtime_error(std::string("JSON parse error at byte ") +
                                 std::to_string(position_) + ": " + reason);
    }
    void skipWhitespace() {
        while (position_ < text_.size() &&
               (text_[position_] == ' ' || text_[position_] == '\t' ||
                text_[position_] == '\r' || text_[position_] == '\n'))
            ++position_;
    }
    char peek() const {
        if (position_ >= text_.size()) fail("unexpected end");
        return text_[position_];
    }
    void expect(char expected) {
        if (peek() != expected) fail("unexpected character");
        ++position_;
    }
    bool consume(const char* literal) {
        const std::size_t length = std::strlen(literal);
        if (text_.compare(position_, length, literal) != 0) return false;
        position_ += length;
        return true;
    }
    Value parseValue() {
        if (++depth_ > 64) fail("nesting too deep");
        skipWhitespace();
        Value result;
        switch (peek()) {
            case '{': result = parseObject(); break;
            case '[': result = parseArray(); break;
            case '"': result = Value(parseString()); break;
            case 't': if (!consume("true")) fail("invalid literal"); result = Value(true); break;
            case 'f': if (!consume("false")) fail("invalid literal"); result = Value(false); break;
            case 'n': if (!consume("null")) fail("invalid literal"); break;
            default:
                if (peek() == '-' || std::isdigit(static_cast<unsigned char>(peek())))
                    result = Value(parseNumber());
                else fail("unexpected token");
        }
        --depth_;
        return result;
    }
    Object parseObject() {
        expect('{');
        Object object;
        skipWhitespace();
        if (peek() == '}') { ++position_; return object; }
        for (;;) {
            skipWhitespace();
            if (peek() != '"') fail("object key must be a string");
            std::string key = parseString();
            skipWhitespace();
            expect(':');
            object[std::move(key)] = parseValue();
            skipWhitespace();
            if (peek() == ',') { ++position_; continue; }
            expect('}');
            return object;
        }
    }
    Array parseArray() {
        expect('[');
        Array array;
        skipWhitespace();
        if (peek() == ']') { ++position_; return array; }
        for (;;) {
            array.push_back(parseValue());
            skipWhitespace();
            if (peek() == ',') { ++position_; continue; }
            expect(']');
            return array;
        }
    }
    static void appendUtf8(std::string& out, std::uint32_t codepoint) {
        if (codepoint <= 0x7f) out.push_back(static_cast<char>(codepoint));
        else if (codepoint <= 0x7ff) {
            out.push_back(static_cast<char>(0xc0 | (codepoint >> 6)));
            out.push_back(static_cast<char>(0x80 | (codepoint & 0x3f)));
        } else if (codepoint <= 0xffff) {
            out.push_back(static_cast<char>(0xe0 | (codepoint >> 12)));
            out.push_back(static_cast<char>(0x80 | ((codepoint >> 6) & 0x3f)));
            out.push_back(static_cast<char>(0x80 | (codepoint & 0x3f)));
        } else {
            out.push_back(static_cast<char>(0xf0 | (codepoint >> 18)));
            out.push_back(static_cast<char>(0x80 | ((codepoint >> 12) & 0x3f)));
            out.push_back(static_cast<char>(0x80 | ((codepoint >> 6) & 0x3f)));
            out.push_back(static_cast<char>(0x80 | (codepoint & 0x3f)));
        }
    }
    std::uint32_t parseHex4() {
        if (position_ + 4 > text_.size()) fail("short unicode escape");
        std::uint32_t result = 0;
        for (int i = 0; i < 4; ++i) {
            const char c = text_[position_++];
            result <<= 4;
            if (c >= '0' && c <= '9') result += static_cast<std::uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') result += static_cast<std::uint32_t>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') result += static_cast<std::uint32_t>(c - 'A' + 10);
            else fail("invalid unicode escape");
        }
        return result;
    }
    std::string parseString() {
        expect('"');
        std::string result;
        for (;;) {
            const char c = peek();
            ++position_;
            if (c == '"') return result;
            if (static_cast<unsigned char>(c) < 0x20) fail("control character in string");
            if (c != '\\') { result.push_back(c); continue; }
            const char escaped = peek();
            ++position_;
            switch (escaped) {
                case '"': result.push_back('"'); break;
                case '\\': result.push_back('\\'); break;
                case '/': result.push_back('/'); break;
                case 'b': result.push_back('\b'); break;
                case 'f': result.push_back('\f'); break;
                case 'n': result.push_back('\n'); break;
                case 'r': result.push_back('\r'); break;
                case 't': result.push_back('\t'); break;
                case 'u': {
                    std::uint32_t codepoint = parseHex4();
                    if (codepoint >= 0xd800 && codepoint <= 0xdbff) {
                        if (peek() != '\\') fail("unpaired surrogate");
                        ++position_;
                        if (peek() != 'u') fail("unpaired surrogate");
                        ++position_;
                        const std::uint32_t low = parseHex4();
                        if (low < 0xdc00 || low > 0xdfff) fail("invalid surrogate pair");
                        codepoint = 0x10000 + ((codepoint - 0xd800) << 10) + (low - 0xdc00);
                    }
                    appendUtf8(result, codepoint);
                    break;
                }
                default: fail("invalid escape");
            }
        }
    }
    double parseNumber() {
        const std::size_t start = position_;
        if (peek() == '-') ++position_;
        while (position_ < text_.size() && std::isdigit(static_cast<unsigned char>(text_[position_]))) ++position_;
        if (position_ < text_.size() && text_[position_] == '.') {
            ++position_;
            while (position_ < text_.size() && std::isdigit(static_cast<unsigned char>(text_[position_]))) ++position_;
        }
        if (position_ < text_.size() && (text_[position_] == 'e' || text_[position_] == 'E')) {
            ++position_;
            if (position_ < text_.size() && (text_[position_] == '+' || text_[position_] == '-')) ++position_;
            while (position_ < text_.size() && std::isdigit(static_cast<unsigned char>(text_[position_]))) ++position_;
        }
        try {
            return std::stod(text_.substr(start, position_ - start));
        } catch (const std::exception&) {
            fail("invalid number");
        }
    }
};

inline void writeString(std::ostream& out, const std::string& value) {
    out << '"';
    for (const unsigned char c : value) {
        switch (c) {
            case '"': out << "\\\""; break;
            case '\\': out << "\\\\"; break;
            case '\b': out << "\\b"; break;
            case '\f': out << "\\f"; break;
            case '\n': out << "\\n"; break;
            case '\r': out << "\\r"; break;
            case '\t': out << "\\t"; break;
            default:
                if (c < 0x20) {
                    static constexpr char kHex[] = "0123456789abcdef";
                    out << "\\u00" << kHex[c >> 4] << kHex[c & 0xf];
                } else out << static_cast<char>(c);
        }
    }
    out << '"';
}

inline void writeValue(std::ostream& out, const Value& value) {
    if (value.isNull()) out << "null";
    else if (value.isBool()) out << (value.boolValue() ? "true" : "false");
    else if (value.isNumber()) {
        const double number = value.numberValue();
        if (std::isfinite(number)) out.precision(17), out << number;
        else out << "null";
    } else if (value.isString()) writeString(out, value.stringValue());
    else if (value.isArray()) {
        out << '[';
        bool first = true;
        for (const auto& item : value.arrayValue()) {
            if (!first) out << ',';
            first = false;
            writeValue(out, item);
        }
        out << ']';
    } else {
        out << '{';
        bool first = true;
        for (const auto& [key, item] : value.objectValue()) {
            if (!first) out << ',';
            first = false;
            writeString(out, key);
            out << ':';
            writeValue(out, item);
        }
        out << '}';
    }
}

}  // namespace detail

inline Value parse(const std::string& text) { return detail::Parser(text).parse(); }

inline std::string dump(const Value& value) {
    std::ostringstream out;
    detail::writeValue(out, value);
    return out.str();
}

inline std::string base64Decode(const std::string& input) {
    static constexpr char kAlphabet[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::array<int, 256> lookup{};
    lookup.fill(-1);
    for (int i = 0; i < 64; ++i) lookup[static_cast<unsigned char>(kAlphabet[i])] = i;
    std::string output;
    int buffer = 0, bits = 0;
    for (const unsigned char c : input) {
        if (c == '=') break;
        const int value = lookup[c];
        if (value < 0) throw std::runtime_error("invalid base64 payload");
        buffer = (buffer << 6) | value;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            output.push_back(static_cast<char>((buffer >> bits) & 0xff));
        }
    }
    return output;
}

inline std::string base64Encode(const unsigned char* bytes, std::size_t size) {
    static constexpr char kAlphabet[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string output;
    output.reserve(((size + 2) / 3) * 4);
    for (std::size_t i = 0; i < size; i += 3) {
        const std::uint32_t chunk = (static_cast<std::uint32_t>(bytes[i]) << 16) |
            (i + 1 < size ? static_cast<std::uint32_t>(bytes[i + 1]) << 8 : 0) |
            (i + 2 < size ? static_cast<std::uint32_t>(bytes[i + 2]) : 0);
        output.push_back(kAlphabet[(chunk >> 18) & 0x3f]);
        output.push_back(kAlphabet[(chunk >> 12) & 0x3f]);
        output.push_back(i + 1 < size ? kAlphabet[(chunk >> 6) & 0x3f] : '=');
        output.push_back(i + 2 < size ? kAlphabet[chunk & 0x3f] : '=');
    }
    return output;
}

}  // namespace karaoke::skia::json
