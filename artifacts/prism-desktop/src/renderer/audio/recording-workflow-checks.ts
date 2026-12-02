import type { RecordedTake, SongSession } from "@shared/types";
import { AudioEngine } from "./AudioEngine";
import { isIntentionalDrag } from "../components/pointer-gesture";

const assert = (value: unknown, message: string) => { if (!value) throw new Error(message); };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Real capture worklet and engine, synthetic MediaStream, fixture disk bridge.
 * This proves take lifecycle ordering, not physical microphone/device acceptance.
 */
export async function runRecordingWorkflowChecks(source: SongSession): Promise<string> {
  assert(!isIntentionalDrag(100, 100, 102, 101), "Selection jitter must not edit music.");
  assert(isIntentionalDrag(100, 100, 105, 100), "Deliberate drags must remain available.");
  const originalBridge = window.prism;
  const originalGetUserMedia = navigator.mediaDevices.getUserMedia;
  const engine = new AudioEngine(() => { throw new Error("Unexpected asset"); });
  const context = new AudioContext({ sampleRate: 48000 });
  await (context as AudioContext & { setSinkId(id: { type: "none" }): Promise<void> }).setSinkId({ type: "none" });
  (engine as unknown as { context: AudioContext }).context = context;
  const oscillator = context.createOscillator();
  const destination = context.createMediaStreamDestination();
  oscillator.connect(destination); oscillator.start();
  let starts = 0, finishes = 0, completions = 0, samples = 0, pendingChunks = 0;
  let releaseStart!: () => void;
  const startGate = new Promise<void>(resolve => { releaseStart = resolve; });
  const audioTrack = { ...source.tracks[0], id: "record-workflow", type: "audio" as const,
    recordArmed: true, clips: [], notes: [], midiClips: [], effects: [], nativeEffects: [], nativeInstrument: null,
    outputBusId: null, sends: [] };
  const song = { ...source, tracks: [audioTrack], buses: [], nativeMasterEffects: [], masterEffects: [],
    metronomeEnabled: false, loopRange: null };
  const take: RecordedTake = { trackId: audioTrack.id, assetUrl: "fixture:synthetic", clip: { id: "single-take", name: "Test take", assetId: "synthetic",
    startSeconds: 0, durationSeconds: .2, sourceStartSeconds: 0, sourceDurationSeconds: .2,
    gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0, waveform: [] } };
  navigator.mediaDevices.getUserMedia = async () => { await startGate; return destination.stream; };
  window.prism = { ...originalBridge,
    startRecording: async () => { starts++; return "take-fixture"; },
    appendRecordingChunk: async (_id, chunk) => {
      pendingChunks++; await wait(15); samples += chunk.length; pendingChunks--;
    },
    finishRecording: async () => {
      assert(pendingChunks === 0, "Finish raced a pending disk append.");
      finishes++; await wait(30); return take;
    },
  };
  try {
    const starting = engine.startRecording(song, audioTrack.id, "", false, {
      onComplete: () => { completions++; }, onError: error => { throw error; },
    });
    let duplicateRejected = false;
    await engine.startRecording(song, audioTrack.id, "", false, { onComplete() {}, onError() {} })
      .catch(() => { duplicateRejected = true; });
    assert(duplicateRejected, "Repeated Record must not start two takes.");
    releaseStart(); await starting;
    await wait(450);
    const first = engine.stopRecording(), second = engine.stopRecording();
    assert(first === second, "Concurrent Stop must share one completion.");
    const results = await Promise.all([first, second]);
    assert(starts === 1 && finishes === 1 && completions === 1, "A take was started, finalized or appended twice.");
    assert(samples > 0 && results[0]?.clip.id === "single-take", "The real worklet did not flush captured samples.");
    assert(await engine.stopRecording() === null, "Completed take returned a second time.");
    const secondDestination = context.createMediaStreamDestination();
    oscillator.connect(secondDestination);
    navigator.mediaDevices.getUserMedia = async () => secondDestination.stream;
    let preserved = 0, errors = 0;
    window.prism = { ...window.prism,
      finishRecording: async () => { throw new Error("Fixture disk finalization failed"); },
      preserveRecording: async () => { preserved++; },
    };
    await engine.startRecording(song, audioTrack.id, "", false, {
      onComplete: () => { throw new Error("Failed take was reported as saved"); }, onError: () => { errors++; },
    });
    await wait(250);
    const failed = await Promise.allSettled([engine.stopRecording(), engine.stopRecording()]);
    assert(failed.every(result => result.status === "rejected"), "Disk failure must remain an explicit failure.");
    assert(preserved === 1 && errors === 1 && !engine.snapshot().recording,
      "Failed finalization must preserve the partial take exactly once and release capture.");
    return "real capture worklet, queued chunks, duplicate Record/Stop, exactly-once completion and partial-take preservation (synthetic stream)";
  } finally {
    releaseStart(); oscillator.stop(); destination.stream.getTracks().forEach(track => track.stop());
    navigator.mediaDevices.getUserMedia = originalGetUserMedia;
    await engine.dispose(); window.prism = originalBridge;
  }
}
