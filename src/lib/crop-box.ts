/**
 * Crop rectangle math. Screen boxes use a top-left origin, y down.
 * PDF boxes use the page user space, y up.
 */

export type CropBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ScreenBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type CropHandle = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se" | "move";

const MIN_SCREEN = 8;

export function normalizeScreenBox(x0: number, y0: number, x1: number, y1: number): ScreenBox {
  const left = Math.min(x0, x1);
  const top = Math.min(y0, y1);
  return { left, top, width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
}

export function clampScreenBox(box: ScreenBox, bounds: ScreenBox): ScreenBox {
  let { left, top, width, height } = box;
  width = Math.min(Math.max(0, width), bounds.width);
  height = Math.min(Math.max(0, height), bounds.height);
  left = Math.min(Math.max(bounds.left, left), bounds.left + bounds.width - width);
  top = Math.min(Math.max(bounds.top, top), bounds.top + bounds.height - height);
  return { left, top, width, height };
}

/** Resize or move a box. `dx` and `dy` are screen pixels, y down. */
export function resizeScreenBox(
  box: ScreenBox,
  handle: CropHandle,
  dx: number,
  dy: number,
  bounds: ScreenBox,
  min = MIN_SCREEN,
): ScreenBox {
  if (handle === "move") {
    return clampScreenBox({ ...box, left: box.left + dx, top: box.top + dy }, bounds);
  }
  let left = box.left;
  let top = box.top;
  let right = box.left + box.width;
  let bottom = box.top + box.height;
  if (handle.includes("w")) left += dx;
  if (handle.includes("e")) right += dx;
  if (handle.includes("n")) top += dy;
  if (handle.includes("s")) bottom += dy;
  if (right - left < min) {
    if (handle.includes("w")) left = right - min;
    else right = left + min;
  }
  if (bottom - top < min) {
    if (handle.includes("n")) top = bottom - min;
    else bottom = top + min;
  }
  return clampScreenBox(normalizeScreenBox(left, top, right, bottom), bounds);
}

export function screenBoxesIntersect(a: ScreenBox, b: ScreenBox): boolean {
  return (
    a.left < b.left + b.width &&
    a.left + a.width > b.left &&
    a.top < b.top + b.height &&
    a.top + a.height > b.top
  );
}

export function boxesIntersect(a: CropBox, b: CropBox, slack = 0.01): boolean {
  return (
    a.x < b.x + b.width + slack &&
    a.x + a.width > b.x - slack &&
    a.y < b.y + b.height + slack &&
    a.y + a.height > b.y - slack
  );
}

/** The crop rectangle sits fully on the page, within `slack` points. */
export function pageHoldsBox(
  page: { x: number; y: number; width: number; height: number },
  box: CropBox,
  slack = 0.75,
): boolean {
  return (
    box.width > slack &&
    box.height > slack &&
    box.width <= page.width + slack &&
    box.height <= page.height + slack &&
    box.x >= page.x - slack &&
    box.y >= page.y - slack &&
    box.x + box.width <= page.x + page.width + slack &&
    box.y + box.height <= page.y + page.height + slack
  );
}

export function pageIsSmallerThanBox(
  page: { width: number; height: number },
  box: CropBox,
  slack = 0.75,
): boolean {
  return page.width + slack < box.width || page.height + slack < box.height;
}

/** Enter applies a crop. Escape cancels it. Typing keeps Enter for the control. */
export function cropKeyAction(input: {
  key: string;
  typing: boolean;
  cropping: boolean;
}): "apply" | "cancel" | null {
  if (!input.cropping) return null;
  if (input.key === "Escape") return "cancel";
  if (input.key === "Enter" && !input.typing) return "apply";
  return null;
}

/** A text box is kept when its page is not cropped, or the box still meets the crop. */
export function keepCropNote(
  note: { page: number; x: number; y: number; width?: number; height?: number },
  box: CropBox,
  targets: readonly number[],
  skipped: readonly number[],
): boolean {
  if (!targets.includes(note.page - 1) || skipped.includes(note.page)) return true;
  const width = note.width ?? 180;
  const height = note.height ?? 15;
  return boxesIntersect({ x: note.x, y: note.y - height, width, height }, box);
}
