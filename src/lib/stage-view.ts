export type ViewBox = { w: number; h: number };
export type ScrollPos = { top: number; left: number };

/**
 * A hidden tab reports 0×0. Keep the last real size so pages do not collapse
 * to the minimum scale.
 */
export function nextViewBox(current: ViewBox, observed: ViewBox): ViewBox {
  if (observed.w < 1 || observed.h < 1) return current;
  return { w: observed.w, h: observed.h };
}

/** Ignore scroll events from a hidden pane so they cannot wipe the saved position. */
export function rememberScroll(memory: ScrollPos, box: ViewBox, next: ScrollPos): ScrollPos {
  if (box.w < 1 || box.h < 1) return memory;
  return { top: next.top, left: next.left };
}

/** A hidden pane's intersection spy must not change the page the reader is on. */
export function pageAfterSpy(current: number, observed: number | null, box: ViewBox): number {
  if (box.w < 1 || box.h < 1) return current;
  if (observed == null || observed < 1) return current;
  return observed;
}

/**
 * Scale for one page. A 0×0 viewport returns `zoom` unchanged instead of the
 * 0.25 floor, which is what a hidden tab used to clamp every page to.
 */
export function pageScale(
  box: ViewBox,
  size: ViewBox,
  mode: "fit-page" | "fit-width",
  zoom: number,
): number {
  if (box.w < 1 || box.h < 1 || size.w < 1 || size.h < 1) return zoom;
  const pad = box.w < 640 ? 16 : 48;
  const fitted =
    mode === "fit-page"
      ? Math.min((box.w - pad) / size.w, (box.h - pad) / size.h)
      : (box.w - pad) / size.w;
  return Math.min(4, Math.max(0.25, fitted * zoom));
}
