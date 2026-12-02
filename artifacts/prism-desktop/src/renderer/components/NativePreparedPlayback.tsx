import { useCallback, useEffect, useRef, useState } from "react";
import type { AudioEngine } from "../audio/AudioEngine";
import type { NativeAudioStatus } from "@shared/native-audio";
import type { SongSession } from "@shared/types";
import "./NativePreparedPlayback.css";

type Props = {
  engine: AudioEngine | null;
  session: SongSession;
  recording: boolean;
  busy: boolean;
  onPreparing: (preparing: boolean) => void;
  onBeforePrepare: () => void;
};

type Phase = "idle" | "checking" | "rendering" | "starting" | "playing" | "stopping";

function readWavDuration(bytes: Uint8Array): number | null {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sampleRate = 0;
  let dataBytes = 0;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt " && size >= 16 && offset + 24 <= bytes.length) sampleRate = view.getUint32(offset + 12, true);
    if (id === "data") {
      dataBytes = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  return sampleRate > 0 && dataBytes > 0 ? dataBytes / (sampleRate * 4) : null;
}

function formatTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

function hasPreparedConfiguration(status: NativeAudioStatus): boolean {
  const config = status.savedConfiguration;
  return Boolean(
    status.available &&
    config &&
    (config.mode === "wasapi-shared" || config.mode === "wasapi-exclusive") &&
    config.channels === 2 &&
    config.sampleRate === 48000 &&
    status.active === null,
  );
}

export function NativePreparedPlayback({
  engine,
  session,
  recording,
  busy,
  onPreparing,
  onBeforePrepare,
}: Props) {
  const [phase, setPhaseState] = useState<Phase>("idle");
  const [message, setMessage] = useState("Prepared playback is separate from the live song engine.");
  const [hasError, setHasError] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [total, setTotal] = useState<number | null>(null);
  const generation = useRef(0);
  const mounted = useRef(false);
  const phaseRef = useRef<Phase>("idle");
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollInFlight = useRef(false);
  const naturalEndAt = useRef<number | null>(null);
  const outputLatency = useRef(0);
  const renderPending = useRef(false);
  const nativeStartPending = useRef(false);
  const onPreparingRef = useRef(onPreparing);
  onPreparingRef.current = onPreparing;

  const setPhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    if (mounted.current) setPhaseState(next);
  }, []);
  const isStopping = useCallback(() => phaseRef.current === "stopping", []);

  const clearPoll = useCallback(() => {
    if (pollTimer.current) clearTimeout(pollTimer.current);
    pollTimer.current = null;
  }, []);

  const stopNative = useCallback(async () => {
    try {
      await window.prism.nativeAudioStopPrepared();
      return null;
    } catch (error) {
      return `Native stop failed: ${error instanceof Error ? error.message : "The device host did not confirm stop."}`;
    }
  }, []);

  const cancelCurrent = useCallback((reason: string, report = true) => {
    const currentPhase = phaseRef.current;
    const wasActive = currentPhase !== "idle";
    const cancellation = ++generation.current;
    clearPoll();
    naturalEndAt.current = null;
    pollInFlight.current = false;
    setPhase(wasActive ? "stopping" : "idle");
    onPreparingRef.current(false);
    if (report && mounted.current) setMessage(reason);
    if (wasActive) {
      void stopNative().then((stopError) => {
        if (stopError && mounted.current && generation.current === cancellation) {
          setMessage(`${reason} ${stopError}`);
          setHasError(true);
        }
        if (mounted.current && generation.current === cancellation && !renderPending.current && !nativeStartPending.current) {
          setPhase("idle");
        }
      });
    }
  }, [clearPoll, setPhase, stopNative]);

  const cancelRef = useRef(cancelCurrent);
  cancelRef.current = cancelCurrent;

  useEffect(() => {
    mounted.current = true;
    const handleCompatibilityOutput = () => {
      cancelRef.current("Prepared playback cancelled before compatibility audio output.");
    };
    window.addEventListener("prism:cancel-native-prepared", handleCompatibilityOutput);
    return () => {
      window.removeEventListener("prism:cancel-native-prepared", handleCompatibilityOutput);
      mounted.current = false;
      cancelRef.current("Prepared playback stopped.");
    };
  }, []);

  useEffect(() => {
    if (recording) cancelCurrent("Prepared playback cancelled because recording started.");
    return () => {
      cancelRef.current("Prepared playback cancelled because the song or audio engine changed.");
    };
  }, [session, engine, recording, cancelCurrent]);

  const prepareAndPlay = useCallback(async () => {
    if (recording || busy || !engine || phaseRef.current !== "idle") return;

    const request = ++generation.current;
    const isCurrent = () => mounted.current && generation.current === request;
    setElapsed(0);
    setTotal(null);
    setHasError(false);
    setMessage("Checking the saved native audio setup…");
    setPhase("checking");
    onPreparingRef.current(true);
    let startRequested = false;

    try {
      const status = await window.prism.nativeAudioStatus();
      if (!isCurrent()) return;
      if (!status.available) throw new Error(status.error || "The native audio host is unavailable.");
      if (!status.savedConfiguration ||
          (status.savedConfiguration.mode !== "wasapi-shared" && status.savedConfiguration.mode !== "wasapi-exclusive") ||
          status.savedConfiguration.channels !== 2 ||
          status.savedConfiguration.sampleRate !== 48000) {
        throw new Error("Save a WASAPI stereo, 48 kHz configuration in Settings > Audio Devices first. ASIO is not supported here.");
      }
      if (status.active !== null) {
        throw new Error("Close the active diagnostic stream in Settings > Audio Devices before preparing playback.");
      }
      if (!hasPreparedConfiguration(status)) {
        throw new Error(status.error || "The saved native audio configuration is not ready.");
      }
      if (recording || busy || !engine || !isCurrent()) return;

      onBeforePrepare();
      setPhase("rendering");
      setMessage("Rendering the current song to stereo 48 kHz audio…");
      renderPending.current = true;
      let wav: Uint8Array;
      try {
        wav = await engine.prepareNativeMix(session, () => !isCurrent());
      } finally {
        renderPending.current = false;
      }
      if (!isCurrent()) {
        if (mounted.current && isStopping() && !nativeStartPending.current) setPhase("idle");
        return;
      }
      const duration = readWavDuration(wav);
      setTotal(duration);
      setPhase("starting");
      setMessage("Starting prepared playback on the saved device…");

      nativeStartPending.current = true;
      startRequested = true;
      let started: NativeAudioStatus;
      try {
        started = await window.prism.nativeAudioPlayPrepared(wav);
      } finally {
        nativeStartPending.current = false;
      }
      if (!isCurrent()) {
        // The start request may resolve after Stop, a song switch, or unmount.
        const stopError = await stopNative();
        if (stopError && mounted.current) {
          setMessage(`Prepared start was cancelled. ${stopError}`);
          setHasError(true);
        }
        if (mounted.current && isStopping() && !renderPending.current) setPhase("idle");
        return;
      }
      if (started.error) throw new Error(started.error);
      if (!started.available || !started.active?.running) {
        throw new Error(started.error || "The native device did not start prepared playback.");
      }

      outputLatency.current = Math.max(0, started.active.outputLatencySeconds || 0);
      setPhase("playing");
      setMessage("Playing the prepared mix from the beginning.");
      onPreparingRef.current(false);

      const poll = async () => {
        if (!isCurrent() || phaseRef.current !== "playing" || pollInFlight.current) return;
        pollInFlight.current = true;
        try {
          const current = await window.prism.nativeAudioStatus();
          if (!isCurrent()) return;
          if (current.error) throw new Error(current.error);
          const active = current.active;
          if (!current.available || !active) {
            throw new Error("The native output stopped or the device was lost.");
          }
          if (active.outputLatencySeconds !== null) {
            outputLatency.current = Math.max(0, active.outputLatencySeconds);
          }
          if (active.preparedPlayback) {
            const playback = active.preparedPlayback;
            const rate = active.sampleRate || active.configuration.sampleRate || 48000;
            setElapsed(playback.positionFrames / rate);
            setTotal(playback.totalFrames / rate);
            if (playback.ended || playback.positionFrames >= playback.totalFrames) {
              if (naturalEndAt.current === null) naturalEndAt.current = Date.now();
            }
          }
          if (!active.running && !active.preparedPlayback?.ended) {
            throw new Error("The native output stopped or the device was lost.");
          }
          if (naturalEndAt.current !== null) {
            const safeDrainMs = outputLatency.current * 1000 + 100;
            if (Date.now() - naturalEndAt.current >= safeDrainMs) {
              clearPoll();
              setPhase("stopping");
              const stopError = await stopNative();
              if (isCurrent()) {
                setPhase("idle");
                setMessage(stopError || "Playback complete.");
                setHasError(Boolean(stopError));
                onPreparingRef.current(false);
              }
              return;
            }
          }
        } catch (error) {
          if (isCurrent()) {
            const detail = error instanceof Error ? error.message : "Native playback failed.";
            clearPoll();
            setPhase("stopping");
            const stopError = await stopNative();
            if (isCurrent()) {
              setPhase("idle");
              setMessage(stopError ? `${detail} ${stopError}` : detail);
              setHasError(true);
              onPreparingRef.current(false);
            }
            return;
          }
        } finally {
          pollInFlight.current = false;
        }
        if (isCurrent() && phaseRef.current === "playing") {
          pollTimer.current = setTimeout(() => void poll(), 250);
        }
      };

      // Use the first status clock immediately, then poll at no more than 4 Hz.
      if (started.active.preparedPlayback) {
        const playback = started.active.preparedPlayback;
        const rate = started.active.sampleRate || started.active.configuration.sampleRate || 48000;
        setElapsed(playback.positionFrames / rate);
        setTotal(playback.totalFrames / rate);
        if (playback.ended) naturalEndAt.current = Date.now();
      }
      pollTimer.current = setTimeout(() => void poll(), 250);
    } catch (error) {
      if (!isCurrent()) {
        if (startRequested) {
          const stopError = await stopNative();
          if (stopError && mounted.current) {
            setMessage(`Prepared playback was cancelled. ${stopError}`);
            setHasError(true);
          }
        }
        if (mounted.current && isStopping() && !renderPending.current && !nativeStartPending.current) {
          setPhase("idle");
        }
        return;
      }
      if (startRequested) {
        setPhase("stopping");
        const stopError = await stopNative();
        if (!isCurrent()) return;
        if (stopError) {
          error = new Error(`${error instanceof Error ? error.message : "Could not prepare native playback."} ${stopError}`);
        }
      }
      setPhase("idle");
      onPreparingRef.current(false);
      setMessage(error instanceof Error ? error.message : "Could not prepare native playback.");
      setHasError(true);
    }
  }, [busy, clearPoll, engine, isStopping, onBeforePrepare, recording, session, setPhase, stopNative]);

  const stopOrCancel = useCallback(() => {
    cancelCurrent(
      phaseRef.current === "playing" ? "Prepared playback stopped." : "Preparation cancelled.",
    );
  }, [cancelCurrent]);

  const active = phase !== "idle";
  useEffect(() => {
    if (hasError) setExpanded(true);
  }, [hasError]);
  const canStart = !recording && !busy && Boolean(engine) && !active;
  const actionLabel = phase === "playing" ? "Playing" : phase === "rendering" ? "Rendering…" :
    phase === "checking" ? "Checking…" : phase === "starting" ? "Starting…" : "Prepare & play";

  return (
    <details
      className="native-prepared"
      aria-label="Native prepared playback"
      open={active || expanded}
      onToggle={(event) => {
        if (active && !event.currentTarget.open) event.currentTarget.open = true;
        else if (!active) setExpanded(event.currentTarget.open);
      }}
    >
      <summary className="native-prepared-summary">
        <span className="native-prepared-mark" aria-hidden="true" />
        <span className="native-prepared-title">Native prepared playback</span>
        <span className="native-prepared-badge">BETA · BUFFERED</span>
        {hasError && <span className="native-prepared-attention" role="status">Needs setup</span>}
      </summary>
      <div className="native-prepared-content">
        <div className="native-prepared-copy">
          <p className="native-prepared-explainer">
            Renders the current song once, then plays the whole mix from the start through the native device.
            This is not the live song engine: edits, MIDI input, monitoring, and looping are not live during playback.
          </p>
          <p className="native-prepared-setup">
            First setup: Settings &gt; Audio Devices, then open and close the stereo 48 kHz diagnostic stream.
          </p>
        </div>
        <div className="native-prepared-controls">
          <button
            type="button"
            className="native-prepared-play"
            onClick={() => void prepareAndPlay()}
            disabled={!canStart}
            data-testid="native-prepared-play"
          >
            {actionLabel}
          </button>
          {active && (
            <button
              type="button"
              className="native-prepared-stop"
              onClick={stopOrCancel}
              data-testid="native-prepared-stop"
            >
              {phase === "playing" ? "Stop" : "Cancel"}
            </button>
          )}
        </div>
        <div
          className={`native-prepared-status${phase === "playing" ? " is-playing" : ""}${hasError ? " has-error" : ""}`}
          role={hasError ? "alert" : "status"}
          aria-live={hasError ? "assertive" : "polite"}
          data-testid="native-prepared-status"
        >
          <span className="native-prepared-status-dot" aria-hidden="true" />
          <span className="native-prepared-message">{message}</span>
          {phase === "playing" && (
            <span className="native-prepared-time" aria-label="Playback elapsed and total time">
              {formatTime(elapsed)} <span>/</span> {total === null ? "—:—" : formatTime(total)}
            </span>
          )}
        </div>
      </div>
    </details>
  );
}
