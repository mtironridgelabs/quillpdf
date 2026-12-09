import { useEffect, useRef, useState } from "react";
import { Columns2 } from "lucide-react";
import type { Box } from "@/lib/column-select";

/**
 * Own toolbar group, so a later Crop button can sit beside this without sharing its markup.
 */
export function ColumnSelectButton({
  pressed,
  onToggle,
}: {
  pressed: boolean;
  onToggle: () => void;
}) {
  return (
    <span className="q-group">
      <button
        type="button"
        className="q-btn"
        aria-pressed={pressed}
        data-on={pressed || undefined}
        title="Column select. Drag a box on this page, or hold Alt and drag. Copies cells to the clipboard."
        onClick={onToggle}
      >
        <Columns2 size={18} strokeWidth={1.75} />
        Column
      </button>
    </span>
  );
}

export type ColumnDrag = {
  armed: boolean;
  onSelect: (page: number, box: Box) => void;
  onDisarm: () => void;
};

type Draft = { left: number; top: number; width: number; height: number };

type Drag = {
  pointerId: number;
  page: number;
  sheet: HTMLElement;
  originX: number;
  originY: number;
};

/**
 * Box select for one page. Alt+drag works while plain drag still selects text.
 * The toolbar toggle makes every drag on the page a box.
 */
export function ColumnSelectLayer({ armed, onSelect, onDisarm }: ColumnDrag) {
  const host = useRef<HTMLDivElement>(null);
  const onSelectRef = useRef(onSelect);
  const onDisarmRef = useRef(onDisarm);
  const armedRef = useRef(armed);
  const drag = useRef<Drag | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  onSelectRef.current = onSelect;
  onDisarmRef.current = onDisarm;
  armedRef.current = armed;

  useEffect(() => {
    const stage = host.current?.closest(".q-stage");
    if (!stage) return;
    if (armed) stage.setAttribute("data-column", "true");
    else stage.removeAttribute("data-column");
    return () => stage.removeAttribute("data-column");
  }, [armed]);

  useEffect(() => {
    const layer = host.current;
    const stage = layer?.closest(".q-stage");
    if (!layer || !(stage instanceof HTMLElement)) return;

    const rubberBand = (
      sheet: HTMLElement,
      x: number,
      y: number,
      originX: number,
      originY: number,
    ) => {
      const layerBox = layer.getBoundingClientRect();
      const sheetBox = sheet.getBoundingClientRect();
      const left = Math.min(originX, x);
      const top = Math.min(originY, y);
      const right = Math.max(originX, x);
      const bottom = Math.max(originY, y);
      setDraft({
        left: sheetBox.left - layerBox.left + left,
        top: sheetBox.top - layerBox.top + top,
        width: right - left,
        height: bottom - top,
      });
      return { left, top, right, bottom };
    };

    const onDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      if (!armedRef.current && (!event.altKey || event.ctrlKey || event.metaKey)) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest("button, a, input, textarea, select, label")) return;
      const sheet = target.closest(".q-sheet");
      if (!(sheet instanceof HTMLElement) || !stage.contains(sheet)) return;
      const page = Number(sheet.dataset.page);
      if (!Number.isInteger(page) || page < 1) return;
      event.preventDefault();
      event.stopPropagation();
      stage.setAttribute("data-column-drag", "true");
      const point = localPoint(sheet, event);
      drag.current = {
        pointerId: event.pointerId,
        page,
        sheet,
        originX: point.x,
        originY: point.y,
      };
      rubberBand(sheet, point.x, point.y, point.x, point.y);
    };

    const onMove = (event: PointerEvent) => {
      const state = drag.current;
      if (!state || event.pointerId !== state.pointerId) return;
      event.preventDefault();
      const point = localPoint(state.sheet, event);
      rubberBand(state.sheet, point.x, point.y, state.originX, state.originY);
    };

    const finish = (event: PointerEvent, commit: boolean) => {
      const state = drag.current;
      if (!state || event.pointerId !== state.pointerId) return;
      drag.current = null;
      stage.removeAttribute("data-column-drag");
      setDraft(null);
      if (!commit || !state.sheet.isConnected) return;
      const point = localPoint(state.sheet, event);
      const local = {
        left: Math.min(state.originX, point.x),
        top: Math.min(state.originY, point.y),
        right: Math.max(state.originX, point.x),
        bottom: Math.max(state.originY, point.y),
      };
      if (local.right - local.left < 4 || local.bottom - local.top < 4) return;
      const pointWidth = Number(state.sheet.dataset.pointWidth);
      const pointHeight = Number(state.sheet.dataset.pointHeight);
      const rect = state.sheet.getBoundingClientRect();
      if (!(pointWidth > 0) || !(pointHeight > 0) || rect.width < 1 || rect.height < 1) return;
      onSelectRef.current(state.page, {
        left: (local.left / rect.width) * pointWidth,
        right: (local.right / rect.width) * pointWidth,
        top: (local.top / rect.height) * pointHeight,
        bottom: (local.bottom / rect.height) * pointHeight,
      });
    };

    const onUp = (event: PointerEvent) => finish(event, true);
    const onCancel = (event: PointerEvent) => finish(event, false);
    const onSelectStart = (event: Event) => {
      if (drag.current || armedRef.current) event.preventDefault();
    };

    stage.addEventListener("pointerdown", onDown, true);
    stage.addEventListener("selectstart", onSelectStart);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      drag.current = null;
      stage.removeAttribute("data-column-drag");
      stage.removeEventListener("pointerdown", onDown, true);
      stage.removeEventListener("selectstart", onSelectStart);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (!armedRef.current && !drag.current) return;
      if (document.querySelector(".q-overlay")) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      event.preventDefault();
      drag.current = null;
      setDraft(null);
      host.current?.closest(".q-stage")?.removeAttribute("data-column-drag");
      if (armedRef.current) onDisarmRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div ref={host} className="q-column-layer">
      {draft && (draft.width > 0 || draft.height > 0) ? (
        <div
          className="q-column-box"
          aria-hidden="true"
          style={{ left: draft.left, top: draft.top, width: draft.width, height: draft.height }}
        />
      ) : null}
    </div>
  );
}

function localPoint(sheet: HTMLElement, event: { clientX: number; clientY: number }) {
  const rect = sheet.getBoundingClientRect();
  return {
    x: Math.min(rect.width, Math.max(0, event.clientX - rect.left)),
    y: Math.min(rect.height, Math.max(0, event.clientY - rect.top)),
  };
}
