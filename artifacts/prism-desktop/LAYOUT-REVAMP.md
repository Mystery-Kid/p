# Arrangement-first desktop layout

This pass changes workstation presentation, not the song format or audio engine.
The official logo, four themes and saved instrument identities are unchanged.

## What changed

- The project menu/header, grouped transport and arrangement editing tools have
  distinct roles with less vertical overhead.
- Recording setup and buffered native playback share one utility row. Recording
  state and take context remain available; setup expands for input, monitoring
  and safety guidance. Starting ordinary playback no longer opens recording
  setup just because transport is briefly busy.
- Prepared native playback remains mounted throughout layout changes. Active
  playback keeps its controls open. A setup error opens its explanation, which
  can then be collapsed while a visible “Needs setup” indicator remains.
- Track headers separate number, color, name/type, states, meter, volume and pan.
  Track FX opens the correct chain even with the dock hidden. Audio headers can
  open global input/monitoring settings; this is not per-track monitoring.
- Dock navigation scrolls independently of its fixed editor/target context and
  Hide control. Reopening retains the selected editor. Editors respect the saved
  dock size rather than overriding it with their old fixed minimums.
- A new workspace starts with a 200px dock; existing saved sizes, independent
  row heights and header widths are retained. Restore Default Workspace resets
  layout only, never notes, clips, effects, routing or track colors.

## Verification and evidence

The Windows workflow installs the actual NSIS package and exercises the real
Electron window, file persistence and process restart. Its evidence artifact
contains `layout-verification.json` and these capture groups:

- `layout-960x640-zoom100-*`
- `layout-1280x720-zoom100-*`
- `layout-1440x900-zoom100-*`
- `layout-1920x1080-zoom100-*`
- `layout-1280x800-zoom125-*`
- `layout-1440x960-zoom150-*`
- `layout-piano-context`

Each size/zoom group covers PRISM, Original, Day and Starry. Checks cover
transport bounds/separation, dock navigation/focus/context, minimum independent
header/row sizes, ruler/lane alignment, dock collapse/reopen and resize,
recording setup keyboard access, reduced motion and layout-only musical-data
invariants. Existing installed controls, save/reopen, instruments, FX, tempo,
recovery and native setup checks remain in the same Windows verification run.

Before images are the actual installed **1.0.71** build:
[baseline evidence](https://github.com/Mystery-Kid/p/actions/runs/46841614492/artifacts/15584704647).
Compare `controls-prism.png.png` and its other themes at 960×640 with the
matching new `layout-960x640-zoom100-*` images. The corresponding pull request
links the successful new build, installer and after-evidence artifact.

125%/150% captures use Chromium zoom as an overflow/text-scale stress check,
not proof of physical Windows per-monitor DPI behavior. Moving the app between
real monitors and checking device audio/latency still need Windows hardware.
This update does not add ASIO, change licensing or migrate native realtime DSP.
