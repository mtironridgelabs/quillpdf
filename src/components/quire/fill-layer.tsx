import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { NOTE_HEIGHT, NOTE_SIZE, noteBox } from "@/lib/pdf-fill";

export type PageNote = { id: string; page: number; x: number; y: number; text: string; width?: number; height?: number };

type FieldOption = { exportValue: string; displayValue: string };

type Widget = {
  id: string;
  name: string;
  kind: "text" | "checkbox" | "radio" | "dropdown" | "optionlist";
  value: string;
  exportValue: string;
  options: FieldOption[];
  left: number;
  top: number;
  width: number;
  height: number;
};

export function FillLayer({
  pdf,
  pageNumber,
  scale,
  values,
  notes,
  editing,
  placing,
  focusId,
  onValue,
  onPlace,
  onNoteText,
  onNoteMove,
  onNoteResize,
  onNoteRemove,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  values: Record<string, string>;
  notes: PageNote[];
  editing: boolean;
  placing: boolean;
  focusId: string;
  onValue: (id: string, value: string) => void;
  onPlace: (page: number, x: number, y: number) => void;
  onNoteText: (id: string, text: string) => void;
  onNoteMove: (id: string, x: number, y: number) => void;
  onNoteResize: (id: string, width: number, height: number) => void;
  onNoteRemove: (id: string) => void;
}) {
  const [widgets, setWidgets] = useState<Widget[]>([]);
  const [points, setPoints] = useState<Record<string, { left: number; top: number }>>({});
  const placed = notes
    .filter((note) => note.page === pageNumber)
    .map((note) => ({ id: note.id, x: note.x, y: note.y }));
  const placedKey = placed.map((note) => `${note.id}:${note.x}:${note.y}`).join("\n");
  const placedRef = useRef(placed);
  placedRef.current = placed;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale });
      const annots = await page.getAnnotations();
      if (cancelled) return;
      const next: Widget[] = [];
      for (const annot of annots) {
        if (annot.subtype !== "Widget" || annot.pushButton) continue;
        const kind = annot.checkBox
          ? "checkbox"
          : annot.radioButton
            ? "radio"
            : annot.fieldType === "Tx"
              ? "text"
              : annot.fieldType === "Ch"
                ? annot.combo
                  ? "dropdown"
                  : "optionlist"
                : null;
        if (!kind || !annot.rect) continue;
        const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(annot.rect);
        const options = Array.isArray(annot.options)
          ? annot.options
              .filter((option: { exportValue?: unknown }) => option && typeof option.exportValue === "string")
              .map((option: { exportValue?: unknown; displayValue?: unknown }) => ({
                exportValue: String(option.exportValue),
                displayValue: String(option.displayValue ?? option.exportValue),
              }))
          : [];
        const rawValue = Array.isArray(annot.fieldValue) ? annot.fieldValue[0] : annot.fieldValue;
        next.push({
          id: String(annot.id ?? ""),
          name: typeof annot.fieldName === "string" ? annot.fieldName : "",
          kind,
          value: rawValue == null ? "" : String(rawValue),
          exportValue: String(annot.buttonValue ?? annot.exportValue ?? "Yes"),
          options,
          left: Math.min(x1, x2),
          top: Math.min(y1, y2),
          width: Math.max(8, Math.abs(x2 - x1)),
          height: Math.max(8, Math.abs(y2 - y1)),
        });
      }
      setWidgets(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [pageNumber, pdf, scale]);

  useEffect(() => {
    let cancelled = false;
    const current = placedRef.current;
    void (async () => {
      if (current.length === 0) {
        if (!cancelled) setPoints({});
        return;
      }
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale });
      if (cancelled) return;
      const located: Record<string, { left: number; top: number }> = {};
      for (const note of current) {
        const [left, top] = viewport.convertToViewportPoint(note.x, note.y);
        located[note.id] = { left, top };
      }
      setPoints(located);
    })();
    return () => {
      cancelled = true;
    };
  }, [placedKey, pageNumber, pdf, scale]);

  return (
    <div
      className="q-fill"
      data-editing={editing ? "true" : "false"}
      data-place={(editing && placing) || undefined}
      onPointerDown={(event) => {
        if (!editing || !placing) return;
        const target = event.target as HTMLElement;
        if (target.closest(".q-field, .q-note")) return;
        const rect = event.currentTarget.getBoundingClientRect();
        void (async () => {
          const page = await pdf.getPage(pageNumber);
          const viewport = page.getViewport({ scale });
          const [x, y] = viewport.convertToPdfPoint(event.clientX - rect.left, event.clientY - rect.top);
          onPlace(pageNumber, x, y);
        })();
      }}
    >
      {widgets.map((widget) => {
        const radioChoice = widget.kind === "radio" ? values[`\0radio:${widget.name}`] : undefined;
        const value =
          radioChoice !== undefined
            ? radioChoice === widget.exportValue
              ? widget.exportValue
              : "Off"
            : (values[widget.id] ?? widget.value);
        const fontSize = Math.min(widget.height * 0.72, NOTE_SIZE * scale);
        if (widget.kind === "checkbox" || widget.kind === "radio") {
          const on = widget.kind === "radio" ? Boolean(value) && value === widget.exportValue : Boolean(value) && value !== "Off";
          const mark = widget.kind === "radio" ? "●" : "✓";
          const choose = () => {
            if (widget.kind === "checkbox") {
              onValue(widget.id, on ? "Off" : "Yes");
              return;
            }
            for (const sibling of widgets) {
              if (sibling.kind !== "radio" || sibling.name !== widget.name) continue;
              onValue(sibling.id, sibling.id === widget.id ? sibling.exportValue : "Off");
            }
            onValue(`\0radio:${widget.name}`, widget.exportValue);
          };
          if (!editing) {
            return (
              <div
                key={widget.id}
                className="q-field q-check"
                data-on={on || undefined}
                style={{ left: widget.left, top: widget.top, width: widget.width, height: widget.height }}
                aria-hidden="true"
              >
                {on ? mark : ""}
              </div>
            );
          }
          return (
            <button
              key={widget.id}
              type="button"
              className="q-field q-check"
              data-on={on || undefined}
              style={{ left: widget.left, top: widget.top, width: widget.width, height: widget.height }}
              aria-pressed={on}
              aria-label={widget.kind === "radio" ? widget.name || "Radio" : "Checkbox"}
              onClick={choose}
            >
              {on ? mark : ""}
            </button>
          );
        }
        if (widget.kind === "dropdown" || widget.kind === "optionlist") {
          const known = widget.options.some((option) => option.exportValue === value);
          const options = value && !known ? [{ exportValue: value, displayValue: value }, ...widget.options] : widget.options;
          const label = options.find((option) => option.exportValue === value)?.displayValue ?? value;
          if (!editing) {
            return (
              <div
                key={widget.id}
                className="q-field"
                style={{ left: widget.left, top: widget.top, width: widget.width, height: widget.height, fontSize }}
                aria-hidden="true"
              >
                {label}
              </div>
            );
          }
          return (
            <select
              key={widget.id}
              className="q-field"
              style={{ left: widget.left, top: widget.top, width: widget.width, height: widget.height, fontSize }}
              value={value}
              aria-label={widget.name || "Dropdown"}
              onChange={(event) => onValue(widget.id, event.target.value)}
            >
              <option value=""> </option>
              {options.map((option) => (
                <option key={option.exportValue} value={option.exportValue}>
                  {option.displayValue}
                </option>
              ))}
            </select>
          );
        }
        return (
          <input
            key={widget.id}
            className="q-field"
            style={{ left: widget.left, top: widget.top, width: widget.width, height: widget.height, fontSize }}
            value={value}
            readOnly={!editing}
            tabIndex={editing ? 0 : -1}
            aria-label="Form field"
            onChange={(event) => onValue(widget.id, event.target.value)}
          />
        );
      })}
      {notes
        .filter((note) => note.page === pageNumber)
        .map((note) => {
          const point = points[note.id];
          if (!point) return null;
          const box = noteBox({ ...note, size: NOTE_SIZE, text: note.text });
          return (
            <div
              key={note.id}
              className="q-note"
              style={{ left: point.left, top: point.top, width: box.width * scale, height: box.height * scale }}
            >
              <button
                type="button"
                className="q-note-move"
                aria-label="Move text box"
                hidden={!editing}
                onPointerDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const startX = event.clientX;
                  const startY = event.clientY;
                  const origin = { x: note.x, y: note.y };
                  const move = (ev: PointerEvent) => {
                    onNoteMove(note.id, origin.x + (ev.clientX - startX) / scale, origin.y - (ev.clientY - startY) / scale);
                  };
                  const up = () => {
                    window.removeEventListener("pointermove", move);
                    window.removeEventListener("pointerup", up);
                  };
                  window.addEventListener("pointermove", move);
                  window.addEventListener("pointerup", up);
                }}
              />
              <textarea
                id={`q-note-${note.id}`}
                autoFocus={editing && focusId === note.id}
                style={{ fontSize: NOTE_SIZE * scale }}
                value={note.text}
                readOnly={!editing}
                aria-label="Text box"
                rows={1}
                onChange={(event) => onNoteText(note.id, event.target.value)}
              />
              <button type="button" className="q-note-x" aria-label="Remove text box" hidden={!editing} onClick={() => onNoteRemove(note.id)}>
                ×
              </button>
              <button
                type="button"
                className="q-note-resize"
                aria-label="Stretch text box"
                hidden={!editing}
                onPointerDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const startX = event.clientX;
                  const startY = event.clientY;
                  const origin = box;
                  const move = (ev: PointerEvent) => {
                    onNoteResize(
                      note.id,
                      Math.max(80, origin.width + (ev.clientX - startX) / scale),
                      Math.max(NOTE_HEIGHT, origin.height + (ev.clientY - startY) / scale),
                    );
                  };
                  const up = () => {
                    window.removeEventListener("pointermove", move);
                    window.removeEventListener("pointerup", up);
                  };
                  window.addEventListener("pointermove", move);
                  window.addEventListener("pointerup", up);
                }}
              />
            </div>
          );
        })}
    </div>
  );
}
