# Native audio — staged parallel engine

## Current stage: device host plus buffered prepared-song playback

Preferences > Audio Devices communicates with the packaged `prism-audio-host.exe`
through a context-isolated, sender-validated main-process bridge. The host uses a
pinned PortAudio Windows backend to query real devices and output format tuples.
WASAPI endpoints use their Windows endpoint identity, not a remembered list
index. No native stream opens automatically on launch or when preferences open.

Explicit diagnostic operations can open a WASAPI shared/exclusive stream, report
the negotiated sample rate and reported output latency, measure actual callback
block sizes and underflow counts, and schedule a short quiet sine test. The test
uses a bounded native sample clock/event queue and preallocated voices, not Web
Audio. Requested buffer length is distinct from observed host buffering. A
supported rate probe is not a guarantee that a requested buffer will open.

The diagnostic stream closes when its owning settings panel closes, including
when an asynchronous open finishes after that panel unmounts. Opening/testing
pauses compatibility playback and disables input monitoring; device changes are
rejected while a take is active. Missing devices fail rather than silently
opening another endpoint. Child exit/protocol errors/timeouts stop native audio;
reconnection requires an explicit refresh. Only a successful configuration is
atomically saved, and a save failure closes its newly opened stream.

**The normal workstation transport still uses Web Audio/buffered VST3.**
There is now a separate **Native prepared playback** disclosure below the
transport. It renders the current song using the same builtin, effects, routing
and buffered VST3 render path as WAV export, then plays that immutable stereo
48 kHz PCM16 mix through the native WASAPI callback. No renderer messages or disk
reads occur in that callback.

First save a working WASAPI stereo 48 kHz configuration by explicitly opening
and closing its diagnostic stream in Audio Devices. Expand Native prepared
playback and select Prepare & play. Playback begins at the start, not the
ordinary playhead. The panel reports the native media-frame clock and duration;
it does not fake live track meters. Stop/Cancel or the ordinary Stop control
closes it. The final device buffers are allowed to drain before natural closure.

The PCM format must exactly match the saved device tuple. Unsupported formats,
missing configuration/device or an already open diagnostic stream fail visibly;
there is no automatic device/format/mode fallback. The input is bounded to
128 MiB. The renderer cannot supply a filesystem path: the main process validates
canonical PCM16 WAV, writes a private temporary file and deletes it after the
native control thread has loaded and validated it. Immutable decoded samples
remain alive until the callback is closed.

Song edits, recording, compatibility note audition/playback, engine changes or
leaving the workstation invalidate pending preparation and stop the preview.
Late render/start results are discarded. Compatibility playback waits for any
pending AudioContext suspension before resuming. Device loss requires explicit
recovery, not automatic microphone/output switching.

**This is buffered preview, not a realtime native project graph.** Live MIDI,
editable realtime FX, looping, duplex recording and input monitoring are still
not implemented in the native host. Saved instrument IDs/sounds remain unchanged.
The subsequent work is a parallel native graph/transport, not engine replacement.

## Build

Public CI builds WASAPI support with **ASIO disabled**:

```
cmake -S native/audio-host -B ../../generated-artifacts/prism-audio-host-build -A x64 -DPRISM_ENABLE_ASIO=OFF
cmake --build ../../generated-artifacts/prism-audio-host-build --config Release
ctest --test-dir ../../generated-artifacts/prism-audio-host-build -C Release --output-on-failure
```

Run from the desktop artifact directory. Copy only `prism-audio-host.exe` and
its original `notices/*.txt` into the existing native-runtime staging directory.
The packaging assertion requires both this host and the existing VST3 host with
their notices. Dependencies are statically linked; no user-installed VC runtime
or proprietary device driver is bundled.

Portable callback-core tests need no PortAudio or hardware:

```
cmake -S native/audio-host -B ../../generated-artifacts/prism-audio-core-build -DPRISM_BUILD_AUDIO_DEVICE_HOST=OFF
cmake --build ../../generated-artifacts/prism-audio-core-build
ctest --test-dir ../../generated-artifacts/prism-audio-core-build --output-on-failure
```

## ASIO gate

The user declined the proprietary agreement because they do not want to submit
personal information. **Keep ASIO disabled; do not pursue signing or convert
PRISM to GPLv3.** The historical `PRISM_ENABLE_ASIO=ON` guard refuses configuration unless an
authorized owner separately verifies an effective proprietary agreement and
supplies the SDK locally with `PRISM_ASIO_SDK_ROOT`; the SDK is never
automatically downloaded. Do not enable or distribute this option before those
conditions hold. The code has guarded ASIO buffer-range and control-panel calls,
but this route is uncompiled and unverified without that SDK/license/hardware.

## Acceptance limits

Core tests verify sample-onset timing after silence, release to silence, bounded
event-queue overflow, channels, signal bounds, and the native frame clock. Prepared
PCM tests additionally verify exact stereo signed sample conversion, distinct
channels, initial silence, progress across uneven callback blocks, final-sample
retention, bounded EOF silence and malformed WAV rejection.
Windows subprocess checks verify the real executable's protocol and explicit
failure for nonexistent devices. Installed Electron checks verify the packaged
host, preferences, prepared-preview setup failures, malformed-PCM IPC rejection,
and failed-open behavior with unchanged settings/song data.
None of those tests establishes physical WASAPI/ASIO sound, roundtrip latency,
recording reliability, or professional live MIDI performance.

Do not mark the overall workstation upgrade complete until native project
processing, duplex recording/monitoring, remaining lifecycle behavior and actual
WASAPI compatible-interface acceptance are satisfied. ASIO is excluded by the
user's later decision, not counted as implemented.
