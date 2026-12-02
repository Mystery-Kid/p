---
name: Desktop UI verification
description: Windows motion preferences, compositor timing and native key sequences can invalidate UI-test assumptions.
---

Installed Windows CI can report `prefers-reduced-motion: reduce` by default.
Explicitly emulate both normal and reduced motion when testing transition
duration, then restore the host preference.

**Why:** A correct reduced-motion implementation failed a test that assumed
normal animation was the runner's default.

**How to apply:** Read the actual media preference before asserting a normal
duration. Keep the real reduced-motion behavior; do not weaken it for CI.

Electron `capturePage()` can return the previous compositor frame immediately
after a React action or startup theme restoration, even though DOM state is
already correct.

**Why:** A closed Settings dialog and the original startup palette remained in
captures whose DOM already reflected the requested state.

**How to apply:** Focus/show the isolated test window, wait for animation frames
and any relevant fade before capture, and inspect the resulting image instead
of treating a passing DOM assertion as visual proof.

Native browser activation needs a complete keyboard sequence, not just a
keydown/keyup pair.

**Why:** An installed Electron summary retained focus but did not activate with
Return keydown/keyup alone. Chromium's full keydown, character, keyup sequence
activated the same native disclosure correctly.

**How to apply:** For native Enter/Space controls, send the character event as
well as keydown and keyup. Distinguish native default actions from React
keydown handlers; synthetic DOM keyboard events cannot prove default activation.
