import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { applyFill } from "./pdf-fill.ts";
import type { StampField } from "./pdf-fill.ts";
import { fieldsFromValues, paintAnswers, rasterStamp, type AnswerCanvas } from "./raster-fill.ts";

const require = createRequire(import.meta.url);
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs")).href;

const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function recordingCanvas() {
  const calls: string[] = [];
  const context: AnswerCanvas = {
    fillStyle: "",
    font: "",
    textBaseline: "middle",
    textAlign: "left",
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    fillRect() {
      calls.push(`fillRect:${this.fillStyle}`);
    },
    fillText(text: string) {
      calls.push(`fillText:${text}`);
    },
    measureText(text: string) {
      return { width: text.length * 8 };
    },
  };
  return { context, calls };
}

const viewport = {
  convertToViewportRectangle: (rect: number[]) => rect,
  convertToViewportPoint: (x: number, y: number) => [x, y],
};

function field(partial: Partial<StampField> & Pick<StampField, "name" | "kind" | "value">): StampField {
  return { page: 1, rect: [10, 10, 80, 30], ...partial };
}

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

describe("raster fill", () => {
  it("paints over a cleared text field and an unchecked box", () => {
    const { context, calls } = recordingCanvas();
    const reports = paintAnswers(
      context,
      viewport,
      1,
      [
        field({ name: "City", kind: "text", value: "" }),
        field({ name: "Agree", kind: "checkbox", value: "Off", rect: [10, 40, 28, 58] }),
      ],
      [],
    );
    assert.deepEqual(calls, ["fillRect:#ffffff", "fillRect:#ffffff"]);
    assert.equal(reports.every((item) => item.status === "written"), true);
  });

  it("draws a new answer, including characters a standard PDF font cannot encode", () => {
    const { context, calls } = recordingCanvas();
    paintAnswers(
      context,
      viewport,
      1,
      [
        field({ name: "City", kind: "text", value: "東京" }),
        field({ name: "Agree", kind: "checkbox", value: "Yes", rect: [10, 40, 28, 58] }),
        field({ name: "Plan", kind: "radio", value: "Yearly", rect: [10, 70, 28, 88] }),
      ],
      [],
    );
    assert.ok(calls.includes("fillText:東京"));
    assert.ok(calls.includes("fillText:✓"));
    assert.ok(calls.includes("fillText:●"));
    assert.ok(calls.filter((call) => call.startsWith("fillRect:")).length >= 3);
  });

  it("draws a radio whose appearance name is 0", () => {
    const { context, calls } = recordingCanvas();
    const reports = paintAnswers(context, viewport, 1, [field({ name: "Plan", kind: "radio", value: "0" })], []);
    assert.ok(calls.includes("fillText:●"));
    assert.equal(reports[0]?.status, "written");
  });

  it("reports a field type it cannot draw and does not leave that widget covered", () => {
    const { context, calls } = recordingCanvas();
    const reports = paintAnswers(context, viewport, 1, [field({ name: "Sign", kind: "unsupported", value: "x" })], []);
    assert.equal(calls.length, 0);
    assert.equal(reports[0]?.status, "skipped");
    assert.match(reports[0]?.detail ?? "", /isn't supported/);
  });

  it("names a radio the user chose, instead of dropping the group", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const form = doc.getForm();
    const city = form.createTextField("City");
    city.addToPage(page, { x: 72, y: 700, width: 120, height: 24, font });
    const radio = form.createRadioGroup("Plan");
    radio.addOptionToPage("Monthly", page, { x: 72, y: 640, width: 18, height: 18 });
    radio.addOptionToPage("Yearly", page, { x: 120, y: 640, width: 18, height: 18 });
    const color = form.createDropdown("Color");
    color.addOptions(["Red", "Blue"]);
    color.addToPage(page, { x: 72, y: 580, width: 120, height: 24, font });
    const bytes = await doc.save();
    const pdf = (await pdfjs.getDocument({ data: bytes.slice(0), isEvalSupported: false, disableFontFace: true }).promise) as PDFDocumentProxy;
    const annots = await (await pdf.getPage(1)).getAnnotations();
    const byName = (name: string) => annots.filter((annot) => annot.fieldName === name);
    const colorBox = byName("Color")[0];
    const yearly = byName("Plan")[1];
    assert.ok(colorBox);
    assert.ok(yearly);
    const choice = String(yearly.buttonValue);
    const answers = await fieldsFromValues(pdf, {
      [String(colorBox.id)]: "Blue",
      "\0radio:Plan": choice,
    });
    await pdf.destroy();
    const radios = answers.filter((field) => field.kind === "radio");
    assert.equal(radios.length, 2);
    assert.deepEqual(
      radios.map((field) => field.value).sort(),
      ["Off", choice].sort(),
    );
    const dropdown = answers.find((field) => field.name === "Color");
    assert.equal(dropdown?.kind, "dropdown");
    assert.equal(dropdown?.value, "Blue");
    const filled = await applyFill(bytes, answers, []);
    const saved = await PDFDocument.load(filled.bytes);
    assert.equal(saved.getForm().getRadioGroup("Plan").getSelected(), "Yearly");
    assert.deepEqual(saved.getForm().getDropdown("Color").getSelected(), ["Blue"]);
  });

  it("saves a picture when a page has to be drawn", async () => {
    installDocument();
    const pdf = {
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
    const stamped = await rasterStamp(pdf, [field({ name: "City", kind: "text", value: "" })], []);
    assert.ok(stamped.bytes.byteLength > 8);
    assert.equal(stamped.report.fields[0]?.status, "written");
    const outside = await rasterStamp(pdf, [field({ name: "City", kind: "text", value: "Ada", page: 3 })], []);
    assert.equal(outside.report.fields[0]?.status, "skipped");
  });
});
