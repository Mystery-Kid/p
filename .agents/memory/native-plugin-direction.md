---
name: Approved native plugin architecture
description: Product approval for buffered VST3 hosting while preserving the current engine.
---

Preserve the working Web Audio engine as an explicit compatibility option.
The user subsequently approved a **staged native realtime engine alongside it**,
not a wholesale replacement or reinterpretation of saved instrument sounds.

**Why:** The original choice was “Buffered plugins (recommended).” After the
Web Audio/native-callback incompatibility and broader DSP scope were explained,
the user chose “Staged native engine (recommended).”

**How to apply:** Add native realtime processing incrementally while keeping
existing projects playable through the compatibility engine. Keep buffered VST3
and native realtime capabilities distinct. Freeze existing saved engine sounds;
use new versioned IDs where native sound parity cannot be guaranteed.

## Output ownership during asynchronous preparation

Cancelling a prepared render must prevent it from suspending newer compatibility
playback. Compatibility output must also await any suspension already in flight
before resuming its AudioContext.

**Why:** Offline rendering and output suspension are asynchronous; discarding a
late PCM result alone does not stop a late suspension from silencing newer audio.

**How to apply:** Treat cancellation and output ownership as a coordinated
handoff, including recording/audition and unmount, not only the Play button.
