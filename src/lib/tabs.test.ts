import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type EditorSnapshot,
  activateTab,
  closeNeedsConfirm,
  cycleTab,
  emptySession,
  markDirty,
  dialogAfterTabs,
  drainHeldOpens,
  holdIncomingOpen,
  openFile,
  openPaths,
  patchEditor,
  removeTab,
  renameTab,
  sameOpenPath,
  tabShortcut,
} from "./tabs.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

function editor(patch: Partial<EditorSnapshot> = {}): EditorSnapshot {
  return {
    page: 1,
    mode: "fit-width",
    zoom: 1,
    undo: 0,
    formEdits: {},
    rotation: 0,
    ...patch,
  };
}

describe("held opens", () => {
  it("opens the next PDF after the last tab is gone", () => {
    const drained = drainHeldOpens(
      emptySession(),
      [
        { name: "a.pdf", sourcePath: "/a.pdf" },
        { name: "b.pdf", sourcePath: "/b.pdf" },
      ],
      false,
      () => "a",
    );
    assert.equal(drained.opened?.tabId, "a");
    assert.equal(drained.opened?.file.name, "a.pdf");
    assert.equal(drained.session.activeId, "a");
    assert.deepEqual(
      drained.held.map((file) => file.name),
      ["b.pdf"],
    );
  });

  it("skips a file that is already the active tab and opens the one after it", () => {
    const session = openFile(emptySession(), { name: "a.pdf", sourcePath: "/a.pdf" }, "a").session;
    const drained = drainHeldOpens(
      session,
      [
        { name: "a.pdf", sourcePath: "/a.pdf" },
        { name: "b.pdf", sourcePath: "/b.pdf" },
      ],
      false,
      () => "b",
    );
    assert.equal(drained.opened?.file.name, "b.pdf");
    assert.equal(drained.opened?.tabId, "b");
    assert.deepEqual(drained.held, []);
    assert.deepEqual(
      drained.session.tabs.map((tab) => tab.id),
      ["a", "b"],
    );
    assert.equal(drained.session.activeId, "b");
  });

  it("opens another file after the last dirty tab is closed from the leave prompt", () => {
    let session = openFile(
      emptySession(),
      { name: "draft.pdf", sourcePath: "/draft.pdf" },
      "draft",
    ).session;
    session = markDirty(session, "draft", true);
    assert.equal(closeNeedsConfirm(session, "draft"), true);

    const waiting = [{ name: "next.pdf", sourcePath: "/next.pdf" }];
    const duringPrompt = drainHeldOpens(
      session,
      waiting,
      holdIncomingOpen({ busy: false, dialog: true, closing: false }),
      () => "next",
    );
    assert.equal(duringPrompt.opened, null);
    assert.equal(duringPrompt.held.length, 1);

    session = removeTab(session, "draft");
    const dialog = dialogAfterTabs(session.tabs.length, true);
    assert.equal(session.tabs.length, 0);
    assert.equal(dialog, false);

    const opened = drainHeldOpens(
      session,
      duringPrompt.held,
      holdIncomingOpen({ busy: false, dialog, closing: false }),
      () => "next",
    );
    assert.equal(opened.opened?.file.name, "next.pdf");
    assert.equal(opened.session.activeId, "next");
    assert.equal(opened.session.tabs[0]?.name, "next.pdf");
    assert.deepEqual(opened.held, []);
  });

  it("does not open a queued PDF during a leave prompt or while the window is closing", () => {
    const session = openFile(emptySession(), { name: "a.pdf", sourcePath: "/a.pdf" }, "a").session;
    const held = [{ name: "b.pdf", sourcePath: "/b.pdf" }];
    assert.equal(holdIncomingOpen({ busy: false, dialog: true, closing: false }), true);
    assert.equal(holdIncomingOpen({ busy: false, dialog: false, closing: true }), true);
    assert.equal(holdIncomingOpen({ busy: true, dialog: false, closing: false }), true);
    assert.equal(holdIncomingOpen({ busy: false, dialog: false, closing: false }), false);
    const drained = drainHeldOpens(session, held, true, () => "b");
    assert.equal(drained.opened, null);
    assert.equal(drained.session, session);
    assert.deepEqual(drained.held, held);
  });
});

