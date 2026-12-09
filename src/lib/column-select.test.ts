import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  columnCopy,
  columnCopyMessage,
  columnTextFromPage,
  type Box,
  type Glyph,
  type PageChars,
} from "./column-select.ts";

const page: Box = { left: 0, top: 0, right: 400, bottom: 400 };

function letters(text: string, x: number, y: number, w = 8, h = 12): Glyph[] {
  return [...text].map((ch, index) => ({
    text: ch,
    left: x + index * w,
    right: x + index * w + w,
    top: y,
    bottom: y + h,
  }));
}

describe("column copy", () => {
  it("copies one column as one value per line", () => {
    const glyphs = [
      ...letters("Ada", 10, 20),
      ...letters("Bea", 10, 40),
      ...letters("Cal", 12, 60),
    ];
    const copy = columnCopy(glyphs, page);
    assert.ok(copy);
    assert.equal(copy.text, "Ada\nBea\nCal");
    assert.equal(copy.text.includes("\t"), false);
    assert.equal(copy.rows, 3);
    assert.equal(copy.columns, 1);
  });

  it("copies several columns as tab-separated rows, in reading order", () => {
    const glyphs = [
      ...letters("10", 44, 0),
      ...letters("Ada", 0, 0),
      ...letters("20", 44, 20),
      ...letters("Bea", 0, 20),
    ];
    const copy = columnCopy(glyphs, { left: -1, top: -1, right: 80, bottom: 40 });
    assert.ok(copy);
    assert.equal(copy.text, "Ada\t10\nBea\t20");
    assert.equal(copy.rows, 2);
    assert.equal(copy.columns, 2);
  });

  it("keeps an empty cell when a row is missing a middle column", () => {
    const glyphs = [
      ...letters("A", 0, 0),
      ...letters("B", 30, 0),
      ...letters("C", 60, 0),
      ...letters("A", 0, 20),
      ...letters("C", 60, 20),
    ];
    const copy = columnCopy(glyphs, { left: -1, top: -1, right: 80, bottom: 40 });
    assert.ok(copy);
    assert.equal(copy.text, "A\tB\tC\nA\t\tC");
    assert.equal(copy.rows, 2);
    assert.equal(copy.columns, 3);
  });

  it("splits a single row when the box spans more than one column", () => {
    const glyphs = [...letters("A", 0, 0), ...letters("B", 28, 0)];
    const copy = columnCopy(glyphs, page);
    assert.ok(copy);
    assert.equal(copy.text, "A\tB");
    assert.equal(copy.rows, 1);
    assert.equal(copy.columns, 2);
  });

  it("keeps spaces inside a cell and does not turn a paragraph into columns", () => {
    const glyphs = [
      ...letters("The", 0, 0),
      ...letters("quick", 28, 0),
      ...letters("brown", 72, 0),
      ...letters("fox", 0, 20),
      ...letters("jumps", 40, 20),
      ...letters("over", 90, 20),
    ];
    const copy = columnCopy(glyphs, page);
    assert.ok(copy);
    assert.equal(copy.text, "The quick brown\nfox jumps over");
    assert.equal(copy.columns, 1);
    assert.equal(copy.rows, 2);
  });

  it("joins a line whose glyphs sit a point apart vertically", () => {
    const glyphs = [...letters("A", 0, 10), ...letters("d", 8, 12), ...letters("a", 16, 9)];
    const copy = columnCopy(glyphs, page);
    assert.ok(copy);
    assert.equal(copy.text, "Ada");
    assert.equal(copy.rows, 1);
    assert.equal(copy.columns, 1);
  });

  it("drops glyphs whose centers fall outside the box, so one column stays one column", () => {
    const glyphs = [
      ...letters("Ada", 0, 0),
      ...letters("10", 44, 0),
      ...letters("Bea", 0, 20),
      ...letters("20", 44, 20),
    ];
    const copy = columnCopy(glyphs, { left: 40, top: -1, right: 80, bottom: 40 });
    assert.ok(copy);
    assert.equal(copy.text, "10\n20");
    assert.equal(copy.columns, 1);
    assert.equal(copy.rows, 2);
  });

  it("accepts a box dragged up and to the left", () => {
    const glyphs = letters("Ada", 10, 10);
    const copy = columnCopy(glyphs, { left: 50, top: 40, right: 0, bottom: 0 });
    assert.ok(copy);
    assert.equal(copy.text, "Ada");
  });

  it("ignores whitespace glyphs and returns nothing when the box misses the text", () => {
    const glyphs = [{ text: " ", left: 0, top: 0, right: 40, bottom: 12 }, ...letters("No", 0, 80)];
    assert.equal(columnCopy(glyphs, { left: 0, top: 0, right: 30, bottom: 20 }), null);
    assert.equal(columnCopy([], page), null);
    assert.equal(columnCopy(letters("A", 0, 0), { left: 0, top: 0, right: 0.2, bottom: 10 }), null);
  });

  it("reads PDFium's bottom-left coordinates into the view", () => {
    const chars: PageChars = {
      width: 200,
      height: 200,
      chars: [
        { text: "A", left: 10, right: 18, bottom: 170, top: 182 },
        { text: "B", left: 10, right: 18, bottom: 150, top: 162 },
        { text: "Z", left: 80, right: 88, bottom: 170, top: 182 },
      ],
    };
    const one = columnTextFromPage(chars, { left: 0, top: 10, right: 40, bottom: 36 });
    assert.ok(one);
    assert.equal(one.text, "A");
    assert.equal(one.rows, 1);
    assert.equal(one.columns, 1);

    const both = columnTextFromPage(chars, { left: 0, top: 0, right: 100, bottom: 60 });
    assert.ok(both);
    assert.equal(both.text, "A\tZ\nB\t");
    assert.equal(both.rows, 2);
    assert.equal(both.columns, 2);
  });

  it("describes the row and column count", () => {
    assert.equal(columnCopyMessage(1, 1), "Copied 1 row × 1 column");
    assert.equal(columnCopyMessage(4, 2), "Copied 4 rows × 2 columns");
    assert.equal(columnCopyMessage(1, 3), "Copied 1 row × 3 columns");
  });
});
