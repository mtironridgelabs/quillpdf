import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, PageViewport } from "pdfjs-dist";
import {
  clampScreenBox,
  normalizeScreenBox,
  resizeScreenBox,
  type CropBox,
  type CropHandle,
  type ScreenBox,
} from "@/lib/crop-box";

const HANDLES: { id: CropHandle; cursor: string; style: { left: string; top: string } }[] = [
  { id: "nw", cursor: "nwse-resize", style: { left: "0", top: "0" } },
  { id: "n", cursor: "ns-resize", style: { left: "50%", top: "0" } },
  { id: "ne", cursor: "nesw-resize", style: { left: "100%", top: "0" } },
  { id: "e", cursor: "ew-resize", style: { left: "100%", top: "50%" } },
  { id: "se", cursor: "nwse-resize", style: { left: "100%", top: "100%" } },
  { id: "s", cursor: "ns-resize", style: { left: "50%", top: "100%" } },
  { id: "sw", cursor: "nesw-resize", style: { left: "0", top: "100%" } },
  { id: "w", cursor: "ew-resize", style: { left: "0", top: "50%" } },
];

type Drag = {
  handle: CropHandle | "new";
  x: number;
  y: number;
  origin: ScreenBox | null;
  bounds: ScreenBox;
};

export function CropLayer({
  pdf,
  pageNumber,
  scale,
  box,
  onBox,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  box: CropBox | null;
  onBox: (box: CropBox | null) => void;
}) {
  const viewportRef = useRef<PageViewport | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [screen, setScreen] = useState<ScreenBox | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const page = await pdf.getPage(pageNumber);
      if (cancelled) return;
      const viewport = page.getViewport({ scale });
      viewportRef.current = viewport;
      setScreen(box ? pdfToScreen(viewport, box) : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [box, pageNumber, pdf, scale]);

  const pointOf = (event: { clientX: number; clientY: number; currentTarget: HTMLDivElement }) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  return (
    <div
      className="q-crop"
      onPointerDown={(event) => {
        const viewport = viewportRef.current;
        if (!viewport || event.button !== 0 || event.altKey) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        const point = pointOf(event);
        const bounds = { left: 0, top: 0, width: viewport.width, height: viewport.height };
        dragRef.current = {
          handle: screen ? hitHandle(point, screen) : "new",
          x: point.x,
          y: point.y,
          origin: screen,
          bounds,
        };
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        const viewport = viewportRef.current;
        if (!drag || !viewport) return;
        const point = pointOf(event);
        const next =
          drag.handle === "new"
            ? clampScreenBox(normalizeScreenBox(drag.x, drag.y, point.x, point.y), drag.bounds)
            : drag.origin
              ? resizeScreenBox(
                  drag.origin,
                  drag.handle,
                  point.x - drag.x,
                  point.y - drag.y,
                  drag.bounds,
                )
              : null;
        if (!next) return;
        onBox(screenToPdf(viewport, next));
      }}
      onPointerUp={(event) => {
        const drag = dragRef.current;
        dragRef.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        if (!drag || drag.handle !== "new") return;
        const viewport = viewportRef.current;
        if (!viewport || !box) return;
        const drawn = pdfToScreen(viewport, box);
        if (drawn.width < 8 || drawn.height < 8) onBox(null);
      }}
    >
      {screen ? (
        <div
          className="q-crop-box"
          style={{ left: screen.left, top: screen.top, width: screen.width, height: screen.height }}
        >
          {HANDLES.map((handle) => (
            <span
              key={handle.id}
              className="q-crop-handle"
              style={{ ...handle.style, cursor: handle.cursor }}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function pdfToScreen(viewport: PageViewport, box: CropBox): ScreenBox {
  const [x1, y1] = viewport.convertToViewportPoint(box.x, box.y);
  const [x2, y2] = viewport.convertToViewportPoint(box.x + box.width, box.y + box.height);
  return normalizeScreenBox(x1 ?? 0, y1 ?? 0, x2 ?? 0, y2 ?? 0);
}

function screenToPdf(viewport: PageViewport, box: ScreenBox): CropBox {
  const [x1, y1] = viewport.convertToPdfPoint(box.left, box.top);
  const [x2, y2] = viewport.convertToPdfPoint(box.left + box.width, box.top + box.height);
  const x = Math.min(x1 ?? 0, x2 ?? 0);
  const y = Math.min(y1 ?? 0, y2 ?? 0);
  return { x, y, width: Math.abs((x2 ?? 0) - (x1 ?? 0)), height: Math.abs((y2 ?? 0) - (y1 ?? 0)) };
}

function hitHandle(point: { x: number; y: number }, box: ScreenBox): CropHandle | "new" {
  const pad = 8;
  const right = box.left + box.width;
  const bottom = box.top + box.height;
  const near = (x: number, y: number) =>
    Math.abs(point.x - x) <= pad && Math.abs(point.y - y) <= pad;
  if (near(box.left, box.top)) return "nw";
  if (near(right, box.top)) return "ne";
  if (near(box.left, bottom)) return "sw";
  if (near(right, bottom)) return "se";
  if (Math.abs(point.y - box.top) <= pad && point.x >= box.left - pad && point.x <= right + pad)
    return "n";
  if (Math.abs(point.y - bottom) <= pad && point.x >= box.left - pad && point.x <= right + pad)
    return "s";
  if (Math.abs(point.x - box.left) <= pad && point.y >= box.top - pad && point.y <= bottom + pad)
    return "w";
  if (Math.abs(point.x - right) <= pad && point.y >= box.top - pad && point.y <= bottom + pad)
    return "e";
  if (point.x >= box.left && point.x <= right && point.y >= box.top && point.y <= bottom)
    return "move";
  return "new";
}
