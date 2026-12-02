import type {
  AudioClip,
  EffectState,
  MidiNote,
  RecordedTake,
  SongSession,
  Track,
} from "@shared/types";
import { deriveRoutingAudibility, validateAudioRouting } from "@shared/audio-routing";
import {
  countUnassignedInstrumentNotes,
  getAssignedSampleIds,
  getSampleTrigger,
} from "@shared/instrument-tracks";
import captureProcessorUrl from "./capture-processor.js?url";
import { beatToSeconds, parseTimeSignature, secondsPerBeat } from "./time";
import { getClipWindow, getSessionDuration } from "./timeline";
import {
  AudioRoutingGraph,
  createBusGraph,
  createMasterGraph,
  createTrackGraph,
  readMeter,
  type BusGraph,
  type MasterGraph,
  type TrackGraph,
} from "./graph";
import { renderSessionWav } from "./render";
import { hasNativePlugins, nativeAudioKey, renderNativeSessionBuffer, type BufferedNativeAudio } from "./native-render";
import { createMidiEnvelopePlan, getMidiPlaybackWindow, midiPitchToFrequency } from "./midi";
import { instrumentIsAvailable, getInstrumentId } from "@shared/instrument-library";
import { instrumentReleaseTail, scheduleInstrumentVoice, type InstrumentVoice } from "./instrument-voice";

export type AudioDevice = {
  id: string;
  label: string;
  kind: "audioinput" | "audiooutput";
};

export type EngineStatus = "stopped" | "playing" | "recording";

export type AudioEngineSnapshot = {
  activeSources?: number;
  status: EngineStatus;
  error: string | null;
  recording: boolean;
  position: number;
  sampleRate: number | null;
  baseLatency: number | null;
  outputLatency: number | null;
  meters: Record<string, { peak: number; rms: number }>;
  sampleErrors: string[];
  inputMeter: { peak: number; rms: number };
  inputChannels: 1 | 2 | null;
};

type RecordingCallbacks = {
  onComplete(result: RecordedTake): void;
  onError(error: Error): void;
};

type ScheduledNode = AudioScheduledSourceNode & { __prismCleanup?: () => void };

const scheduleIntervalMs = 50;
const scheduleAheadSeconds = 2;
const startLeadSeconds = 0.12;

export class AudioEngine {
  private context: AudioContext | null = null;
  private captureReady: Promise<void> | null = null;
  private lastError: string | null = null;
  private disposed = false;
  private playbackGeneration = 0;
  private starting = false;
  private nativePrepared: BufferedNativeAudio | null = null;
  private nativePreparedKey = "";
  private session: SongSession | null = null;
  private assetUrl: (assetId: string) => string;
  private decodedAssets = new Map<string, AudioBuffer>();
  private sampleErrors = new Set<string>();
  private tracks = new Map<string, TrackGraph>();
  private buses = new Map<string, BusGraph>();
  private routingGraph = new AudioRoutingGraph();
  private master: MasterGraph | null = null;
  private sources = new Set<ScheduledNode>();
  private previewSources = new Set<ScheduledNode>();
  private previewGeneration = 0;
  private scheduler: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private playhead = 0;
  private anchorTimeline = 0;
  private anchorAudioTime = 0;
  private nextTimelinePosition = 0;
  private nextAudioTime = 0;
  private captureSource: MediaStreamAudioSourceNode | null = null;
  private captureNode: AudioWorkletNode | null = null;
  private monitorGain: GainNode | null = null;
  private inputStream: MediaStream | null = null;
  private recordingId: string | null = null;
  private recordingQueue: Promise<void> = Promise.resolve();
  private recordingPeaks: number[] = [];
  private recordingError: Error | null = null;
  private recordingErrorNotified = false;
  private inputMeter = { peak: 0, rms: 0 };
  private inputChannels: 1 | 2 | null = null;
  private recordingComplete: (() => void) | null = null;
  private recordingFailed: ((error: Error) => void) | null = null;
  private recordingCallbacks: RecordingCallbacks | null = null;
  private recordingStart: Promise<void> | null = null;
  private recordingStop: Promise<RecordedTake | null> | null = null;
  private nativeOutputHandoff: Promise<void> = Promise.resolve();

  constructor(
    assetUrl: (assetId: string) => string,
    private readonly beforeCompatibilityOutput: () => Promise<void> = async () => {},
  ) {
    this.assetUrl = assetUrl;
  }

  private async claimCompatibilityOutput(): Promise<void> {
    await this.beforeCompatibilityOutput();
    // If cancellation raced an in-flight suspend, resume only after that
    // suspend finishes. A stale render must never suspend newer live playback.
    await this.nativeOutputHandoff;
  }

  private async ensureContext(): Promise<AudioContext> {
    if (this.disposed) throw new Error("This song's audio engine has been closed.");
    if (!this.context) {
      this.context = new AudioContext({ latencyHint: "interactive" });
    }
    const context = this.context;
    if (context.state === "suspended") await context.resume();
    if (this.disposed || this.context !== context) {
      throw new Error("This song's audio engine has been closed.");
    }
    return context;
  }

