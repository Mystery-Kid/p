import { createRoot } from "react-dom/client";
import { NativePreparedPlayback } from "../components/NativePreparedPlayback";
import { AudioEngine } from "./AudioEngine";
import { renderSessionWav } from "./render";
import type { SongSession } from "@shared/types";
import type { NativeAudioStatus } from "@shared/native-audio";
import { encodePcm16Wav } from "./wav";

const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(`Prepared UI: ${message}`); };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean, label: string) {
  for (let i = 0; i < 200; ++i) { if (predicate()) return; await wait(10); }
  throw new Error(`Prepared UI timed out: ${label}`);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** Explicit bridge fixtures: lifecycle/UI acceptance, not physical WASAPI sound. */
export async function runPreparedPlaybackChecks(session: SongSession): Promise<string> {
  const realEngine = new AudioEngine(() => "");
  try {
    const unavailable = async () => { throw new Error("MIDI-only fixture must not request media"); };
    const expected = await renderSessionWav(session, unavailable);
    const prepared = await realEngine.prepareNativeMix(session);
    assert(expected.length === prepared.length && expected.every((byte, i) => byte === prepared[i]),
      "prepared mix must preserve the exact existing WAV render");
    let cancelled = false;
    try { await realEngine.prepareNativeMix(session, () => true); } catch { cancelled = true; }
    assert(cancelled, "a cancelled real render must not hand over output");
  } finally { await realEngine.dispose(); }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const original = window.prism;
  const config = { deviceId: "wasapi:fixture", mode: "wasapi-shared" as const, channels: 2, sampleRate: 48000, bufferFrames: 256 };
  const stopped: NativeAudioStatus = { available: true, asioCompiled: false, devices: [], active: null,
    protocolVersion: 1, error: null, savedConfiguration: config, stage: "device-host" };
  const playing: NativeAudioStatus = { ...stopped, active: { configuration: config, running: true, sampleRate: 48000,
    outputLatencySeconds: .2, clockFrames: 0, minimumCallbackFrames: 256, maximumCallbackFrames: 256, xruns: 0,
    preparedPlayback: { positionFrames: 0, totalFrames: 48000, ended: false } } };
  const wav = encodePcm16Wav([new Float32Array(480), new Float32Array(480)], 48000);
  let render = deferred<Uint8Array>(), start = deferred<NativeAudioStatus>();
  let renders = 0, starts = 0, stops = 0, busy = false, status = stopped;
  let eofObserved = 0, stoppedAt = 0;
  const engine = { prepareNativeMix: () => { ++renders; return render.promise; } } as unknown as AudioEngine;
  window.prism = { ...original,
    nativeAudioStatus: async () => {
      if (status.active?.preparedPlayback?.ended && !eofObserved) eofObserved = performance.now();
      return status;
    },
    nativeAudioPlayPrepared: async () => { ++starts; return start.promise; },
    nativeAudioStopPrepared: async () => { ++stops; stoppedAt = performance.now(); status = stopped; },
  };
  let song = session;
  const paint = () => root.render(<NativePreparedPlayback engine={engine} session={song} recording={false} busy={false}
    onPreparing={value => { busy = value; }} onBeforePrepare={() => undefined} />);
  const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  const clickStart = async () => {
    await until(() => Boolean(button("native-prepared-play") && !button("native-prepared-play")!.disabled), "ready to prepare");
    button("native-prepared-play")!.click();
  };
  try {
    paint();
    await clickStart();
    await until(() => renders === 1, "first render");
    song = { ...song, masterVolume: song.masterVolume * .9 };
    paint();
    await until(() => stops >= 1, "song edit cancels pending render");
    render.resolve(wav);
    await until(() => !button("native-prepared-play")!.disabled, "cancelled render settled");
    assert(starts === 0, "stale rendered mix must never start");

    render = deferred(); render.resolve(wav);
    await clickStart();
    await until(() => starts === 1, "native start requested");
    button("native-prepared-stop")!.click();
    const cancellationStops = stops;
    start.resolve(playing);
    await until(() => stops > cancellationStops, "late start stopped again");
    await until(() => !button("native-prepared-play")!.disabled, "cancelled native start settled");

    start = deferred(); start.resolve(playing);
    await clickStart();
    await until(() => button("native-prepared-stop")?.textContent === "Stop", "playing");
    assert(!busy, "normal compatibility playback must not be blocked while native preview plays");
    const beforeEnd = stops;
    status = { ...playing, active: { ...playing.active!, preparedPlayback: { positionFrames: 48000, totalFrames: 48000, ended: true } } };
    await until(() => eofObserved > 0, "EOF observed");
    await wait(150);
    assert(stops === beforeEnd, "EOF must not cut off queued device audio");
    await until(() => stops > beforeEnd, "natural end after output drain");
    assert(stoppedAt - eofObserved >= 300, "output latency plus safety margin honored");
    await until(() => !button("native-prepared-play")!.disabled, "EOF settled");

    status = stopped;
    await clickStart();
    await until(() => button("native-prepared-stop")?.textContent === "Stop", "playing before compatibility switch");
    const beforeSwitch = stops;
    window.dispatchEvent(new Event("prism:cancel-native-prepared"));
    await until(() => stops > beforeSwitch, "compatibility output cancels native");
    await until(() => !button("native-prepared-play")!.disabled, "compatibility cancellation settled");

    render = deferred();
    await clickStart();
    await until(() => renders === 5, "render before unmount");
    const beforeUnmountStarts = starts;
    root.unmount();
    render.resolve(wav);
    await wait(30);
    assert(starts === beforeUnmountStarts, "unmount must discard a pending rendered mix");
    assert(!busy, "unmount clears preparing state");
    return "exact existing-render PCM parity and cancelled real render; stale-render/start cancellation, native clock EOF drain, compatibility switch and unmount (fixture bridge)";
  } finally {
    // Calling unmount twice is safe but avoid retaining the test DOM either way.
    root.unmount();
    container.remove();
    window.prism = original;
  }
}