describe("pdf tabs", () => {
  it("treats the same Windows path as one file and keeps other paths distinct", () => {
    assert.equal(sameOpenPath("C:\\Docs\\A.pdf", "c:/docs/a.pdf"), true);
    assert.equal(sameOpenPath("\\\\Server\\Share\\A.pdf", "//server/share/a.pdf"), true);
    assert.equal(sameOpenPath("/home/A.pdf", "/home/a.pdf"), false);
    assert.equal(sameOpenPath("/home/A.pdf", "/home/A.pdf"), true);
    assert.equal(sameOpenPath(null, "/home/A.pdf"), false);
    assert.equal(sameOpenPath("", "C:\\A.pdf"), false);
    assert.equal(sameOpenPath("C:\\A.pdf", "C:\\B.pdf"), false);
  });

  it("opens a second PDF as a new tab and focuses a file that is already open", () => {
    let session = emptySession();
    const first = openFile(session, { name: "a.pdf", sourcePath: "C:\\Docs\\a.pdf" }, "a");
    assert.equal(first.action, "open");
    assert.equal(first.tabId, "a");
    session = first.session;
    session = patchEditor(session, "a", editor({ page: 4, zoom: 1.4, formEdits: { Name: "Ada" } }));

    const second = openFile(session, { name: "b.pdf", sourcePath: "C:\\Docs\\b.pdf" }, "b");
    assert.equal(second.action, "open");
    session = second.session;
    assert.equal(session.activeId, "b");
    assert.deepEqual(
      session.tabs.map((tab) => tab.name),
      ["a.pdf", "b.pdf"],
    );
    assert.equal(session.tabs[0]?.editor.page, 4);
    assert.equal(session.tabs[0]?.editor.formEdits.Name, "Ada");

    const again = openFile(session, { name: "copy.pdf", sourcePath: "c:/docs/a.pdf" }, "c");
    assert.equal(again.action, "focus");
    assert.equal(again.tabId, "a");
    assert.equal(again.session.tabs.length, 2);
    assert.equal(again.session.activeId, "a");
    assert.equal(again.session.tabs[0]?.editor.page, 4);

    const picked = openFile(again.session, { name: "a.pdf", sourcePath: null }, "d");
    assert.equal(picked.action, "open");
    assert.equal(picked.session.tabs.length, 3);
    assert.equal(picked.session.activeId, "d");
  });

  it("keeps page, zoom, undo, form edits, and rotation on the tab that changed", () => {
    let session = emptySession();
    session = openFile(session, { name: "a.pdf", sourcePath: "/docs/a.pdf" }, "a").session;
    session = openFile(session, { name: "b.pdf", sourcePath: "/docs/b.pdf" }, "b").session;
    assert.equal(session.activeId, "b");

    session = patchEditor(
      session,
      "b",
      editor({
        page: 2,
        mode: "fit-page",
        zoom: 1.2,
        undo: 1,
        formEdits: { City: "Paris" },
        rotation: 90,
      }),
    );
    session = cycleTab(session, -1);
    assert.equal(session.activeId, "a");
    session = patchEditor(
      session,
      "a",
      editor({
        page: 5,
        mode: "fit-width",
        zoom: 2,
        undo: 3,
        formEdits: { Name: "Ada", "note:1": "Hello" },
        rotation: 180,
      }),
    );

    const a = session.tabs.find((tab) => tab.id === "a");
    const b = session.tabs.find((tab) => tab.id === "b");
    assert.equal(a?.editor.page, 5);
    assert.equal(a?.editor.zoom, 2);
    assert.equal(a?.editor.undo, 3);
    assert.equal(a?.editor.rotation, 180);
    assert.deepEqual(a?.editor.formEdits, { Name: "Ada", "note:1": "Hello" });
    assert.equal(b?.editor.page, 2);
    assert.equal(b?.editor.mode, "fit-page");
    assert.equal(b?.editor.zoom, 1.2);
    assert.equal(b?.editor.undo, 1);
    assert.equal(b?.editor.rotation, 90);
    assert.deepEqual(b?.editor.formEdits, { City: "Paris" });

    session = cycleTab(session, 1);
    assert.equal(session.activeId, "b");
    assert.equal(session.tabs.find((tab) => tab.id === "b")?.editor.page, 2);
    assert.equal(session.tabs.find((tab) => tab.id === "a")?.editor.rotation, 180);
  });

  it("opens an unsaved PDF as a dirty tab with no original path", () => {
    const opened = openFile(
      emptySession(),
      { name: "Untitled.pdf", sourcePath: null, unsaved: true },
      "new",
    );
    assert.equal(opened.action, "open");
    assert.equal(opened.session.tabs[0]?.dirty, true);
    assert.equal(opened.session.tabs[0]?.sourcePath, null);
    assert.equal(closeNeedsConfirm(opened.session, "new"), true);
  });

  it("asks before closing a dirty tab, then drops it and focuses the neighbor", () => {
    let session = emptySession();
    session = openFile(session, { name: "a.pdf", sourcePath: "/a.pdf" }, "a").session;
    session = openFile(session, { name: "b.pdf", sourcePath: "/b.pdf" }, "b").session;
    session = openFile(session, { name: "c.pdf", sourcePath: "/c.pdf" }, "c").session;
    session = markDirty(session, "b", true);
    session = activateTab(session, "b");

    assert.equal(closeNeedsConfirm(session, "b"), true);
    assert.equal(closeNeedsConfirm(session, "a"), false);
    assert.equal(session.tabs.length, 3);

    session = markDirty(session, "b", false);
    assert.equal(closeNeedsConfirm(session, "b"), false);
    session = markDirty(session, "b", true);
    session = removeTab(session, "b");
    assert.equal(closeNeedsConfirm(session, "b"), false);
    assert.deepEqual(
      session.tabs.map((tab) => tab.id),
      ["a", "c"],
    );
    assert.equal(session.activeId, "c");

    session = removeTab(session, "a");
    assert.equal(session.activeId, "c");
    session = removeTab(session, "c");
    assert.deepEqual(session.tabs, []);
    assert.equal(session.activeId, null);
    assert.deepEqual(openPaths(session), []);
  });

  it("protects every open original and renames the tab with the file it is showing", () => {
    let session = emptySession();
    session = openFile(session, { name: "a.pdf", sourcePath: "C:\\Docs\\a.pdf" }, "a").session;
    session = openFile(session, { name: "loose.pdf", sourcePath: null }, "b").session;
    session = openFile(session, { name: "c.pdf", sourcePath: "D:\\c.pdf" }, "c").session;
    assert.deepEqual(openPaths(session), ["C:\\Docs\\a.pdf", "D:\\c.pdf"]);

    session = renameTab(session, "a", "a-copy.pdf", "C:\\Docs\\a-copy.pdf");
    assert.equal(session.tabs[0]?.name, "a-copy.pdf");
    assert.deepEqual(openPaths(session), ["C:\\Docs\\a-copy.pdf", "D:\\c.pdf"]);
    assert.equal(session.tabs[1]?.name, "loose.pdf");
  });

  it("maps Ctrl+Tab, Ctrl+Shift+Tab, and Ctrl+W", () => {
    assert.equal(
      tabShortcut({ key: "Tab", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }),
      "next",
    );
    assert.equal(
      tabShortcut({ key: "Tab", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false }),
      "previous",
    );
    assert.equal(
      tabShortcut({ key: "w", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }),
      "close",
    );
    assert.equal(
      tabShortcut({ key: "W", ctrlKey: false, metaKey: true, shiftKey: false, altKey: false }),
      "close",
    );
    assert.equal(
      tabShortcut({ key: "w", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false }),
      null,
    );
    assert.equal(
      tabShortcut({ key: "s", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }),
      null,
    );
    assert.equal(
      tabShortcut({ key: "Tab", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false }),
      null,
    );

    let session = emptySession();
    session = openFile(session, { name: "a.pdf", sourcePath: "/a.pdf" }, "a").session;
    session = openFile(session, { name: "b.pdf", sourcePath: "/b.pdf" }, "b").session;
    session = openFile(session, { name: "c.pdf", sourcePath: "/c.pdf" }, "c").session;
    session = cycleTab(session, 1);
    assert.equal(session.activeId, "a");
    session = cycleTab(session, -1);
    assert.equal(session.activeId, "c");
  });

  it("is the session the window uses for open, close, and switching", () => {
    const workspace = readFileSync(join(root, "src/components/quire/workspace.tsx"), "utf8");
    const desktop = readFileSync(join(root, "src/lib/desktop.ts"), "utf8");
    const reader = readFileSync(join(root, "src/components/quire/reader.tsx"), "utf8");
    assert.match(workspace, /openFile\(/);
    assert.match(workspace, /closeNeedsConfirm\(/);
    assert.match(workspace, /cycleTab\(/);
    assert.match(workspace, /removeTab\(/);
    assert.match(workspace, /noteOpenPdf\(/);
    assert.match(desktop, /paths/);
    assert.match(reader, /onOpenFile\?/);
    assert.match(reader, /rotation/);
  });
});
