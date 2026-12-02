# Controls and workflow test build

This upgrade refines the existing offline desktop workstation. It does not
replace the audio engine, introduce live VST3 processing, or enable ASIO.

## Changes

- Transport buttons expose configured shortcut hints, pressed and busy states.
  Pause keeps the position; Stop finishes a take and keeps the position; Return
  to start finishes a take and returns to zero. Record finishes capture but
  leaves playback running. During asynchronous start/finalization, repeated
  transport actions cannot create or finalize duplicate takes.
- The recording strip shows the armed take target, input and monitoring
  together. With multiple armed audio tracks, the selected armed track wins,
  otherwise the first armed audio track is used. Monitoring is audible only
  during recording, has device latency, and can feed back without headphones.
- The engine drains queued capture chunks before finalization. Concurrent Stop
  callers share one result/callback. A failed or timed-out capture completion
  preserves the partial take for recovery instead of reporting success.
- Clip/note selection tolerates movement under four pixels without snapping
  musical values. Pointer cancellation discards the drag preview. MIDI clip
  snapping uses the same quarter-beat grid as notes and audio clips; the MIDI
  split tool now dispatches the existing split command.
- The footer identifies the selected content, editor, tool and snap grid.
  Keyboard focus activates the relevant editor. Text fields and input-method
  composition do not fire musical shortcuts.
- Mixer tracks, buses and Master have explicit selection and synchronized FX
  targets. Track pan/mute/solo and bus mute/solo/levels are available directly
  in the mixer. FX target selection survives panel changes; missing targets
  do not silently edit Master. VST3 is labeled as a separate buffered stage.
- Existing theme variables and bounded desktop overflow preserve the current
  logo, four themes, project formats and saved instrument identities.

## Verification boundaries

Automated renderer checks use the real capture worklet with a synthetic
MediaStream and a fixture persistence bridge. They check queued chunk draining,
duplicate actions and failed-finalization recovery, not a physical microphone.
The Windows installed-app pass separately checks real IPC-backed persistence,
selection-only invariants, split/undo, bus effect bypass/reordering/undo,
target synchronization, text-entry shortcuts, minimum-size controls and
screenshots in the four current themes. The existing reopen check compares
persisted musical content after process restart.

Audible playback, physical microphone capture, feedback behavior and device
latency still require Windows hardware. The installer is a test build, not an
automatic update or a claim of hardware acceptance. The native prepared-mix
preview retains its documented limitations in NATIVE-AUDIO.md.
