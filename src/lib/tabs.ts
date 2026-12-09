/**
 * Open PDFs. Each tab keeps the view that belongs to that file.
 * Toolbar edits are recorded on one tab id, so another tab stays as it was.
 */

export type ViewMode = "fit-page" | "fit-width";

export type EditorSnapshot = {
  page: number;
  mode: ViewMode;
  zoom: number;
  /** Undo steps still available for this document. */
  undo: number;
  /** Field values and text boxes typed in this document. */
  formEdits: Record<string, string>;
  /** Net rotation applied in this document, in degrees. */
  rotation: number;
};

export type OpenFile = {
  name: string;
  sourcePath: string | null;
  /** A PDF created here that has not been saved yet. */
  unsaved?: boolean;
};

export type DocumentTab = {
  id: string;
  name: string;
  sourcePath: string | null;
  dirty: boolean;
  editor: EditorSnapshot;
};

export type TabSession = {
  tabs: DocumentTab[];
  activeId: string | null;
};

export type OpenResult = {
  session: TabSession;
  action: "focus" | "open";
  tabId: string;
};

export function freshEditor(): EditorSnapshot {
  return {
    page: 1,
    mode: "fit-width",
    zoom: 1,
    undo: 0,
    formEdits: {},
    rotation: 0,
  };
}

export function emptySession(): TabSession {
  return { tabs: [], activeId: null };
}

/** Windows paths and UNC shares compare case-insensitively. Other paths do not. */
export function sameOpenPath(left: string | null, right: string | null): boolean {
  if (!left || !right) return false;
  const a = normalizeOpenPath(left);
  const b = normalizeOpenPath(right);
  if (!a || !b) return false;
  return a === b;
}

function normalizeOpenPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const slash = trimmed.replaceAll("\\", "/");
  const unc = slash.startsWith("//");
  let unified = slash.replace(/\/{2,}/g, "/");
  if (unc) unified = `/${unified}`;
  const windows = unc || /^[a-zA-Z]:\//.test(unified);
  return windows ? unified.toLowerCase() : unified;
}

export type HeldFile = OpenFile;

/** Queue an incoming PDF instead of focusing it while the window is busy, prompting, or quitting. */
export function holdIncomingOpen(blocked: {
  busy: boolean;
  dialog: boolean;
  closing: boolean;
}): boolean {
  return blocked.busy || blocked.dialog || blocked.closing;
}

/**
 * A closed last tab takes its leave prompt with it. No Reader remains to report
 * that the dialog closed, so the window must drop that flag itself.
 */
export function dialogAfterTabs(tabCount: number, dialog: boolean): boolean {
  if (tabCount === 0) return false;
  return dialog;
}

/**
 * Apply queued opens. A file that is already showing is skipped.
 * Focusing some other open tab does not stop the drain.
 * One new tab is opened, and the rest stay queued so that tab can finish loading.
 * `blocked` leaves the queue untouched.
 */
export function drainHeldOpens<T extends OpenFile>(
  session: TabSession,
  held: readonly T[],
  blocked: boolean,
  nextId: () => string,
): { session: TabSession; held: T[]; opened: { file: T; tabId: string } | null } {
  if (blocked) return { session, held: [...held], opened: null };
  let current = session;
  const rest = [...held];
  while (rest.length > 0) {
    const next = rest.shift();
    if (!next) break;
    const result = openFile(current, next, nextId());
    if (result.action === "focus") {
      current = result.session;
      continue;
    }
    return { session: result.session, held: rest, opened: { file: next, tabId: result.tabId } };
  }
  return { session: current, held: rest, opened: null };
}

