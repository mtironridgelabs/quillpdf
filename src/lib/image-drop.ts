/** Page size for a batch of dropped images. `match` is only offered when inserting. */
export type ImagePageChoice = "letter" | "image" | "match";

export type DropBox = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};

export type ImageDropTarget = { kind: "create" } | { kind: "insert"; index: number };

/**
 * A remembered choice skips the prompt when it applies.
 * Matching the open pages does not apply to a new PDF, so that drop still asks.
 */
export function choiceForDrop(
  remembered: ImagePageChoice | null,
  inserting: boolean,
): ImagePageChoice | null {
  if (remembered === "letter" || remembered === "image") return remembered;
  if (remembered === "match" && inserting) return remembered;
  return null;
}

/** Tauri reports a drop in physical pixels. Hit testing uses CSS pixels. */
export function dropClientPoint(
  position: { x: number; y: number } | null | undefined,
  scale: number,
): { x: number; y: number } | null {
  if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
  const factor = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return { x: position.x / factor, y: position.y / factor };
}

/**
 * A point inside the thumbnail sidebar inserts at the line under the cursor.
 * Anywhere else starts a new PDF. `index` is the page the new pages go in front of.
 */
export function imageDropTarget(
  point: { x: number; y: number },
  sidebar: DropBox | null,
  thumbs: readonly DropBox[],
): ImageDropTarget {
  if (!sidebar || !inside(sidebar, point)) return { kind: "create" };
  for (let index = 0; index < thumbs.length; index++) {
    const thumb = thumbs[index];
    if (!thumb) continue;
    const mid = (thumb.top + thumb.bottom) / 2;
    if (point.y < mid) return { kind: "insert", index };
  }
  return { kind: "insert", index: thumbs.length };
}

function inside(box: DropBox, point: { x: number; y: number }): boolean {
  return (
    point.x >= box.left &&
    point.x <= box.right &&
    point.y >= box.top &&
    point.y <= box.bottom
  );
}

/** The visible sidebar of the active tab, if the pointer is over it. */
export function measureImageDrop(point: { x: number; y: number }, root: ParentNode): ImageDropTarget {
  const side = root.querySelector(".quire-pane:not([hidden]) .q-side");
  if (!(side instanceof Element)) return { kind: "create" };
  const box = side.getBoundingClientRect();
  const thumbs = [...side.querySelectorAll(".q-thumb")].flatMap((thumb) => {
    if (!(thumb instanceof Element)) return [];
    const rect = thumb.getBoundingClientRect();
    return [{ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }];
  });
  return imageDropTarget(
    point,
    { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
    thumbs,
  );
}

/** 0-based page whose size a "match the existing pages" insert copies. */
export function referencePageIndex(beforeIndex: number, pageCount: number): number {
  if (pageCount <= 0) return 0;
  const index = Math.trunc(beforeIndex);
  if (!Number.isFinite(index) || index <= 0) return 0;
  if (index >= pageCount) return pageCount - 1;
  return index;
}

export function untitledPdfName(names: readonly string[]): string {
  const taken = new Set(names.map((name) => name.trim().toLowerCase()));
  if (!taken.has("untitled.pdf")) return "Untitled.pdf";
  let n = 2;
  while (taken.has(`untitled ${n}.pdf`)) n += 1;
  return `Untitled ${n}.pdf`;
}
