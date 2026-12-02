#pragma once
#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <vector>

namespace prism {
constexpr size_t maximumPreparedBytes = 128 * 1024 * 1024;
struct PreparedPcm {
  unsigned rate = 0, channels = 0;
  std::vector<float> samples;
};

// Deliberately accepts only PRISM's canonical PCM16 WAV export, not arbitrary
// codecs or extensible chunks. All parsing and allocation are control-thread work.
inline PreparedPcm decodePreparedPcm(const std::vector<uint8_t>& bytes) {
  auto require = [](bool valid) { if (!valid) throw std::runtime_error("Invalid prepared PCM16 WAV"); };
  require(bytes.size() >= 48 && bytes.size() <= maximumPreparedBytes);
  auto u16 = [&](size_t p) { return unsigned(bytes[p]) | (unsigned(bytes[p + 1]) << 8); };
  auto u32 = [&](size_t p) { return uint32_t(u16(p)) | (uint32_t(u16(p + 2)) << 16); };
  require(std::memcmp(bytes.data(), "RIFF", 4) == 0 &&
          std::memcmp(bytes.data() + 8, "WAVEfmt ", 8) == 0 &&
          std::memcmp(bytes.data() + 36, "data", 4) == 0);
  require(u32(4) == bytes.size() - 8 && u32(16) == 16 && u16(20) == 1);
  // The existing full-song renderer uses stereo 48kHz. Refuse conversion rather
  // than changing saved sounds or pretending to support unimplemented resampling.
  require(u16(22) == 2 && u32(24) == 48000 && u32(28) == 192000 &&
          u16(32) == 4 && u16(34) == 16 && u32(40) == bytes.size() - 44 &&
          u32(40) % 4 == 0);
  PreparedPcm result;
  result.rate = 48000; result.channels = 2;
  result.samples.resize((bytes.size() - 44) / 2);
  for (size_t i = 0; i < result.samples.size(); ++i) {
    const auto raw = u16(44 + i * 2);
    const int sample = raw >= 32768 ? int(raw) - 65536 : int(raw);
    result.samples[i] = static_cast<float>(sample) / (sample < 0 ? 32768.f : 32767.f);
  }
  return result;
}
}