export function openFile(session: TabSession, file: OpenFile, id: string): OpenResult {
  if (file.sourcePath) {
    const existing = session.tabs.find((tab) => sameOpenPath(tab.sourcePath, file.sourcePath));
    if (existing) {
      return {
        session: session.activeId === existing.id ? session : { ...session, activeId: existing.id },
        action: "focus",
        tabId: existing.id,
      };
    }
  }
  const tab: DocumentTab = {
    id,
    name: file.name,
    sourcePath: file.sourcePath,
    dirty: file.unsaved === true,
    editor: freshEditor(),
  };
  return {
    session: { tabs: [...session.tabs, tab], activeId: id },
    action: "open",
    tabId: id,
  };
}

export function activateTab(session: TabSession, id: string): TabSession {
  if (!session.tabs.some((tab) => tab.id === id) || session.activeId === id) return session;
  return { ...session, activeId: id };
}

export function cycleTab(session: TabSession, direction: 1 | -1): TabSession {
  const count = session.tabs.length;
  if (count < 2 || !session.activeId) return session;
  const index = session.tabs.findIndex((tab) => tab.id === session.activeId);
  if (index < 0) return session;
  const next = (index + direction + count) % count;
  const tab = session.tabs[next];
  if (!tab) return session;
  return { ...session, activeId: tab.id };
}

export function closeNeedsConfirm(session: TabSession, id: string): boolean {
  return session.tabs.some((tab) => tab.id === id && tab.dirty);
}

/** Drop a tab and focus the neighbor when the closed tab was active. */
export function removeTab(session: TabSession, id: string): TabSession {
  const index = session.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return session;
  const tabs = session.tabs.filter((tab) => tab.id !== id);
  if (session.activeId !== id) return { ...session, tabs };
  const neighbor = tabs[index] ?? tabs[index - 1] ?? null;
  return { tabs, activeId: neighbor ? neighbor.id : null };
}

export function markDirty(session: TabSession, id: string, dirty: boolean): TabSession {
  const tab = session.tabs.find((item) => item.id === id);
  if (!tab || tab.dirty === dirty) return session;
  return {
    ...session,
    tabs: session.tabs.map((item) => (item.id === id ? { ...item, dirty } : item)),
  };
}

export function renameTab(
  session: TabSession,
  id: string,
  name: string,
  sourcePath: string | null,
): TabSession {
  const tab = session.tabs.find((item) => item.id === id);
  if (!tab || (tab.name === name && tab.sourcePath === sourcePath)) return session;
  return {
    ...session,
    tabs: session.tabs.map((item) => (item.id === id ? { ...item, name, sourcePath } : item)),
  };
}

export function patchEditor(session: TabSession, id: string, editor: EditorSnapshot): TabSession {
  const tab = session.tabs.find((item) => item.id === id);
  if (!tab || sameEditor(tab.editor, editor)) return session;
  return {
    ...session,
    tabs: session.tabs.map((item) =>
      item.id === id ? { ...item, editor: cloneEditor(editor) } : item,
    ),
  };
}

export function openPaths(session: TabSession): string[] {
  const paths: string[] = [];
  for (const tab of session.tabs) {
    if (!tab.sourcePath) continue;
    if (paths.some((path) => sameOpenPath(path, tab.sourcePath))) continue;
    paths.push(tab.sourcePath);
  }
  return paths;
}

export function tabShortcut(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): "next" | "previous" | "close" | null {
  if (event.altKey || (!event.ctrlKey && !event.metaKey)) return null;
  if (event.key === "Tab") return event.shiftKey ? "previous" : "next";
  if (!event.shiftKey && event.key.toLowerCase() === "w") return "close";
  return null;
}

function cloneEditor(editor: EditorSnapshot): EditorSnapshot {
  return { ...editor, formEdits: { ...editor.formEdits } };
}

function sameEditor(left: EditorSnapshot, right: EditorSnapshot): boolean {
  if (
    left.page !== right.page ||
    left.mode !== right.mode ||
    left.zoom !== right.zoom ||
    left.undo !== right.undo ||
    left.rotation !== right.rotation
  ) {
    return false;
  }
  const leftKeys = Object.keys(left.formEdits);
  const rightKeys = Object.keys(right.formEdits);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => left.formEdits[key] === right.formEdits[key]);
}
