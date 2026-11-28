import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFForm, type PDFRadioGroup } from "pdf-lib";
import { type FillFieldReport, type FillReport, type FillResult } from "./fill-report.ts";

export const NOTE_SIZE = 11;
export const NOTE_WIDTH = 180;
export const NOTE_HEIGHT = NOTE_SIZE * 1.35;

export type FieldKind = "text" | "checkbox" | "radio" | "dropdown" | "optionlist" | "unsupported";

export type StampField = {
  name: string;
  kind: FieldKind;
  value: string;
  page: number;
  rect: number[];
};

export type StampNote = {
  page: number;
  x: number;
  y: number;
  text: string;
  size: number;
  width?: number;
  height?: number;
};

export function noteBox(note: StampNote) {
  return { width: note.width ?? NOTE_WIDTH, height: note.height ?? NOTE_HEIGHT };
}

export function wrapNote(text: string, maxWidth: number, widthOf: (line: string) => number) {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (!paragraph) {
      lines.push("");
      continue;
    }
    let line = "";
    for (const word of paragraph.split(/\s+/)) {
      if (!word) continue;
      const trial = line ? `${line} ${word}` : word;
      if (widthOf(trial) <= maxWidth) {
        line = trial;
        continue;
      }
      if (line) lines.push(line);
      if (widthOf(word) <= maxWidth) {
        line = word;
        continue;
      }
      let chunk = "";
      for (const character of word) {
        if (widthOf(chunk + character) <= maxWidth) chunk += character;
        else {
          if (chunk) lines.push(chunk);
          chunk = character;
        }
      }
      line = chunk;
    }
    lines.push(line);
  }
  return lines;
}

const ink = rgb(27 / 255, 35 / 255, 48 / 255);

const NEWLINE = new Set(["\n", "\r", "\f", "\u000B", "\t"]);

type FieldGroup = {
  name: string;
  kind: FieldKind;
  widgets: StampField[];
};

export function fieldLabel(name: string) {
  const trimmed = name.trim();
  return trimmed || "Unnamed field";
}

export function wantsChecked(value: string) {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== "off" && trimmed !== "0";
}

/** Keep characters the page font can draw. Newlines stay, because the field layout handles them. */
export function drawableText(font: PDFFont, text: string) {
  let visible = "";
  let dropped = "";
  for (const character of text) {
    if (NEWLINE.has(character)) {
      visible += character;
      continue;
    }
    try {
      font.encodeText(character);
      visible += character;
    } catch (error) {
      if (!isEncodingError(error)) throw error;
      dropped += character;
    }
  }
  return { visible, dropped };
}

function isEncodingError(error: unknown) {
  return error instanceof Error && error.message.includes("cannot encode");
}

function wrongType(kind: FieldKind) {
  switch (kind) {
    case "text":
      return "this isn't a text field";
    case "checkbox":
      return "this isn't a checkbox";
    case "radio":
      return "this isn't a radio button";
    case "dropdown":
      return "this isn't a dropdown";
    case "optionlist":
      return "this isn't a list";
    default:
      return "this field type isn't supported";
  }
}

/** A problem with this field. Null means the error is a real failure and should reach the caller. */
function fieldProblem(error: unknown, kind: FieldKind) {
  if (!(error instanceof Error)) return null;
  const message = error.message;
  if (message.includes("no form field with the name")) return "couldn't find this field";
  if (message.includes("Expected field")) return wrongType(kind);
  if (message.includes("must be one of")) return "that choice isn't on the form";
  if (message.includes("missing onValue")) return "this checkbox can't be checked";
  return null;
}

function groupFields(fields: StampField[]): FieldGroup[] {
  const groups: FieldGroup[] = [];
  const index = new Map<string, number>();
  for (const field of fields) {
    const key = `${field.kind}\0${field.name}`;
    const existing = index.get(key);
    if (existing == null) {
      index.set(key, groups.length);
      groups.push({ name: field.name, kind: field.kind, widgets: [field] });
    } else groups[existing]?.widgets.push(field);
  }
  return groups;
}

function report(name: string, status: FillFieldReport["status"], detail?: string): FillFieldReport {
  return detail ? { name, status, detail } : { name, status };
}

function joinDetails(details: string[]) {
  return details.filter(Boolean).join("; ");
}

function writeText(form: PDFForm, font: PDFFont, name: string, stored: string) {
  const text = form.getTextField(name);
  const max = text.getMaxLength();
  let value = stored;
  let trimmed = false;
  if (max != null && value.length > max) {
    value = value.slice(0, max);
    trimmed = true;
  }
  const { visible, dropped } = drawableText(font, value);
  text.setText(visible);
  text.updateAppearances(font);
  if (value !== visible) text.setText(value);
  const details: string[] = [];
  if (trimmed) details.push(`only the first ${max} characters fit`);
  if (dropped) details.push(`couldn't draw these characters: ${dropped}`);
  return { value, detail: joinDetails(details) };
}

function writeCheckbox(form: PDFForm, name: string, value: string) {
  const box = form.getCheckBox(name);
  if (wantsChecked(value)) box.check();
  else box.uncheck();
  box.updateAppearances();
}

