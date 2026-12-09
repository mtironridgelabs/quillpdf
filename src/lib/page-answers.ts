/**
 * Unsaved form answers are keyed by the widget id pdf.js assigned.
 * A page edit rewrites the file and reloads it, so that id can change.
 * Answers follow the widget by the page it lands on, its field name, and
 * its rectangle. Text boxes store a page number, so they follow that page.
 */

export type FieldAnchor = {
  id: string;
  name: string;
  /** 1-based page the widget is on. */
  page: number;
  rect: readonly number[];
};

/** New 1-based page for each old 0-based page. `null` means the page was removed. */
export type PageDestinations = ReadonlyArray<number | null>;

export type PageChange =
  | { kind: "rotate" }
  | { kind: "crop" }
  | { kind: "remove"; indices: readonly number[] }
  | { kind: "move"; indices: readonly number[]; dest: number }
  | { kind: "insert"; beforeIndex: number; count: number };

export type HeldNote = {
  id: string;
  page: number;
  x: number;
  y: number;
  text: string;
  size: number;
  width?: number;
  height?: number;
};

/** Sum of corner deltas, in PDF points, still treated as the same rectangle. */
const RECT_SLOP = 2;

export function destinationsFor(count: number, change: PageChange): Array<number | null> {
  switch (change.kind) {
    case "rotate":
    case "crop":
      return Array.from({ length: count }, (_, index) => index + 1);
    case "remove":
      return removeDestinations(count, change.indices);
    case "move":
      return moveDestinations(count, change.indices, change.dest);
    case "insert":
      return insertDestinations(count, change.beforeIndex, change.count);
  }
}

function removeDestinations(count: number, indices: readonly number[]) {
  const removed = new Set(indices);
  const destinations: Array<number | null> = [];
  let next = 1;
  for (let index = 0; index < count; index++) {
    if (removed.has(index)) destinations.push(null);
    else destinations.push(next++);
  }
  return destinations;
}

function insertDestinations(count: number, beforeIndex: number, insertCount: number) {
  const at = Math.min(Math.max(0, beforeIndex), count);
  const added = Math.max(0, insertCount);
  return Array.from({ length: count }, (_, index) => (index < at ? index + 1 : index + 1 + added));
}

/** Same block move as `movePages`: `dest` is the index after the block is lifted out. */
function moveDestinations(count: number, indices: readonly number[], dest: number) {
  const ordered = [...new Set(indices)].filter((index) => index >= 0 && index < count).sort((a, b) => a - b);
  const moving = new Set(ordered);
  const stay: number[] = [];
  for (let index = 0; index < count; index++) {
    if (!moving.has(index)) stay.push(index);
  }
  const final = [...stay.slice(0, dest), ...ordered, ...stay.slice(dest)];
  const destinations: Array<number | null> = Array.from({ length: count }, () => null);
  final.forEach((oldIndex, newIndex) => {
    destinations[oldIndex] = newIndex + 1;
  });
  return destinations;
}

function invertDestinations(destinations: PageDestinations, pageCount: number) {
  const inverse: Array<number | null> = Array.from({ length: pageCount }, () => null);
  destinations.forEach((page, index) => {
    if (page == null || page < 1 || page > pageCount) return;
    inverse[page - 1] = index + 1;
  });
  return inverse;
}

function corners(rect: readonly number[]) {
  const x1 = rect[0] ?? 0;
  const y1 = rect[1] ?? 0;
  const x2 = rect[2] ?? 0;
  const y2 = rect[3] ?? 0;
  return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
}

function rectDistance(a: readonly number[], b: readonly number[]) {
  const left = corners(a);
  const right = corners(b);
  let sum = 0;
  for (let index = 0; index < 4; index++) sum += Math.abs(left[index]! - right[index]!);
  return sum;
}

/** Re-key answers onto the widgets that exist after a page edit. */
export function remapAnswers(
  before: readonly FieldAnchor[],
  after: readonly FieldAnchor[],
  values: Readonly<Record<string, string>>,
  destinations: PageDestinations,
) {
  const pools = new Map<string, FieldAnchor[]>();
  for (const widget of after) {
    const key = `${widget.page}\0${widget.name}`;
    const pool = pools.get(key);
    if (pool) pool.push(widget);
    else pools.set(key, [widget]);
  }
  const used = new Set<FieldAnchor>();
  const result: Record<string, string> = {};
  for (const widget of before) {
    if (!Object.prototype.hasOwnProperty.call(values, widget.id)) continue;
    const dest = destinations[widget.page - 1];
    if (dest == null) continue;
    const pool = pools.get(`${dest}\0${widget.name}`);
    if (!pool) continue;
    let best: FieldAnchor | undefined;
    let bestDistance = Infinity;
    for (const candidate of pool) {
      if (used.has(candidate)) continue;
      const distance = rectDistance(widget.rect, candidate.rect);
      const sameId = distance === bestDistance && candidate.id === widget.id;
      if (distance < bestDistance || sameId) {
        best = candidate;
        bestDistance = distance;
      }
    }
    if (!best || bestDistance > RECT_SLOP) continue;
    used.add(best);
    result[best.id] = values[widget.id] ?? "";
  }
  for (const [key, value] of Object.entries(values)) {
    if (key.startsWith("\0")) result[key] = value ?? "";
  }
  return result;
}

/**
 * Put answers back on the document a page edit undoes.
 * Edits made after that page change win. Answers on a removed page come back
 * from the snapshot, because they were not on screen to edit.
 */