  async listDevices(): Promise<{ inputs: AudioDevice[]; outputs: AudioDevice[] }> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const map = (device: MediaDeviceInfo): AudioDevice => ({
      id: device.deviceId,
      label: device.label || (device.kind === "audioinput" ? "Audio input" : "Audio output"),
      kind: device.kind as AudioDevice["kind"],
    });
    return {
      inputs: devices.filter((device) => device.kind === "audioinput").map(map),
      outputs: devices.filter((device) => device.kind === "audiooutput").map(map),
    };
  }

  async setOutputDevice(deviceId: string): Promise<void> {
    await this.claimCompatibilityOutput();
    const context = await this.ensureContext();
    const capable = context as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    if (typeof capable.setSinkId !== "function") {
      throw new Error("This version of Electron does not support selecting an audio output device.");
    }
    await capable.setSinkId(deviceId || "default");
  }

  snapshot(): AudioEngineSnapshot {
    const meters: AudioEngineSnapshot["meters"] = {};
    for (const [trackId, graph] of this.tracks) meters[trackId] = readMeter(graph.analyser);
    for (const [busId, graph] of this.buses) meters[`bus:${busId}`] = readMeter(graph.analyser);
    if (this.master) meters.master = readMeter(this.master.analyser);
    if (this.nativePrepared && this.session && hasNativePlugins(this.session)) {
      const frame = Math.floor(this.positionNow()*50);
      for (const [id, value] of this.nativePrepared.meters) meters[id] = this.running
        ? { peak: value.peak[frame] ?? 0, rms: value.rms[frame] ?? 0 } : { peak: 0, rms: 0 };
    }
    return {
      activeSources: this.sources.size,
      status: this.running ? "playing" : "stopped",
      error: this.lastError,
      recording: Boolean(this.recordingId),
      position: this.positionNow(),
      sampleRate: this.context?.sampleRate ?? null,
      baseLatency: this.context?.baseLatency ?? null,
      outputLatency: this.context?.outputLatency ?? null,
      meters,
      sampleErrors: [...this.sampleErrors],
      inputMeter: this.inputMeter,
      inputChannels: this.inputChannels,
    };
  }

  async start(
    session: SongSession,
    position = this.playhead,
    options: { allowEmpty?: boolean; startAt?: number } = {},
  ): Promise<void> {
    if (this.disposed) throw new Error("This song's audio engine has been closed.");
    const generation = ++this.playbackGeneration;
    this.starting = true;
    this.session = session;
    this.lastError = null;
    try {
      await this.claimCompatibilityOutput();
      const context = await this.ensureContext();
      if (this.disposed || generation !== this.playbackGeneration) return;
      await this.loadSessionAudio(session);
      if (this.disposed || generation !== this.playbackGeneration) return;
      session = this.session ?? session;
      session = withDecodedClipDurations(session, this.decodedAssets);
      this.session = session;
      if (hasNativePlugins(session)) {
        const key = nativeAudioKey(session);
        if (!this.nativePrepared || key !== this.nativePreparedKey) {
          this.stopScheduledSources(); this.clearScheduler(); this.running = false; this.playhead = position;
          this.lastError = "Preparing buffered native audio. Audio edits require re-preparation; live MIDI/recording is unavailable while VST3 is enabled.";
          const prepared = await renderNativeSessionBuffer(session, id => this.loadAudio(id),
            () => this.disposed || generation !== this.playbackGeneration);
          if (this.disposed || generation !== this.playbackGeneration) return;
          this.nativePrepared = prepared; this.nativePreparedKey = key; this.lastError = null;
        }
      } else { this.nativePrepared = null; this.nativePreparedKey = ""; }
      this.syncGraphs(session);
      const duration = getSessionDuration(session);
      if (!options.allowEmpty && duration <= 0) {
        throw new Error("Add an audio clip or instrument note before starting playback.");
      }
      this.stopScheduledSources();
      this.clearScheduler();
      const loop = session.loopRange?.enabled ? session.loopRange : null;
      let from = Math.max(0, position);
      if (loop && from >= loop.endSeconds) from = loop.startSeconds;
      this.playhead = from;
      this.anchorTimeline = from;
      this.anchorAudioTime = options.startAt ?? context.currentTime + startLeadSeconds;
      this.nextTimelinePosition = from;
      this.nextAudioTime = this.anchorAudioTime;
      this.running = true;
      this.fillSchedule(context.currentTime + scheduleAheadSeconds);
      this.scheduler = setInterval(() => {
        if (!this.context || !this.running) return;
        this.fillSchedule(this.context.currentTime + scheduleAheadSeconds);
        this.finishIfAtEnd();
      }, scheduleIntervalMs);
    } catch (cause) {
      if (!this.disposed && generation === this.playbackGeneration) {
        this.lastError = cause instanceof Error ? cause.message : "Playback could not start.";
        this.pause();
      }
      throw cause;
    } finally {
      if (generation === this.playbackGeneration) this.starting = false;
    }
  }

  pause(): number {
    if (this.starting && this.session && hasNativePlugins(this.session)) void window.prism.cancelNativeProcessing().catch(() => undefined);
    const position = this.positionNow();
    this.playbackGeneration += 1;
    this.starting = false;
    this.running = false;
    this.playhead = position;
    this.clearScheduler();
    this.stopScheduledSources();
    return position;
  }

  stop(resetPosition = false): number {
    this.pause();
    if (resetPosition) this.playhead = 0;
    return this.playhead;
  }

  seek(position: number): void {
    if (this.recordingId) return;
    this.stopPreviewSources();
    const target = Math.max(0, Math.min(this.totalDuration(), position));
    const wasRunning = this.running || this.starting;
    this.playhead = target;
    if (wasRunning && this.session) {
      void this.start(this.session, target).catch(() => undefined);
    }
  }

  updateSession(next: SongSession): void {
    const previous = this.session;
    const position = this.positionNow();
    const wasRunning = this.running || this.starting;
    if (previous && (hasNativePlugins(previous) || hasNativePlugins(next)) && nativeAudioKey(previous) !== nativeAudioKey(next)) {
      this.pause(); this.nativePrepared = null; this.nativePreparedKey = ""; this.session = next;
      this.syncGraphs(next);
      if (wasRunning) this.lastError = "Buffered VST3 audio changed. Playback paused; press Play to prepare the updated mix.";
      return;
    }
    this.session = next;
    const sampleIds = getAssignedSampleIds(next);
    for (const id of this.sampleErrors) {
      if (!sampleIds.has(id)) this.sampleErrors.delete(id);
    }
    this.refreshSampleIssues(next);
    this.syncGraphs(next);
    const reschedule = previous && needsReschedule(previous, next);
    if (reschedule) this.stopPreviewSources();
    if (wasRunning && reschedule) {
      void this.start(next, position).catch(() => undefined);
    }
  }

  startRecording(
    session: SongSession,
    trackId: string,
    deviceId: string,
    monitoring: boolean,
    callbacks: RecordingCallbacks,
  ): Promise<void> {
    if (this.recordingStart || this.recordingStop || this.recordingId) {
      return Promise.reject(new Error("A take is already starting, recording, or being saved."));
    }
    const start = this.beginRecording(session, trackId, deviceId, monitoring, callbacks);
    this.recordingStart = start;
    void start.finally(() => { if (this.recordingStart === start) this.recordingStart = null; }).catch(() => {});
    return start;
  }

  private async beginRecording(
    session: SongSession, trackId: string, deviceId: string, monitoring: boolean,
    callbacks: RecordingCallbacks,
  ): Promise<void> {
    if (this.recordingId) throw new Error("A recording is already in progress.");
    if (hasNativePlugins(session)) throw new Error("Live recording/monitoring is unavailable during buffered VST3 playback. Bypass native FX and bypass/remove the native instrument, or record in a builtin-only session.");
    const track = session.tracks.find((item) => item.id === trackId);
    if (!track || track.type !== "audio") {
      throw new Error("Choose an armed audio track before recording.");
    }
    if (!track.recordArmed) throw new Error("Arm an audio track before recording.");
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone recording is not available in this desktop environment.");
    }

    await this.claimCompatibilityOutput();
    const context = await this.ensureContext();
    // Capture code is only needed for recording; a worklet load failure must
    // not prevent ordinary audio or built-in instrument playback.
    this.captureReady ??= context.audioWorklet.addModule(captureProcessorUrl);
    await this.captureReady;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          channelCount: { ideal: 2 },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    } catch (cause) {
      throw new Error(
        cause instanceof Error
          ? `Microphone access failed: ${cause.message}`
          : "Microphone access was denied or the input device is unavailable.",
      );
    }

    if (this.disposed) {
      stream.getTracks().forEach(track => track.stop());
      throw new Error("The song was closed before recording could start.");
    }
    const settings = stream.getAudioTracks()[0]?.getSettings();
    const channels: 1 | 2 = settings?.channelCount && settings.channelCount > 1 ? 2 : 1;
    const startAt = context.currentTime + startLeadSeconds;
    const startPosition = this.running ? this.positionAt(startAt) : this.playhead;
    this.inputStream = stream;
    let recordingId: string | null = null;
    try {
      recordingId = await window.prism.startRecording({
        sessionId: session.id,
        trackId,
        sampleRate: context.sampleRate,
        channels,
        startSeconds: startPosition,
      });
      if (this.disposed) throw new Error("The song was closed before recording could start.");
      this.recordingId = recordingId;
      this.inputChannels = channels;
      this.recordingPeaks = [];
      this.recordingError = null;
      this.recordingErrorNotified = false;
      this.recordingCallbacks = callbacks;
      this.recordingQueue = Promise.resolve();
      this.captureSource = context.createMediaStreamSource(stream);
      this.captureNode = new AudioWorkletNode(context, "prism-capture", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: channels,
        channelCountMode: "explicit",
        outputChannelCount: [channels],
      });
      this.monitorGain = context.createGain();
      this.monitorGain.gain.value = monitoring ? 0.8 : 0;
      this.captureSource.connect(this.captureNode);
      this.captureNode.connect(this.monitorGain);
      this.monitorGain.connect(context.destination);
      this.captureNode.port.onmessage = (event: MessageEvent) => {
        const message = event.data as { type: string; samples?: ArrayBuffer };
        if (message.type === "meter") {
          const meter = event.data as { peak: number; rms: number };
          this.inputMeter = {
            peak: Math.max(0, Math.min(1, meter.peak)),
            rms: Math.max(0, Math.min(1, meter.rms)),
          };
        } else if (message.type === "chunk" && message.samples) {
          const samples = new Float32Array(message.samples);
          this.recordingPeaks.push(chunkPeak(samples));
          this.recordingQueue = this.recordingQueue.then(() =>
            window.prism.appendRecordingChunk(recordingId!, samples),
          ).catch((cause: unknown) => {
            const error = cause instanceof Error ? cause : new Error("Audio data could not be saved.");
            if (!this.recordingError) {
              this.recordingError = error;
              this.recordingCallbacks?.onError(error);
              this.recordingErrorNotified = true;
              this.recordingFailed?.(error);
              this.captureNode?.port.postMessage({
                type: "stop",
                stopFrame: Math.round(context.currentTime * context.sampleRate),
              });
            }
          });
        } else if (message.type === "complete") {
          this.recordingComplete?.();
        }
      };
      this.captureNode.onprocessorerror = () => {
        const error = new Error("The audio capture processor stopped unexpectedly.");
        this.recordingError = error;
        if (!this.recordingErrorNotified) {
          this.recordingCallbacks?.onError(error);
          this.recordingErrorNotified = true;
        }
        this.recordingFailed?.(error);
      };
      if (!this.running) {
        await this.start(session, startPosition, { allowEmpty: true, startAt });
      }
      this.captureNode.port.postMessage({
        type: "start",
        channels,
        startFrame: Math.round(startAt * context.sampleRate),
        monitoring,
      });
    } catch (cause) {
      if (recordingId) await window.prism.cancelRecording(recordingId).catch(() => undefined);
      this.cleanupCapture();
      this.recordingId = null;
      this.recordingCallbacks = null;
      throw cause;
    }
  }

  setMonitoring(enabled: boolean): void {
    if (this.monitorGain && this.context) {
      this.monitorGain.gain.setTargetAtTime(enabled ? 0.8 : 0, this.context.currentTime, 0.01);
    }
  }

  stopRecording(): Promise<RecordedTake | null> {
    if (this.recordingStop) return this.recordingStop;
    const stop = (async () => {
      await this.recordingStart;
      return this.finishRecordingTake();
    })();
    this.recordingStop = stop;
    void stop.finally(() => { if (this.recordingStop === stop) this.recordingStop = null; }).catch(() => {});
    return stop;
  }

  private async finishRecordingTake(): Promise<RecordedTake | null> {
    if (!this.recordingId || !this.context || !this.captureNode) return null;
    const recordingId = this.recordingId;
    let completionTimeout: ReturnType<typeof setTimeout> | undefined;
    const completion = new Promise<void>((resolve, reject) => {
      completionTimeout = setTimeout(() => reject(new Error("Audio capture did not finish in time. The partial take was preserved for recovery.")), 8000);
      this.recordingComplete = resolve;
      this.recordingFailed = reject;
      if (this.recordingError) reject(this.recordingError);
    });
    this.captureNode.port.postMessage({
      type: "stop",
      stopFrame: Math.round(this.context.currentTime * this.context.sampleRate),
    });
    try {
      await completion;
      await this.recordingQueue;
      if (this.recordingError) throw this.recordingError;
      const waveform = waveformFromPeaks(this.recordingPeaks);
      const result = await window.prism.finishRecording({ recordingId, waveform });
      this.recordingCallbacks?.onComplete(result);
      return result;
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error("The recording could not be saved.");
      await window.prism.preserveRecording(recordingId).catch(() => undefined);
      if (!this.recordingErrorNotified) this.recordingCallbacks?.onError(error);
      throw error;
    } finally {
      clearTimeout(completionTimeout);
      this.cleanupCapture();
      this.recordingId = null;
      this.recordingCallbacks = null;
      this.recordingComplete = null;
      this.recordingFailed = null;
      this.recordingError = null;
      this.recordingErrorNotified = false;
    }
  }

  async cancelRecording(): Promise<void> {
    if (this.recordingStop) { await this.recordingStop; return; }
    await this.recordingStart;
    const recordingId = this.recordingId;
    this.captureNode?.port.postMessage({ type: "cancel" });
    await this.recordingQueue.catch(() => undefined);
    this.cleanupCapture();
    this.recordingId = null;
    this.recordingCallbacks = null;
    if (recordingId) await window.prism.cancelRecording(recordingId);
  }

  async exportWav(session: SongSession): Promise<boolean> {
    const data = await renderSessionWav(session, (assetId) => this.loadAudio(assetId));
    return window.prism.exportWav({ fileName: session.title, audioData: data });
  }
  async prepareNativeMix(session: SongSession, isCancelled: () => boolean = () => false): Promise<Uint8Array> {
    if (this.recordingId) throw new Error("Stop recording before preparing native playback.");
    this.pause();
    this.setMonitoring(false);
    this.stopPreviewSources();
    const data = await renderSessionWav(session, assetId => this.loadAudio(assetId));
    if (this.disposed || isCancelled()) throw new Error("Native playback preparation was cancelled.");
    // Do not keep a compatibility stream playing alongside native output.
    // Exclusive access may still be rejected by a particular Windows driver;
    // such failures are surfaced rather than falling back to shared mode.
    const handoff = this.context?.state === "running" ? this.context.suspend() : Promise.resolve();
    this.nativeOutputHandoff = handoff.catch(() => undefined);
    await handoff;
    if (this.disposed || isCancelled()) throw new Error("Native playback preparation was cancelled.");
    return data;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.playbackGeneration += 1;
    this.starting = false;
    this.running = false;
    if (this.recordingId) await this.stopRecording().catch(() => undefined);
    this.clearScheduler();
    this.stopScheduledSources();
    this.routingGraph.dispose();
    this.tracks.forEach((graph) => graph.dispose());
    this.tracks.clear();
    this.buses.forEach((graph) => graph.dispose());
    this.buses.clear();
    this.master?.dispose();
    this.master = null;
    await this.context?.close();
    this.context = null;
    this.captureReady = null;
    this.decodedAssets.clear();
    this.sampleErrors.clear();
  }

  private cleanupCapture(): void {
    this.captureNode?.port.close();
    this.captureSource?.disconnect();
    this.captureNode?.disconnect();
    this.monitorGain?.disconnect();
    this.inputStream?.getTracks().forEach((track) => track.stop());
    this.captureNode = null;
    this.captureSource = null;
    this.monitorGain = null;
    this.inputStream = null;
    this.inputChannels = null;
    this.inputMeter = { peak: 0, rms: 0 };
  }

  private async loadSessionAudio(session: SongSession): Promise<void> {
    const ids = new Set(session.tracks.flatMap((track) => track.clips.map((clip) => clip.assetId)));
    await Promise.all([...ids].map((id) => this.loadAudio(id)));
    this.sampleErrors.clear();
    await Promise.all([...getAssignedSampleIds(session)].map(async (id) => {
      try {
        await this.loadAudio(id);
      } catch {
        this.sampleErrors.add(id);
      }
    }));
    this.refreshSampleIssues(session);
  }

  private refreshSampleIssues(session: SongSession): void {
    const messages: string[] = [];
    for (const track of session.tracks) {
      if (track.type === "instrument" && !track.nativeInstrument && !instrumentIsAvailable(track.instrument)) {
        messages.push(`Instrument "${getInstrumentId(track.instrument)}" is unavailable on "${track.name}". Raw settings and MIDI were kept; choose a replacement.`);
      }
    }
    if (this.sampleErrors.size > 0) {
      messages.push("Some assigned samples are missing or unsupported. Replace them; MIDI patterns and assignments were kept.");
    }
    if (countUnassignedInstrumentNotes(session.tracks) > 0) {
      messages.push("Some sampler or drum MIDI notes have no assigned sample. Assign samples; the pattern data was kept.");
    }
    if (session.tracks.some((track) => track.type === "unsupported" && track.notes.length > 0)) {
      messages.push("A MIDI track uses an unsupported instrument type. Its notes and source data were kept; use the piano panel to recover it.");
    }
    this.lastError = messages.length > 0 ? messages.join(" ") : null;
  }

  async loadAudio(assetId: string): Promise<AudioBuffer> {
    const cached = this.decodedAssets.get(assetId);
    if (cached) return cached;
    const context = await this.ensureContext();
    const response = await fetch(this.assetUrl(assetId));
    if (!response.ok) throw new Error("An audio file could not be read from this project.");
    const decoded = await context.decodeAudioData(await response.arrayBuffer());
    this.decodedAssets.set(assetId, decoded);
    return decoded;
  }

  async previewInstrumentNote(
    session: SongSession,
    trackId: string,
    pitch: number,
    velocity = 96,
  ): Promise<void> {
    this.stopPreviewSources();
    const generation = this.previewGeneration;
    await this.claimCompatibilityOutput();
    const context = await this.ensureContext();
    if (generation !== this.previewGeneration) return;
    const track = session.tracks.find((item) => item.id === trackId);
    if (!track) throw new Error("Choose an instrument, sampler or drum track to preview.");
    if (track.nativeInstrument) {
      if (!track.nativeInstrument.enabled) throw new Error("This native instrument is bypassed. Enable it or remove the assignment to restore the builtin instrument.");
      const previewSession = { ...session, loopRange: null, metronomeEnabled: false, tracks: [{ ...track, clips: [], midiClips: [],
        notes: [{ id: "native-preview", pitch, velocity, startBeat: 0, durationBeats: 1 }] }] };
      const preview = await renderNativeSessionBuffer(previewSession, id => this.loadAudio(id), () => generation !== this.previewGeneration);
      if (generation !== this.previewGeneration) return;
      const source = context.createBufferSource() as AudioBufferSourceNode & ScheduledNode;
      source.buffer = preview.audio; source.connect(context.destination); this.previewSources.add(source);
      source.__prismCleanup = () => source.disconnect();
      source.onended = () => { source.__prismCleanup?.(); this.previewSources.delete(source); };
      source.start(); return;
    }
    if (track.type === "instrument" && track.instrument) {
      this.session = session; this.syncGraphs(session);
      const graph = this.tracks.get(track.id);
      if (!graph) throw new Error("The instrument track's audio path could not be created.");
      this.keepInstrumentVoice(scheduleInstrumentVoice(context, graph.input, track.instrument, { pitch, velocity },
        { when: context.currentTime + .01, duration: .7 }), true);
      return;
    }
    const trigger = getSampleTrigger(track, pitch, velocity);
    if (!trigger) throw new Error("Assign a supported sample to this MIDI note before previewing it.");

    this.session = session;
    this.syncGraphs(session);
    let audio: AudioBuffer;
    try {
      audio = await this.loadAudio(trigger.assetId);
      this.sampleErrors.delete(trigger.assetId);
    } catch {
      this.sampleErrors.add(trigger.assetId);
      this.refreshSampleIssues(session);
      throw new Error("The assigned sample is missing or unsupported. Replace it; MIDI and pad assignments were kept.");
    }
    if (generation !== this.previewGeneration) return;
    const graph = this.tracks.get(track.id);
    if (!graph) throw new Error("The track's audio path could not be created.");
    this.refreshSampleIssues(session);

    const source = context.createBufferSource() as AudioBufferSourceNode & ScheduledNode;
    source.buffer = audio;
    source.playbackRate.value = trigger.playbackRate;
    const gain = context.createGain();
    gain.gain.setValueAtTime(trigger.gain, context.currentTime);
    source.connect(gain);
    gain.connect(graph.input);
    source.__prismCleanup = () => {
      source.disconnect();
      gain.disconnect();
    };
    source.onended = () => {
      source.__prismCleanup?.();
      this.sources.delete(source);
      this.previewSources.delete(source);
    };
    this.sources.add(source);
    this.previewSources.add(source);
    source.start(context.currentTime + 0.01);
  }

  private syncGraphs(session: SongSession): void {
    if (!this.context) return;
    const buses = session.buses ?? [];
    validateAudioRouting(session.tracks, buses);
    if (!this.master) {
      this.master = createMasterGraph(
        this.context,
        session.masterVolume,
        session.masterEffects,
        this.context.destination,
      );
    } else {
      this.master.update(session.masterVolume, session.masterEffects);
    }
    const audibility = deriveRoutingAudibility(session.tracks, buses);
    const busIds = new Set(buses.map((bus) => bus.id));
    for (const [id, graph] of this.buses) {
      if (!busIds.has(id)) {
        graph.dispose();
        this.buses.delete(id);
      }
    }
    for (const bus of buses) {
      let graph = this.buses.get(bus.id);
      if (!graph) {
        graph = createBusGraph(this.context, bus);
        this.buses.set(bus.id, graph);
      }
      graph.update(bus, audibility.buses.get(bus.id) ?? false);
    }
    const ids = new Set(session.tracks.map((track) => track.id));
    for (const [id, graph] of this.tracks) {
      if (!ids.has(id)) {
        graph.dispose();
        this.tracks.delete(id);
      }
    }
    for (const track of session.tracks) {
      let graph = this.tracks.get(track.id);
      if (!graph) {
        graph = createTrackGraph(this.context, track);
        this.tracks.set(track.id, graph);
      }
      graph.update(track, audibility.tracks.get(track.id) ?? false);
    }
    this.routingGraph.update(session.tracks, buses, this.tracks, this.buses, this.master.input);
  }

  private totalDuration(): number {
    if (!this.session) return 0;
    if (hasNativePlugins(this.session) && this.nativePrepared) return this.nativePrepared.audio.duration;
    let duration = getSessionDuration(this.session);
    for (const track of this.session.tracks) {
      if (track.type === "instrument") {
        for (const note of track.notes) duration = Math.max(duration,
          beatToSeconds(note.startBeat + note.durationBeats, this.session.tempo, this.session.timeSignature) + instrumentReleaseTail(track.instrument));
      }
      if (track.type !== "sampler" && track.type !== "drum") continue;
      for (const note of track.notes) {
        const trigger = getSampleTrigger(track, note.pitch, note.velocity);
        const buffer = trigger && this.decodedAssets.get(trigger.assetId);
        if (!trigger || !buffer) continue;
        const start = beatToSeconds(note.startBeat, this.session.tempo, this.session.timeSignature);
        duration = Math.max(duration, start + buffer.duration / trigger.playbackRate + 0.1);
      }
    }
    return duration;
  }

  private positionAt(audioTime: number): number {
    if (!this.running || !this.session || !this.context) return this.playhead;
    let position = this.anchorTimeline + Math.max(0, audioTime - this.anchorAudioTime);
    const loop = this.session.loopRange;
    if (loop?.enabled && position >= loop.endSeconds) {
      const length = loop.endSeconds - loop.startSeconds;
      if (length > 0) position = loop.startSeconds + ((position - loop.startSeconds) % length);
    }
    return Math.min(position, this.totalDuration() || position);
  }

  private positionNow(): number {
    return this.context ? this.positionAt(this.context.currentTime) : this.playhead;
  }

  private fillSchedule(targetAudioTime: number): void {
    if (!this.context || !this.session || !this.running) return;
    const duration = this.totalDuration();
    const loop = this.session.loopRange?.enabled ? this.session.loopRange : null;
    let safety = 0;
    while (this.nextAudioTime < targetAudioTime && safety < 200) {
      safety += 1;
      if (!loop && this.nextTimelinePosition >= duration) break;
      if (loop && this.nextTimelinePosition >= loop.endSeconds) {
        this.nextTimelinePosition = loop.startSeconds;
      }
      const timelineLimit = loop?.endSeconds ?? duration;
      const segmentDuration = Math.min(
        targetAudioTime - this.nextAudioTime,
        timelineLimit - this.nextTimelinePosition,
      );
      if (segmentDuration <= 0.0001) {
        if (loop) this.nextTimelinePosition = loop.startSeconds;
        else break;
      } else {
        this.scheduleSegment(
          this.session,
          this.nextTimelinePosition,
          this.nextTimelinePosition + segmentDuration,
          this.nextAudioTime,
        );
        this.nextTimelinePosition += segmentDuration;
        this.nextAudioTime += segmentDuration;
      }
    }
  }

  private scheduleSegment(
    session: SongSession,
    timelineFrom: number,
    timelineTo: number,
    contextFrom: number,
  ): void {
    if (!this.context || timelineTo <= timelineFrom) return;
    if (hasNativePlugins(session)) {
      if (!this.nativePrepared || !this.nativePreparedKey) throw new Error("Native playback requires preparation.");
      const source = this.context.createBufferSource() as AudioBufferSourceNode & ScheduledNode;
      source.buffer = this.nativePrepared.audio;
      const duration = Math.min(timelineTo-timelineFrom, source.buffer.duration-timelineFrom);
      if (duration <= 0) return;
      source.connect(this.context.destination);
      source.__prismCleanup = () => source.disconnect();
      source.onended = () => { source.__prismCleanup?.(); this.sources.delete(source); };
      this.sources.add(source); source.start(contextFrom, timelineFrom, duration); return;
    }
    for (const track of session.tracks) {
      // Keep voices scheduled behind the fader so unmute/unsolo can restore
      // an already-held note immediately, not only future note-on events.
      const graph = this.tracks.get(track.id);
      if (!graph) continue;
      for (const clip of track.clips) {
        const window = getClipWindow(clip, timelineFrom, timelineTo);
        if (!window) continue;
        const audio = this.decodedAssets.get(clip.assetId);
        if (audio) this.scheduleClip(
          audio,
          clip,
          graph,
          window.timelineStart,
          window.timelineEnd,
          window.sourceStart,
          timelineFrom,
          contextFrom,
        );
      }
      if (track.type === "instrument" && track.instrument && !track.nativeInstrument) {
        track.notes.forEach((note) =>
          this.scheduleNote(session, track, graph, note, timelineFrom, timelineTo, contextFrom),
        );
      } else if (track.type === "sampler" || track.type === "drum") {
        track.notes.forEach((note) =>
          this.scheduleSampleNote(session, track, graph, note, timelineFrom, timelineTo, contextFrom),
        );
      }
    }
    if (session.metronomeEnabled) {
      this.scheduleMetronome(session, timelineFrom, timelineTo, contextFrom);
    }
  }

  private scheduleClip(
    audio: AudioBuffer,
    clip: AudioClip,
    graph: TrackGraph,
    clipFrom: number,
    clipTo: number,
    startOffset: number,
    timelineFrom: number,
    contextFrom: number,
  ): void {
    if (!this.context) return;
    const duration = Math.min(clipTo - clipFrom, clip.sourceDurationSeconds - startOffset);
    if (duration <= 0 || startOffset >= audio.duration) return;
    const source = this.context.createBufferSource() as AudioBufferSourceNode & ScheduledNode;
    const bufferSource = source as AudioBufferSourceNode;
    bufferSource.buffer = audio;
    const clipGain = this.context.createGain();
    const clipGainValue = Math.max(0, Math.min(2, clip.gain));
    const elapsedAtStart = clipFrom - clip.startSeconds;
    const elapsedAtEnd = clipTo - clip.startSeconds;
    const fadeIn = Math.min(clip.fadeInSeconds, clip.durationSeconds);
    const fadeOut = Math.min(clip.fadeOutSeconds, clip.durationSeconds);
    const fadeInLevel = fadeIn > 0 ? Math.min(1, elapsedAtStart / fadeIn) : 1;
    const fadeOutStart = clip.durationSeconds - fadeOut;
    const fadeOutLevel = fadeOut > 0 && elapsedAtStart > fadeOutStart
      ? Math.max(0, Math.min(1, (clip.durationSeconds - elapsedAtStart) / fadeOut))
      : 1;
    const when = contextFrom + clipFrom - timelineFrom;
    clipGain.gain.setValueAtTime(clipGainValue * Math.min(fadeInLevel, fadeOutLevel), when);
    if (fadeIn > elapsedAtStart && fadeIn > 0) {
      clipGain.gain.linearRampToValueAtTime(
        clipGainValue,
        contextFrom + clip.startSeconds + fadeIn - timelineFrom,
      );
    }
    if (fadeOut > 0 && elapsedAtEnd > fadeOutStart) {
      const fadeStart = Math.max(clipFrom, clip.startSeconds + fadeOutStart);
      if (fadeStart > clipFrom) {
        clipGain.gain.setValueAtTime(clipGainValue, contextFrom + fadeStart - timelineFrom);
      }
      clipGain.gain.linearRampToValueAtTime(
        0,
        contextFrom + clip.startSeconds + clip.durationSeconds - timelineFrom,
      );
    }
    source.connect(clipGain);
    clipGain.connect(graph.input);
    source.__prismCleanup = () => {
      source.disconnect();
      clipGain.disconnect();
    };
    source.onended = () => {
      source.__prismCleanup?.();
      this.sources.delete(source);
    };
    this.sources.add(source);
    const playableDuration = Math.min(duration, audio.duration - startOffset);
    bufferSource.start(when, Math.max(0, startOffset), playableDuration);
  }

  private scheduleNote(
    session: SongSession,
    track: Track,
    graph: TrackGraph,
    note: MidiNote,
    timelineFrom: number,
    timelineTo: number,
    contextFrom: number,
  ): void {
    if (!this.context || !track.instrument || !instrumentIsAvailable(track.instrument)) return;
    const tail = instrumentReleaseTail(track.instrument);
    const extendedNote = tail ? { ...note, durationBeats: note.durationBeats + tail / secondsPerBeat(session.tempo, session.timeSignature) } : note;
    const playback = getMidiPlaybackWindow(
      extendedNote,
      session.tempo,
      session.timeSignature,
      timelineFrom,
      timelineTo,
      this.anchorTimeline,
      session.loopRange,
    );
    if (!playback) return;
    const when = contextFrom + playback.startSeconds - timelineFrom;
    const noteDuration = tail ? beatToSeconds(note.durationBeats, session.tempo, session.timeSignature)
      : playback.endSeconds - playback.startSeconds + playback.offsetSeconds;
    this.keepInstrumentVoice(scheduleInstrumentVoice(this.context, graph.input, track.instrument, note,
      { when, duration: noteDuration, offset: playback.offsetSeconds, maximumDuration: playback.endSeconds - playback.startSeconds }));
  }

  private keepInstrumentVoice(voice: InstrumentVoice, preview = false): void {
    for (const node of voice.sources) {
      const source = node as ScheduledNode;
      source.__prismCleanup = voice.cleanup;
      source.onended = () => { voice.cleanup(); this.sources.delete(source); this.previewSources.delete(source); };
      this.sources.add(source);
      if (preview) this.previewSources.add(source);
    }
  }

  private scheduleSampleNote(
    session: SongSession,
    track: Track,
    graph: TrackGraph,
    note: MidiNote,
    timelineFrom: number,
    timelineTo: number,
    contextFrom: number,
  ): void {
    if (!this.context) return;
    const trigger = getSampleTrigger(track, note.pitch, note.velocity);
    const audio = trigger && this.decodedAssets.get(trigger.assetId);
    if (!trigger || !audio) return;
    const playback = getMidiPlaybackWindow(
      note,
      session.tempo,
      session.timeSignature,
      timelineFrom,
      timelineTo,
      this.anchorTimeline,
      session.loopRange,
    );
    if (!playback) return;
    const offset = playback.offsetSeconds * trigger.playbackRate;
    if (offset >= audio.duration) return;
    const source = this.context.createBufferSource() as AudioBufferSourceNode & ScheduledNode;
    source.buffer = audio;
    source.playbackRate.value = trigger.playbackRate;
    const gain = this.context.createGain();
    const when = contextFrom + playback.startSeconds - timelineFrom;
    gain.gain.setValueAtTime(trigger.gain, when);
    source.connect(gain);
    gain.connect(graph.input);
    source.__prismCleanup = () => {
      source.disconnect();
      gain.disconnect();
    };
    source.onended = () => {
      source.__prismCleanup?.();
      this.sources.delete(source);
    };
    this.sources.add(source);
    source.start(when, offset);
  }

  private scheduleMetronome(
    session: SongSession,
    timelineFrom: number,
    timelineTo: number,
    contextFrom: number,
  ): void {
    if (!this.context) return;
    const beatLength = secondsPerBeat(session.tempo, session.timeSignature);
    const { numerator } = parseTimeSignature(session.timeSignature);
    let beatNumber = Math.ceil((timelineFrom - 1e-6) / beatLength);
    let at = beatNumber * beatLength;
    while (at < timelineTo) {
      const contextAt = contextFrom + at - timelineFrom;
      const accent = beatNumber % numerator === 0;
      const oscillator = this.context.createOscillator() as ScheduledNode;
      const oscillatorNode = oscillator as OscillatorNode;
      const gain = this.context.createGain();
      oscillatorNode.type = "sine";
      oscillatorNode.frequency.value = accent ? 1250 : 850;
      gain.gain.setValueAtTime(0.0001, contextAt);
      gain.gain.exponentialRampToValueAtTime(accent ? 0.22 : 0.12, contextAt + 0.003);
      gain.gain.exponentialRampToValueAtTime(0.0001, contextAt + 0.035);
      oscillator.connect(gain);
      gain.connect(this.master?.input ?? this.context.destination);
      oscillator.__prismCleanup = () => {
        oscillator.disconnect();
        gain.disconnect();
      };
      oscillator.onended = () => {
        oscillator.__prismCleanup?.();
        this.sources.delete(oscillator);
      };
      this.sources.add(oscillator);
      oscillator.start(contextAt);
      oscillator.stop(contextAt + 0.04);
      beatNumber += 1;
      at = beatNumber * beatLength;
    }
  }

  private finishIfAtEnd(): void {
    if (!this.context || !this.running || this.recordingId || this.session?.loopRange?.enabled) return;
    const duration = this.totalDuration();
    if (this.nextTimelinePosition >= duration && this.context.currentTime >= this.nextAudioTime) {
      this.playhead = duration;
      this.running = false;
      this.clearScheduler();
      this.stopScheduledSources();
    }
  }

  private stopScheduledSources(): void {
    this.previewGeneration++;
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        // A source can already have ended between scheduler ticks.
      }
      source.__prismCleanup?.();
    }
    this.sources.clear();
    this.previewSources.clear();
  }

  private stopPreviewSources(): void {
    this.previewGeneration++;
    for (const source of this.previewSources) {
      try { source.stop(); } catch { /* It may already have ended. */ }
      source.__prismCleanup?.();
      this.sources.delete(source);
    }
    this.previewSources.clear();
  }

  private clearScheduler(): void {
    if (this.scheduler) clearInterval(this.scheduler);
    this.scheduler = null;
  }
}

