import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { insertPages, movePages, removePages, rotatePages } from "./pdf-ops.ts";
import { destinationsFor, remapAnswers, restoreAnswers, type FieldAnchor } from "./page-answers.ts";

const require = createRequire(import.meta.url);
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs")).href;

async function anchorsOf(bytes: Uint8Array): Promise<FieldAnchor[]> {
  const pdf = await pdfjs.getDocument({ data: bytes.slice(0), isEvalSupported: false, disableFontFace: true }).promise;
  const anchors: FieldAnchor[] = [];
  for (let page = 1; page <= pdf.numPages; page++) {
    const sheet = await pdf.getPage(page);
    const annots = await sheet.getAnnotations();
    for (const annot of annots) {
      if (annot.subtype !== "Widget" || !annot.rect) continue;
      const rect = annot.rect as number[];
      anchors.push({
        id: String(annot.id ?? ""),
        name: typeof annot.fieldName === "string" ? annot.fieldName : "",
        page,
        rect: [rect[0] ?? 0, rect[1] ?? 0, rect[2] ?? 0, rect[3] ?? 0],
      });
    }
  }
  await pdf.destroy();
  return anchors;
}

async function threePageForm() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const form = doc.getForm();
  for (const label of ["A", "B", "C"]) {
    const page = doc.addPage([612, 792]);
    const text = form.createTextField(`Page.${label}`);
    text.setText(label);
    text.addToPage(page, { x: 72, y: 680, width: 120, height: 24, font });
  }
  return doc.save();
}

function valueOn(anchors: readonly FieldAnchor[], values: Record<string, string>, name: string, page: number) {
  const widget = anchors.find((anchor) => anchor.name === name && anchor.page === page);
  assert.ok(widget, `${name} on page ${page}`);
  return values[widget.id];
}

