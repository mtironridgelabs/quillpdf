import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { FillResult } from "./fill-report.ts";
import type { StampField } from "./pdf-fill.ts";
import { buildSavedCopy } from "./save-copy.ts";
import { savedCopyMessage } from "./save-plan.ts";

const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function installDocument() {
  Object.assign(globalThis, {
    document: {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              fillStyle: "",
              font: "",
              textBaseline: "middle",
              textAlign: "left",
              save() {},
              restore() {},
              beginPath() {},
              rect() {},
              clip() {},
              fillRect() {},
              fillText() {},
              measureText(text: string) {
                return { width: text.length * 4 };
              },
            };
          },
          toBlob(callback: (blob: Blob | null) => void) {
            callback(new Blob([PNG], { type: "image/png" }));
          },
        };
      },
    },
  });
}

function fakePdf(): PDFDocumentProxy {
  return {
    numPages: 1,
    getPage: async () => ({
      getViewport({ scale }: { scale: number }) {
        return {
          width: 100 * scale,
          height: 80 * scale,
          convertToViewportRectangle: (rect: number[]) => rect.map((value) => value * scale),
          convertToViewportPoint: (x: number, y: number) => [x * scale, y * scale],
        };
      },
      render() {
        return { promise: Promise.resolve() };
      },
    }),
  } as unknown as PDFDocumentProxy;
}

async function textForm() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const text = doc.getForm().createTextField("City");
  text.setText("Old");
  text.addToPage(page, { x: 72, y: 700, width: 160, height: 24, font });
  return doc.save();
}

const city = (value: string): StampField => ({
  name: "City",
  kind: "text",
  value,
  page: 1,
  rect: [72, 700, 232, 724],
});

describe("save a copy", () => {
  it("returns the original bytes when nothing was filled", async () => {
    const bytes = await textForm();
    const saved = await buildSavedCopy({
      bytes,
      pdf: fakePdf(),
      answers: [],
      notes: [],
      locked: false,
      canPdfium: false,
      ask: async () => "cancel",
    });
    assert.ok(saved);
    assert.equal(saved.bytes, bytes);
    assert.equal(saved.notice, "fields");
    assert.deepEqual(saved.report.fields, []);
    assert.equal(savedCopyMessage(saved.notice, saved.detail, saved.report), "Saved a copy.");
  });

  it("names the fields a fill could not keep, instead of a plain success", async () => {
    const bytes = await textForm();
    const saved = await buildSavedCopy({
      bytes,
      pdf: fakePdf(),
      answers: [city("Café — 東京"), { ...city("Nope"), name: "Missing" }],
      notes: [],
      locked: false,
      canPdfium: false,
      ask: async () => "cancel",
    });
    assert.ok(saved);
    assert.equal(saved.notice, "fields");
    const message = savedCopyMessage(saved.notice, saved.detail, saved.report);
    assert.match(message, /Some answers were not written: Missing/);
    assert.match(message, /Some answers were changed: City/);
    assert.match(message, /東京/);
    const reloaded = await PDFDocument.load(saved.bytes);
    assert.equal(reloaded.getForm().getTextField("City").getText(), "Café — 東京");
  });

  it("clears a field through the save path", async () => {
    const bytes = await textForm();
    const saved = await buildSavedCopy({
      bytes,
      pdf: fakePdf(),
      answers: [city("")],
      notes: [],
      locked: false,
      canPdfium: true,
      ask: async () => "cancel",
    });
    assert.ok(saved);
    assert.equal((await PDFDocument.load(saved.bytes)).getForm().getTextField("City").getText() ?? "", "");
  });

  it("shows the real error when the form cannot be rewritten", async () => {
    installDocument();
    const saved = await buildSavedCopy({
      bytes: new Uint8Array([1, 2, 3, 4]),
      pdf: fakePdf(),
      answers: [],
      notes: [{ page: 1, x: 10, y: 10, text: "A note", size: 11 }],
      locked: false,
      canPdfium: false,
      ask: async () => "cancel",
    });
    assert.ok(saved);
    assert.equal(saved.notice, "picture-failed");
    assert.ok(saved.detail);
    const message = savedCopyMessage(saved.notice, saved.detail, saved.report);
    assert.match(message, /Saved a picture/);
    assert.match(message, /cannot be edited later/);
    assert.match(message, new RegExp(saved.detail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(0, 24)));
  });

  it("passes a locked fill report through to the message", async () => {
    const bytes = await textForm();
    const saved = await buildSavedCopy({
      bytes,
      pdf: fakePdf(),
      answers: [{ name: "Plan", kind: "radio", value: "Yearly", page: 1, rect: [0, 0, 10, 10] }],
      notes: [],
      locked: true,
      canPdfium: true,
      ask: async () => "cancel",
      fillLocked: async () => {
        const result: FillResult = {
          bytes,
          report: {
            fields: [{ name: "Plan", status: "skipped", detail: "that choice isn't on the form" }],
          },
        };
        return result;
      },
    });
    assert.ok(saved);
    assert.equal(saved.notice, "locked-fields");
    assert.match(savedCopyMessage(saved.notice, saved.detail, saved.report), /Plan \(that choice isn't on the form\)/);
    assert.match(savedCopyMessage(saved.notice, saved.detail, saved.report), /stay editable/);
  });

  it("surfaces a locked-fill failure instead of swallowing it", async () => {
    installDocument();
    const bytes = await textForm();
    const saved = await buildSavedCopy({
      bytes,
      pdf: fakePdf(),
      answers: [city("Ada")],
      notes: [],
      locked: true,
      canPdfium: true,
      ask: async () => "fields",
      fillLocked: async () => {
        throw new Error("Quill couldn't find its PDF library.");
      },
    });
    assert.ok(saved);
    assert.equal(saved.notice, "picture-failed");
    assert.match(saved.detail ?? "", /PDF library/);
    assert.match(savedCopyMessage(saved.notice, saved.detail, saved.report), /PDF library/);
  });

  it("returns null when the user cancels a locked save", async () => {
    const bytes = await textForm();
    const saved = await buildSavedCopy({
      bytes,
      pdf: fakePdf(),
      answers: [city("Ada")],
      notes: [{ page: 1, x: 10, y: 10, text: "Note", size: 11 }],
      locked: true,
      canPdfium: true,
      ask: async () => "cancel",
    });
    assert.equal(saved, null);
  });
});
