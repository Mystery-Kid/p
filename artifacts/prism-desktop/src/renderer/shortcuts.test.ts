import assert from "node:assert/strict";
import test from "node:test";
import {
  findShortcutConflicts,
  formatShortcut,
  getDefaultShortcutBindings,
  getShortcutPlatform,
  isEditableTarget,
  loadShortcutBindings,
  matchesShortcut,
  normalizeShortcut,
  parseShortcutProfile,
  serializeShortcutProfile,
  shortcutFromEvent,
} from "./shortcuts";

test("saved shortcut conflicts remain editable and produce an explicit warning", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    const bindings = getDefaultShortcutBindings();
    bindings["edit.addNote"] = "N";
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: () => serializeShortcutProfile(bindings) },
    });
    const loaded = loadShortcutBindings();
    assert.match(loaded.error, /conflicts.*N/);
    assert.equal(loaded.bindings["edit.addNote"], "N", "Custom assignments must not be silently reset.");
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

function keyEvent(overrides: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    key: "s",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    ...overrides,
  } as KeyboardEvent;
}

test("input-method composition never dispatches musical editing shortcuts", () => {
  assert.equal(matchesShortcut(keyEvent({ key: "r", isComposing: true }), "R", "other"), false);
  assert.equal(matchesShortcut(keyEvent({ key: "Delete", isComposing: true }), "Delete", "other"), false);
  assert.equal(matchesShortcut(keyEvent({ key: "r" }), "R", "other"), true);
});

test("normalizes common key names and rejects incomplete or malformed bindings", () => {
  assert.equal(normalizeShortcut("control + shift + z"), "Ctrl+Shift+Z");
  assert.equal(normalizeShortcut("cmd+s"), "Meta+S");
  assert.equal(normalizeShortcut("Spacebar"), "Space");
  assert.equal(normalizeShortcut("Control+Mod+S"), null);
  assert.equal(normalizeShortcut("Ctrl+DefinitelyNotAKey"), null);
  assert.equal(normalizeShortcut("Shift+"), null);
});

test("Mod resolves to the platform modifier and checks modifiers exactly", () => {
  assert.equal(matchesShortcut(keyEvent({ key: "s", ctrlKey: true }), "Mod+S", "other"), true);
  assert.equal(matchesShortcut(keyEvent({ key: "s", metaKey: true }), "Mod+S", "mac"), true);
  assert.equal(matchesShortcut(keyEvent({ key: "s", ctrlKey: true, shiftKey: true }), "Mod+S", "other"), false);
  assert.equal(matchesShortcut(keyEvent({ key: "s", ctrlKey: true }), "Meta+S", "other"), false);
  assert.equal(getShortcutPlatform("MacIntel"), "mac");
  assert.equal(getShortcutPlatform("Win32"), "other");
  assert.equal(formatShortcut("Mod+Shift+Z", "other"), "Ctrl+Shift+Z");
  assert.equal(formatShortcut("Mod+Shift+Z", "mac"), "⌘⇧Z");
});

test("recorded keys preserve modifiers and ignore IME and modifier-only events", () => {
  assert.equal(shortcutFromEvent(keyEvent({ key: "S", ctrlKey: true, shiftKey: true }), "other"), "Mod+Shift+S");
  assert.equal(shortcutFromEvent(keyEvent({ key: "Control", ctrlKey: true }), "other"), null);
  assert.equal(shortcutFromEvent(keyEvent({ key: "s", isComposing: true }), "other"), null);
  assert.equal(shortcutFromEvent(keyEvent({ key: " ", shiftKey: false }), "other"), "Space");
});

test("editable controls can be excluded from global shortcut handling", () => {
  const target = {
    closest: (selector: string) => selector.includes("input") ? {} : null,
  } as unknown as EventTarget;
  assert.equal(isEditableTarget(target), true);
  assert.equal(isEditableTarget({} as EventTarget), false);
  assert.equal(isEditableTarget(null), false);
});

test("shortcut profiles round-trip and reject unknown commands and invalid keys", () => {
  const bindings = getDefaultShortcutBindings();
  bindings["project.save"] = "Ctrl+Shift+S";
  const profile = serializeShortcutProfile(bindings);
  assert.deepEqual(parseShortcutProfile(JSON.parse(profile)), bindings);
  assert.throws(() => parseShortcutProfile({ format: "wrong", version: 1, bindings: {} }), /supported PRISM/);
  assert.throws(() => parseShortcutProfile({
    format: "prism-shortcuts", version: 1, bindings: { "bad.command": "Mod+S" },
  }), /unknown command/);
  assert.throws(() => parseShortcutProfile({
    format: "prism-shortcuts", version: 1, bindings: { "project.save": "Mod+Nope" },
  }), /invalid key/);
});

test("binding conflicts only apply where command contexts overlap", () => {
  const defaults = getDefaultShortcutBindings();
  assert.deepEqual(findShortcutConflicts(defaults), []);
  defaults["edit.undo"] = "Mod+D";
  assert.deepEqual(findShortcutConflicts(defaults), [{
    binding: "Mod+D",
    commandIds: ["edit.undo", "edit.duplicate"],
  }]);
  defaults["edit.undo"] = "Mod+Z";
  defaults["edit.nudgeLeft"] = "ArrowLeft";
  assert.deepEqual(findShortcutConflicts(defaults), []);
});

test("required workstation defaults are platform-neutral and conflict-free", () => {
  const defaults = getDefaultShortcutBindings();
  assert.deepEqual({
    play: defaults["transport.toggle"],
    record: defaults["transport.record"],
    home: defaults["transport.home"],
    split: defaults["edit.split"],
    delete: defaults["edit.delete"],
    undo: defaults["edit.undo"],
    redo: defaults["edit.redo"],
    cut: defaults["edit.cut"],
    copy: defaults["edit.copy"],
    paste: defaults["edit.paste"],
    duplicate: defaults["edit.duplicate"],
    selectAll: defaults["edit.selectAll"],
    save: defaults["project.save"],
    saveAs: defaults["project.saveAs"],
    export: defaults["project.export"],
    snap: defaults["edit.toggleSnap"],
    loop: defaults["transport.loop"],
    metronome: defaults["transport.metronome"],
    fit: defaults["view.fit"],
  }, {
    play: "Space", record: "R", home: "Home", split: "S", delete: "Delete",
    undo: "Mod+Z", redo: "Mod+Shift+Z", cut: "Mod+X", copy: "Mod+C",
    paste: "Mod+V", duplicate: "Mod+D", selectAll: "Mod+A", save: "Mod+S",
    saveAs: "Mod+Shift+S", export: "Mod+E", snap: "N", loop: "L",
    metronome: "K", fit: "F",
  });
  assert.deepEqual(findShortcutConflicts(defaults), []);
});
