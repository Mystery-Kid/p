export const maximumPreparedAudioBytes = 128 * 1024 * 1024;

/** This narrow format is shared with the native decoder; never accept a path from renderer IPC. */
export function validatePreparedAudio(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength < 48 || value.byteLength > maximumPreparedAudioBytes) {
    throw new Error("Prepared playback requires a complete PCM16 WAV under 128 MiB.");
  }
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
  const text = (p: number, expected: string) => [...expected].every((c, i) => view.getUint8(p + i) === c.charCodeAt(0));
  if (!text(0, "RIFF") || !text(8, "WAVEfmt ") || !text(36, "data") ||
      view.getUint32(4, true) !== value.byteLength - 8 || view.getUint32(16, true) !== 16 ||
      view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 2 ||
      view.getUint32(24, true) !== 48000 || view.getUint32(28, true) !== 192000 ||
      view.getUint16(32, true) !== 4 || view.getUint16(34, true) !== 16 ||
      view.getUint32(40, true) !== value.byteLength - 44 || (value.byteLength - 44) % 4 !== 0) {
    throw new Error("Prepared native playback accepts only PRISM stereo 48 kHz PCM16 WAV renders.");
  }
  return value;
}