/** pdf.js reports a radio's appearance name, which can differ from the choice a person sees. */
function radioOption(radio: PDFRadioGroup, value: string) {
  const options = radio.getOptions();
  if (options.includes(value)) return value;
  const field = radio.acroField as {
    getOnValues?: () => { decodeText(): string }[];
    getExportValues?: () => { decodeText(): string }[] | undefined;
  };
  const onValues = field.getOnValues?.() ?? [];
  const exportValues = field.getExportValues?.();
  for (let index = 0; index < onValues.length; index++) {
    if (onValues[index]?.decodeText() === value) return exportValues?.[index]?.decodeText() ?? value;
  }
  return value;
}

function writeRadio(form: PDFForm, name: string, value: string) {
  const radio = form.getRadioGroup(name);
  if (!wantsChecked(value)) radio.clear();
  else radio.select(radioOption(radio, value));
  radio.updateAppearances();
}

function writeChoice(form: PDFForm, font: PDFFont, name: string, kind: "dropdown" | "optionlist", value: string) {
  const field = kind === "dropdown" ? form.getDropdown(name) : form.getOptionList(name);
  if (!value) field.clear();
  else field.select(value);
  try {
    field.updateAppearances(font);
  } catch (error) {
    if (!isEncodingError(error)) throw error;
    return `couldn't draw these characters: ${drawableText(font, value).dropped || value}`;
  }
  return "";
}

function chosenRadio(widgets: StampField[]) {
  const selected = widgets.map((widget) => widget.value).filter((value) => wantsChecked(value));
  const unique = [...new Set(selected)];
  return {
    value: unique.length > 0 ? unique[unique.length - 1]! : "Off",
    conflict: unique.length > 1,
  };
}

function writeGroup(form: PDFForm, font: PDFFont, group: FieldGroup): FillFieldReport {
  const name = fieldLabel(group.name);
  if (!group.name.trim()) return report(name, "skipped", "this field has no name");
  if (group.kind === "unsupported") return report(name, "skipped", "this field type isn't supported");

  const last = group.widgets[group.widgets.length - 1]?.value ?? "";
  const radio = group.kind === "radio" ? chosenRadio(group.widgets) : null;
  const value = radio ? radio.value : last;
  const conflict = radio
    ? radio.conflict
    : group.kind === "checkbox"
      ? group.widgets.some((widget) => wantsChecked(widget.value) !== wantsChecked(value))
      : group.widgets.some((widget) => widget.value !== value);

  try {
    let changed = "";
    let saved = value;
    if (group.kind === "text") {
      const wrote = writeText(form, font, group.name, value);
      saved = wrote.value;
      changed = wrote.detail;
    } else if (group.kind === "checkbox") writeCheckbox(form, group.name, value);
    else if (group.kind === "radio") writeRadio(form, group.name, value);
    else if (group.kind === "dropdown" || group.kind === "optionlist") {
      changed = writeChoice(form, font, group.name, group.kind, value);
    }
    const details = [changed];
    if (conflict) details.push(`another box with this name had a different answer; saved "${saved}"`);
    const detail = joinDetails(details);
    return report(name, detail ? "changed" : "written", detail || undefined);
  } catch (error) {
    const problem = fieldProblem(error, group.kind);
    if (problem) return report(name, "skipped", problem);
    throw error;
  }
}

function noteAppearance(font: PDFFont, text: string) {
  const { visible, dropped } = drawableText(font, text);
  return { visible, dropped };
}

/** Write answers into the form and keep the fields, so the file can be edited again. */
export async function applyFill(bytes: Uint8Array, fields: StampField[], notes: StampNote[]): Promise<FillResult> {
  const doc = await PDFDocument.load(bytes.slice(0), { ignoreEncryption: true });
  if (doc.getPageCount() < 1) throw new Error("Quill couldn't write this PDF directly.");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const form = doc.getForm();
  const fieldsReport: FillFieldReport[] = [];

  if (fields.length > 0 && !doc.catalog.getAcroForm()) {
    for (const field of fields) {
      fieldsReport.push(report(fieldLabel(field.name), "skipped", "this PDF has no form"));
    }
  } else {
    for (const group of groupFields(fields)) fieldsReport.push(writeGroup(form, font, group));
  }

  const taken = new Set(form.getFields().map((field) => field.getName()));
  let noteIndex = 1;
  notes.forEach((note, index) => {
    if (!note.text) return;
    const { visible, dropped } = noteAppearance(font, note.text);
    let name = `Quill.Note.${noteIndex}`;
    while (taken.has(name)) {
      noteIndex += 1;
      name = `Quill.Note.${noteIndex}`;
    }
    taken.add(name);
    noteIndex += 1;
    const page = doc.getPage(note.page - 1);
    const { width, height } = noteBox(note);
    const box = form.createTextField(name);
    box.enableMultiline();
    box.setText(visible);
    box.addToPage(page, {
      x: note.x,
      y: note.y - height,
      width,
      height,
      font,
      textColor: ink,
      borderWidth: 0,
      borderColor: ink,
      backgroundColor: rgb(1, 1, 1),
    });
    box.setFontSize(note.size);
    box.updateAppearances(font);
    if (note.text !== visible) box.setText(note.text);
    if (dropped) {
      fieldsReport.push(
        report(notes.length > 1 ? `Text box ${index + 1}` : "Text box", "changed", `couldn't draw these characters: ${dropped}`),
      );
    }
  });

  const reportBody: FillReport = { fields: fieldsReport };
  return { bytes: await doc.save({ updateFieldAppearances: false }), report: reportBody };
}