export function restoreAnswers(
  previousValues: Readonly<Record<string, string>>,
  previousAnchors: readonly FieldAnchor[],
  currentValues: Readonly<Record<string, string>>,
  currentAnchors: readonly FieldAnchor[],
  destinations: PageDestinations,
  pageCount: number,
) {
  const inverse = invertDestinations(destinations, pageCount);
  const remapped = remapAnswers(currentAnchors, previousAnchors, currentValues, inverse);
  return { ...previousValues, ...remapped };
}

export function remapNotes<T extends { page: number }>(notes: readonly T[], destinations: PageDestinations) {
  const moved: T[] = [];
  for (const note of notes) {
    const dest = destinations[note.page - 1];
    if (dest == null) continue;
    moved.push(dest === note.page ? note : { ...note, page: dest });
  }
  return moved;
}

export function restoreNotes<T extends { id: string; page: number }>(
  current: readonly T[],
  previous: readonly T[],
  destinations: PageDestinations,
  pageCount: number,
) {
  const inverse = invertDestinations(destinations, pageCount);
  const currentById = new Map(current.map((note) => [note.id, note]));
  const placed = new Set<string>();
  const restored: T[] = [];
  for (const note of previous) {
    const live = currentById.get(note.id);
    if (!live) {
      if (destinations[note.page - 1] == null) restored.push(note);
      continue;
    }
    placed.add(note.id);
    const oldPage = inverse[live.page - 1];
    if (oldPage == null) continue;
    restored.push(oldPage === live.page ? live : { ...live, page: oldPage });
  }
  for (const note of current) {
    if (placed.has(note.id)) continue;
    const oldPage = inverse[note.page - 1];
    if (oldPage == null) continue;
    restored.push(oldPage === note.page ? note : { ...note, page: oldPage });
  }
  return restored;
}

/** 1-based pages in `indices` (0-based) that hold an unsaved answer or text box. */
export function pagesLosingAnswers(
  indices: readonly number[],
  anchors: readonly FieldAnchor[],
  values: Readonly<Record<string, string>>,
  notes: readonly { page: number }[],
) {
  const removed = new Set(indices);
  const pages = new Set<number>();
  for (const anchor of anchors) {
    if (!removed.has(anchor.page - 1)) continue;
    if (Object.prototype.hasOwnProperty.call(values, anchor.id)) pages.add(anchor.page);
  }
  for (const note of notes) {
    if (removed.has(note.page - 1)) pages.add(note.page);
  }
  return [...pages].sort((a, b) => a - b);
}

function sameAnswers(left: Readonly<Record<string, string>>, right: Readonly<Record<string, string>>) {
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => left[key] === right[key]);
}

function sameNotes(left: readonly HeldNote[], right: readonly HeldNote[]) {
  if (left.length !== right.length) return false;
  const byId = new Map(right.map((note) => [note.id, note]));
  return left.every((note) => {
    const other = byId.get(note.id);
    return (
      other !== undefined &&
      note.page === other.page &&
      note.x === other.x &&
      note.y === other.y &&
      note.text === other.text &&
      note.size === other.size &&
      note.width === other.width &&
      note.height === other.height
    );
  });
}

/** Page undo is still unsaved when an earlier edit, or a later answer, remains. */
export function dirtyAfterPageUndo(
  restoredValues: Readonly<Record<string, string>>,
  previousValues: Readonly<Record<string, string>>,
  restoredNotes: readonly HeldNote[],
  previousNotes: readonly HeldNote[],
  previousDirty: boolean,
  earlierEdits: boolean,
) {
  if (earlierEdits || previousDirty) return true;
  return !sameAnswers(restoredValues, previousValues) || !sameNotes(restoredNotes, previousNotes);
}

/**
 * Ctrl/Cmd+Z undoes a page edit only from the main toolbar.
 * Shift is left for redo, which Quill does not do. Forms, presentation,
 * an open dialog, and a text control all keep the key.
 */
export function isPageUndo(input: {
  key: string;
  meta: boolean;
  shift: boolean;
  typing: boolean;
  forms: boolean;
  presenting: boolean;
  dialog: boolean;
}) {
  if (!input.meta || input.shift || input.typing || input.forms || input.presenting || input.dialog) return false;
  return input.key.toLowerCase() === "z";
}

/** A remove confirmation is stale once the document changes or the pages are gone. */
export function confirmStillApplies(epoch: number, currentEpoch: number, indices: readonly number[], pageCount: number) {
  if (epoch !== currentEpoch || pageCount < 1) return false;
  return indices.every((index) => index >= 0 && index < pageCount);
}

/** Wording follows how many pages will actually be removed, not only how many hold answers. */
export function removeConfirmCopy(selectedCount: number, answerLabel: string, answerCount: number) {
  const selectedMany = selectedCount > 1;
  const subject = answerCount > 1 ? `Pages ${answerLabel} have` : `Page ${answerLabel} has`;
  const dropping = selectedMany ? "Removing the selected pages drops those answers." : "Removing the page drops those answers.";
  const undone = selectedMany ? "Undo puts the pages and the answers back." : "Undo puts the page and the answers back.";
  return {
    title: selectedMany ? "Remove pages that have answers?" : "Remove a page that has answers?",
    body: `${subject} form answers or text boxes that are not in a saved copy. ${dropping} ${undone}`,
    keep: selectedMany ? "Keep the pages" : "Keep the page",
    remove: selectedMany ? "Remove the pages" : "Remove the page",
  };
}
