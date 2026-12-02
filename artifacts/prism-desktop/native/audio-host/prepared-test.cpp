#include "audio-core.hpp"
#include "prepared-pcm.hpp"
#include <iostream>
#include <stdexcept>

static void check(bool ok, const char* message) { if (!ok) throw std::runtime_error(message); }
static std::vector<uint8_t> fixture() {
  std::vector<uint8_t> bytes(44 + 480 * 4, 0);
  auto text = [&](size_t p, const char* value) { std::memcpy(bytes.data() + p,value,4); };
  auto u16 = [&](size_t p, unsigned value) { bytes[p] = value & 255; bytes[p + 1] = (value >> 8) & 255; };
  auto u32 = [&](size_t p, unsigned value) { u16(p,value & 65535); u16(p + 2,value >> 16); };
  text(0,"RIFF"); u32(4,unsigned(bytes.size() - 8)); text(8,"WAVE"); text(12,"fmt ");
  u32(16,16); u16(20,1); u16(22,2); u32(24,48000); u32(28,192000);
  u16(32,4); u16(34,16); text(36,"data"); u32(40,unsigned(bytes.size() - 44));
  // Silence followed by distinct left/right signed values and a final sample.
  u16(44 + 96 * 4,32767); u16(46 + 96 * 4,32768);
  u16(bytes.size() - 4,16384); u16(bytes.size() - 2,49152);
  return bytes;
}
int main() {
  const auto bytes = fixture();
  auto pcm = prism::decodePreparedPcm(bytes);
  check(pcm.rate == 48000 && pcm.channels == 2 && pcm.samples.size() == 960,"decoded format");
  prism::AudioCore core;
  core.configure(pcm.rate,pcm.channels); core.setPrepared(pcm.samples.data(),480);
  std::vector<float> output(576 * 2,99);
  core.render(output.data(),95);
  check(!core.preparedEnded && core.preparedPosition == 95,"partial callback progress");
  core.render(output.data() + 190,481);
  check(core.preparedEnded && core.preparedPosition == 480 && core.clock == 576,"EOF progress bounded to media");
  for (unsigned f = 0; f < 96; ++f) check(output[f * 2] == 0 && output[f * 2 + 1] == 0,"preserved initial silence");
  check(output[192] == 1 && output[193] == -1,"stereo polarity and full-scale PCM conversion");
  check(output[958] > .5f && output[959] == -.5f,"last sample retained");
  for (unsigned i = 960; i < output.size(); ++i) check(output[i] == 0,"EOF zero fill without overread");
  core.render(output.data(),96);
  for (unsigned i = 0; i < 192; ++i) check(output[i] == 0,"remains silent after EOF");
  for (const unsigned offset : {0u,4u,8u,12u,16u,20u,22u,24u,28u,32u,34u,36u,40u}) {
    auto invalid = bytes; invalid[offset] ^= 1;
    bool rejected = false;
    try { prism::decodePreparedPcm(invalid); } catch (const std::exception&) { rejected = true; }
    check(rejected,"malformed format rejected");
  }
  bool truncated = false;
  try { prism::decodePreparedPcm({0,1}); } catch (const std::exception&) { truncated = true; }
  check(truncated,"truncation rejected");
  std::cout << "Prepared native PCM: exact stereo samples, onset, callback boundaries, EOF and malformed WAV checks passed.\n";
}