function needsReschedule(previous: SongSession, next: SongSession): boolean {
  if (
    previous.id !== next.id ||
    previous.tempo !== next.tempo ||
    previous.timeSignature !== next.timeSignature ||
    previous.metronomeEnabled !== next.metronomeEnabled ||
    JSON.stringify(previous.loopRange) !== JSON.stringify(next.loopRange) ||
    previous.tracks.length !== next.tracks.length
  ) return true;
  return previous.tracks.some((track, index) => {
    const updated = next.tracks[index];
    return (
      !updated ||
      track.id !== updated.id ||
      track.type !== updated.type ||
      track.clips !== updated.clips ||
      track.notes !== updated.notes ||
      JSON.stringify(track.instrument) !== JSON.stringify(updated.instrument) ||
      JSON.stringify(track.sampler) !== JSON.stringify(updated.sampler) ||
      JSON.stringify(track.drumKit) !== JSON.stringify(updated.drumKit) ||
      JSON.stringify(track.instrumentRecovery) !== JSON.stringify(updated.instrumentRecovery)
    );
  });
}

function chunkPeak(samples: Float32Array): number {
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  return Math.min(1, peak);
}

function withDecodedClipDurations(
  session: SongSession,
  assets: Map<string, AudioBuffer>,
): SongSession {
  let changed = false;
  const tracks = session.tracks.map((track) => ({
    ...track,
    clips: track.clips.map((clip) => {
      const buffer = assets.get(clip.assetId);
      if (!buffer) return clip;
      const sourceDuration = Math.min(clip.sourceDurationSeconds || buffer.duration, buffer.duration);
      const available = Math.max(0, Math.min(sourceDuration, buffer.duration) - clip.sourceStartSeconds);
      const duration = clip.durationSeconds > 0
        ? Math.min(clip.durationSeconds, available)
        : available;
      if (
        sourceDuration === clip.sourceDurationSeconds &&
        duration === clip.durationSeconds
      ) return clip;
      changed = true;
      return { ...clip, sourceDurationSeconds: sourceDuration, durationSeconds: duration };
    }),
  }));
  return changed ? { ...session, tracks } : session;
}

function waveformFromPeaks(peaks: number[]): number[] {
  if (peaks.length === 0) return Array.from({ length: 112 }, () => 0);
  const bins = 112;
  return Array.from({ length: bins }, (_, index) => {
    const from = Math.floor(index * peaks.length / bins);
    const to = Math.max(from + 1, Math.floor((index + 1) * peaks.length / bins));
    return Math.max(0, ...peaks.slice(from, to));
  });
}
