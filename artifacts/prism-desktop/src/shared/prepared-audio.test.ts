import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePreparedAudio, maximumPreparedAudioBytes } from "./prepared-audio";
import { encodePcm16Wav } from "../renderer/audio/wav";

const fixture = () => encodePcm16Wav([
  new Float32Array([0, .5, -.5, 1, -1]),
  new Float32Array([0, -.5, .5, -1, 1]),
], 48000);

test("prepared playback accepts exactly the canonical stereo 48kHz renderer output", () => {
  const bytes = fixture();
  assert.equal(validatePreparedAudio(bytes), bytes);
  const larger = new Uint8Array(bytes.length + 7);
  larger.set(bytes, 3);
  assert.equal(validatePreparedAudio(larger.subarray(3, 3 + bytes.length)).length, bytes.length,
    "validation must honor a typed array's byte offset");
});

test("prepared IPC rejects file paths, malformed sizes, wrong rates/channels and encodings", () => {
  for (const value of [null, undefined, {}, "C:\\untrusted.wav", new ArrayBuffer(64), new Uint8Array(47)]) {
    assert.throws(() => validatePreparedAudio(value));
  }
  for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const bytes = fixture();
    bytes[offset] ^= 1;
    assert.throws(() => validatePreparedAudio(bytes), `modified header at ${offset}`);
  }
  assert.throws(() => validatePreparedAudio(encodePcm16Wav([new Float32Array(4)], 48000)));
  assert.throws(() => validatePreparedAudio(encodePcm16Wav([new Float32Array(4), new Float32Array(4)], 44100)));
  assert.throws(() => validatePreparedAudio(fixture().slice(0, -1)));
  assert.throws(() => validatePreparedAudio(new Uint8Array(maximumPreparedAudioBytes + 1)));
});