describe("answers follow real form widgets", () => {
  it("keeps each answer on its field through rotate, move, remove, insert, and undo", async () => {
    const original = await threePageForm();
    const before = await anchorsOf(original);
    const values = Object.fromEntries(before.map((anchor) => [anchor.id, `answer ${anchor.name}`]));

    const turned = await rotatePages(original, [1], 90);
    const turnedAnchors = await anchorsOf(turned);
    const turnedValues = remapAnswers(before, turnedAnchors, values, destinationsFor(3, { kind: "rotate" }));
    assert.equal(valueOn(turnedAnchors, turnedValues, "Page.B", 2), "answer Page.B");
    assert.deepEqual(restoreAnswers(values, before, turnedValues, turnedAnchors, destinationsFor(3, { kind: "rotate" }), 3), values);

    const moved = await movePages(original, [0], 2);
    const movedAnchors = await anchorsOf(moved);
    const movedDest = destinationsFor(3, { kind: "move", indices: [0], dest: 2 });
    const movedValues = remapAnswers(before, movedAnchors, values, movedDest);
    assert.equal(valueOn(movedAnchors, movedValues, "Page.A", 3), "answer Page.A");
    assert.equal(valueOn(movedAnchors, movedValues, "Page.B", 1), "answer Page.B");
    const movedEdited = { ...movedValues, [movedAnchors.find((anchor) => anchor.name === "Page.A")!.id]: "changed" };
    const movedBack = restoreAnswers(values, before, movedEdited, movedAnchors, movedDest, 3);
    assert.equal(valueOn(before, movedBack, "Page.A", 1), "changed");

    const removed = await removePages(original, [1]);
    const removedAnchors = await anchorsOf(removed);
    const removedDest = destinationsFor(3, { kind: "remove", indices: [1] });
    const removedValues = remapAnswers(before, removedAnchors, values, removedDest);
    assert.equal(valueOn(removedAnchors, removedValues, "Page.A", 1), "answer Page.A");
    assert.equal(valueOn(removedAnchors, removedValues, "Page.C", 2), "answer Page.C");
    assert.equal(removedAnchors.some((anchor) => anchor.name === "Page.B"), false);
    const removedBack = restoreAnswers(values, before, removedValues, removedAnchors, removedDest, 2);
    assert.equal(valueOn(before, removedBack, "Page.B", 2), "answer Page.B");

    const inserted = await insertPages(original, original, [0], 1);
    const insertedAnchors = await anchorsOf(inserted);
    const insertedDest = destinationsFor(3, { kind: "insert", beforeIndex: 1, count: 1 });
    const insertedValues = remapAnswers(before, insertedAnchors, values, insertedDest);
    assert.equal(valueOn(insertedAnchors, insertedValues, "Page.A", 1), "answer Page.A");
    assert.equal(valueOn(insertedAnchors, insertedValues, "Page.B", 3), "answer Page.B");
    assert.equal(valueOn(insertedAnchors, insertedValues, "Page.C", 4), "answer Page.C");
    const incoming = insertedAnchors.find((anchor) => anchor.page === 2);
    assert.ok(incoming);
    assert.equal(insertedValues[incoming.id], undefined);
  });

  it("keeps answers when two pages are removed, then undoes a move that followed an insert", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const form = doc.getForm();
    for (const label of ["A", "B", "C", "D"]) {
      const page = doc.addPage([612, 792]);
      const text = form.createTextField(`Page.${label}`);
      text.setText(label);
      text.addToPage(page, { x: 72, y: 680, width: 120, height: 24, font });
    }
    const original = await doc.save();
    const before = await anchorsOf(original);
    const values = Object.fromEntries(before.map((anchor) => [anchor.id, `answer ${anchor.name}`]));

    const removed = await removePages(original, [0, 2]);
    const removedAnchors = await anchorsOf(removed);
    const removedDest = destinationsFor(4, { kind: "remove", indices: [0, 2] });
    const removedValues = remapAnswers(before, removedAnchors, values, removedDest);
    assert.equal(valueOn(removedAnchors, removedValues, "Page.B", 1), "answer Page.B");
    assert.equal(valueOn(removedAnchors, removedValues, "Page.D", 2), "answer Page.D");
    const removedBack = restoreAnswers(values, before, removedValues, removedAnchors, removedDest, 2);
    assert.equal(valueOn(before, removedBack, "Page.A", 1), "answer Page.A");
    assert.equal(valueOn(before, removedBack, "Page.C", 3), "answer Page.C");

    const inserted = await insertPages(original, original, [0, 1], 2);
    const insertedAnchors = await anchorsOf(inserted);
    const insertDest = destinationsFor(4, { kind: "insert", beforeIndex: 2, count: 2 });
    const insertedValues = remapAnswers(before, insertedAnchors, values, insertDest);
    assert.equal(valueOn(insertedAnchors, insertedValues, "Page.C", 5), "answer Page.C");
    assert.equal(valueOn(insertedAnchors, insertedValues, "Page.D", 6), "answer Page.D");

    const moved = await movePages(inserted, [4, 5], 0);
    const movedAnchors = await anchorsOf(moved);
    const moveDest = destinationsFor(6, { kind: "move", indices: [4, 5], dest: 0 });
    const movedValues = remapAnswers(insertedAnchors, movedAnchors, insertedValues, moveDest);
    assert.equal(valueOn(movedAnchors, movedValues, "Page.C", 1), "answer Page.C");
    assert.equal(valueOn(movedAnchors, movedValues, "Page.A", 3), "answer Page.A");
    const movedBack = restoreAnswers(insertedValues, insertedAnchors, movedValues, movedAnchors, moveDest, 6);
    assert.equal(valueOn(insertedAnchors, movedBack, "Page.C", 5), "answer Page.C");
    const insertedBack = restoreAnswers(values, before, movedBack, insertedAnchors, insertDest, 6);
    assert.equal(valueOn(before, insertedBack, "Page.A", 1), "answer Page.A");
    assert.equal(valueOn(before, insertedBack, "Page.D", 4), "answer Page.D");
  });
});
