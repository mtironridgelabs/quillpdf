import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  choiceForDrop,
  dropClientPoint,
  imageDropTarget,
  referencePageIndex,
  untitledPdfName,
} from "./image-drop.ts";
import {
  forgetImagePageChoice,
  imagePageChoiceLabel,
  readImagePageChoice,
  writeImagePageChoice,
} from "./image-page-pref.ts";

const side = { left: 0, top: 0, right: 100, bottom: 400 };
const thumbs = [
  { left: 8, top: 40, right: 92, bottom: 140 },
  { left: 8, top: 150, right: 92, bottom: 250 },
];

function memory() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

describe("image drop target", () => {
  it("inserts at the thumbnail line and creates a PDF everywhere else", () => {
    assert.deepEqual(imageDropTarget({ x: 20, y: 50 }, side, thumbs), { kind: "insert", index: 0 });
    assert.deepEqual(imageDropTarget({ x: 20, y: 120 }, side, thumbs), { kind: "insert", index: 1 });
    assert.deepEqual(imageDropTarget({ x: 20, y: 300 }, side, thumbs), { kind: "insert", index: 2 });
    assert.deepEqual(imageDropTarget({ x: 20, y: 10 }, side, thumbs), { kind: "insert", index: 0 });
    assert.deepEqual(imageDropTarget({ x: 180, y: 50 }, side, thumbs), { kind: "create" });
    assert.deepEqual(imageDropTarget({ x: 20, y: 50 }, null, thumbs), { kind: "create" });
  });

  it("turns physical drop pixels into CSS pixels", () => {
    assert.deepEqual(dropClientPoint({ x: 150, y: 300 }, 1.5), { x: 100, y: 200 });
    assert.deepEqual(dropClientPoint({ x: 10, y: 20 }, 0), { x: 10, y: 20 });
    assert.equal(dropClientPoint(null, 1), null);
    assert.equal(dropClientPoint({ x: Number.NaN, y: 1 }, 1), null);
  });

  it("copies the page in front of the line, or the last page when appending", () => {
    assert.equal(referencePageIndex(0, 3), 0);
    assert.equal(referencePageIndex(2, 3), 2);
    assert.equal(referencePageIndex(3, 3), 2);
    assert.equal(referencePageIndex(-1, 3), 0);
    assert.equal(referencePageIndex(1, 0), 0);
  });
});

describe("image page choice", () => {
  it("skips the prompt only when the remembered choice applies", () => {
    assert.equal(choiceForDrop(null, false), null);
    assert.equal(choiceForDrop("letter", false), "letter");
    assert.equal(choiceForDrop("image", true), "image");
    assert.equal(choiceForDrop("match", true), "match");
    assert.equal(choiceForDrop("match", false), null);
  });

  it("remembers a choice until settings clears it", () => {
    const store = memory();
    assert.equal(readImagePageChoice(store), null);
    writeImagePageChoice("letter", store);
    assert.equal(readImagePageChoice(store), "letter");
    writeImagePageChoice("match", store);
    assert.equal(readImagePageChoice(store), "match");
    store.setItem("quill.imagePageSize", "heic");
    assert.equal(readImagePageChoice(store), null);
    writeImagePageChoice("image", store);
    forgetImagePageChoice(store);
    assert.equal(readImagePageChoice(store), null);
    assert.match(imagePageChoiceLabel(null), /asks/);
    assert.match(imagePageChoiceLabel("match"), /new PDF still asks/);
  });

  it("names the first unsaved PDF, then the next free number", () => {
    assert.equal(untitledPdfName([]), "Untitled.pdf");
    assert.equal(untitledPdfName(["Notes.pdf"]), "Untitled.pdf");
    assert.equal(untitledPdfName(["Untitled.pdf"]), "Untitled 2.pdf");
    assert.equal(untitledPdfName(["untitled.pdf", "Untitled 2.pdf"]), "Untitled 3.pdf");
  });
});
