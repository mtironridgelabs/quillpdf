import { PDFDocument } from "pdf-lib";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { type FillFieldReport, type FillResult } from "./fill-report.ts";
import { NOTE_SIZE, fieldLabel, noteBox, radioIsOn, wantsChecked, wrapNote, type FieldKind, type StampField, type StampNote } from "./pdf-fill.ts";

const ink = "#1B2330";

type WidgetAnnot = {
  subtype?: string;
  id?: string;
  fieldName?: unknown;
  fieldType?: string;
  checkBox?: boolean;
  radioButton?: boolean;
  pushButton?: boolean;
  combo?: boolean;
  buttonValue?: unknown;
  rect?: number[];
};

function radioChoiceKey(name: string) {
  return `\0radio:${name}`;
}

function widgetKind(annot: WidgetAnnot): FieldKind | null {
  if (annot.pushButton) return null;
  if (annot.checkBox) return "checkbox";
  if (annot.radioButton) return "radio";
  if (annot.fieldType === "Tx") return "text";
  if (annot.fieldType === "Ch") return annot.combo ? "dropdown" : "optionlist";
  if (annot.fieldType === "Sig") return "unsupported";
  if (annot.fieldType) return "unsupported";
  return null;
}

export async function fieldsFromValues(pdf: PDFDocumentProxy, values: Record<string, string>): Promise<StampField[]> {
  const out: StampField[] = [];
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const annots = await page.getAnnotations();
    for (const annot of annots as WidgetAnnot[]) {
      if (annot.subtype !== "Widget") continue;
      const id = String(annot.id ?? "");
      const kind = widgetKind(annot);
      if (!kind) continue;
      const name = typeof annot.fieldName === "string" ? annot.fieldName : "";
      const chosen = kind === "radio" ? values[radioChoiceKey(name)] : undefined;
      if (!(id in values) && chosen === undefined) continue;
      const rect = annot.rect ?? [];
      const exportValue = typeof annot.buttonValue === "string" ? annot.buttonValue : "";
      const value =
        chosen !== undefined ? (exportValue && exportValue === chosen ? chosen : "Off") : (values[id] ?? "");
      out.push({
        name,
        kind,
        value,
        page: number,
        rect: [rect[0] ?? 0, rect[1] ?? 0, rect[2] ?? 0, rect[3] ?? 0],
      });
    }
  }
  return out;
}

export type AnswerCanvas = {
  fillStyle: string | CanvasGradient | CanvasPattern;
  font: string;
  textBaseline: CanvasTextBaseline;
  textAlign: CanvasTextAlign;
  save(): void;
  restore(): void;
  beginPath(): void;
  rect(x: number, y: number, width: number, height: number): void;
  clip(): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  fillText(text: string, x: number, y: number): void;
  measureText(text: string): { width: number };
};

export type AnswerViewport = {
  convertToViewportRectangle(rect: number[]): number[];
  convertToViewportPoint(x: number, y: number): number[];
};

const PAINTABLE = new Set<FieldKind>(["text", "checkbox", "radio", "dropdown", "optionlist"]);

function blankValue(field: StampField) {
  if (field.kind === "radio") return !radioIsOn(field.value);
  if (field.kind === "checkbox") return !wantsChecked(field.value);
  return !field.value;
}

function paintField(context: AnswerCanvas, viewport: AnswerViewport, field: StampField): FillFieldReport {
  const name = fieldLabel(field.name);
  if (!PAINTABLE.has(field.kind)) return { name, status: "skipped", detail: "this field type isn't supported" };
  if (!field.rect || field.rect.length < 4) return { name, status: "skipped", detail: "this field has no position" };
  const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(field.rect);
  const left = Math.min(x1 ?? 0, x2 ?? 0);
  const top = Math.min(y1 ?? 0, y2 ?? 0);
  const width = Math.abs((x2 ?? 0) - (x1 ?? 0));
  const height = Math.abs((y2 ?? 0) - (y1 ?? 0));
  context.save();
  context.beginPath();
  context.rect(left, top, width, height);
  context.clip();
  context.fillStyle = "#ffffff";
  context.fillRect(left, top, width, height);
  context.fillStyle = ink;
  if (!blankValue(field)) {
    if (field.kind === "checkbox" || field.kind === "radio") {
      context.font = `${Math.max(8, height * 0.9)}px Helvetica, Arial, sans-serif`;
      context.textAlign = "center";
      context.fillText(field.kind === "radio" ? "●" : "✓", left + width / 2, top + height / 2);
    } else {
      const fontSize = Math.min(height * 0.72, NOTE_SIZE * 2);
      context.font = `${fontSize}px Helvetica, Arial, sans-serif`;
      context.textAlign = "left";
      context.fillText(field.value, left + 1, top + height / 2);
    }
  }
  context.restore();
  return { name, status: "written" };
}

/** Cover each answer. A cleared field is painted white so the old appearance does not remain. */
export function paintAnswers(
  context: AnswerCanvas,
  viewport: AnswerViewport,
  pageNumber: number,
  fields: StampField[],
  notes: StampNote[],
): FillFieldReport[] {
  const reports: FillFieldReport[] = [];
  for (const field of fields) {
    if (field.page !== pageNumber) continue;
    reports.push(paintField(context, viewport, field));
  }

  context.textBaseline = "top";
  context.textAlign = "left";
  context.fillStyle = ink;
  for (const note of notes) {
    if (note.page !== pageNumber || !note.text) continue;
    const [vx, vy] = viewport.convertToViewportPoint(note.x, note.y);
    const { width, height } = noteBox(note);
    const fontSize = note.size * 2;
    context.font = `${fontSize}px Helvetica, Arial, sans-serif`;
    const leading = fontSize * 1.25;
    const max = Math.max(1, Math.floor((height * 2) / leading));
    const lines = wrapNote(note.text, width * 2, (line) => context.measureText(line).width);
    lines.slice(0, max).forEach((line, index) => {
      if (line) context.fillText(line, vx ?? 0, (vy ?? 0) + index * leading);
    });
  }
  return reports;
}

/** Used when the original file cannot be rewritten. Draws the page, then the answers, into a new PDF. */
export async function rasterStamp(pdf: PDFDocumentProxy, fields: StampField[], notes: StampNote[]): Promise<FillResult> {
  const out = await PDFDocument.create();
  const reports: FillFieldReport[] = [];
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Quill couldn't draw that page.");
    await page.render({ canvasContext: context, viewport }).promise;
    context.fillStyle = ink;
    context.textBaseline = "middle";
    reports.push(...paintAnswers(context, viewport, number, fields, notes));
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("Quill couldn't draw that page."))), "image/png");
    });
    const image = await out.embedPng(new Uint8Array(await blob.arrayBuffer()));
    const sheet = out.addPage([base.width, base.height]);
    sheet.drawImage(image, { x: 0, y: 0, width: base.width, height: base.height });
  }
  for (const field of fields) {
    if (field.page < 1 || field.page > pdf.numPages) {
      reports.push({ name: fieldLabel(field.name), status: "skipped", detail: "this field isn't on a page in this file" });
    }
  }
  return { bytes: await out.save(), report: { fields: reports } };
}
