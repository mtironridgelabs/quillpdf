import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clampScreenBox,
  cropKeyAction,
  keepCropNote,
  normalizeScreenBox,
  pageHoldsBox,
  pageIsSmallerThanBox,
  resizeScreenBox,
} from "./crop-box.ts";

const page = { left: 0, top: 0, width: 200, height: 100 };

describe("crop box", () => {
  it("normalizes a drag and keeps a resize inside the page", () => {
    assert.deepEqual(normalizeScreenBox(40, 30, 10, 80), {
      left: 10,
      top: 30,
      width: 30,
      height: 50,
    });
    const moved = resizeScreenBox(
      { left: 20, top: 20, width: 40, height: 30 },
      "move",
      500,
      500,
      page,
    );
    assert.equal(moved.left + moved.width, 200);
    assert.equal(moved.top + moved.height, 100);
    const east = resizeScreenBox({ left: 10, top: 10, width: 40, height: 20 }, "e", 15, 0, page);
    assert.equal(east.width, 55);
    assert.equal(east.left, 10);
    const north = resizeScreenBox({ left: 10, top: 40, width: 20, height: 30 }, "n", 0, -10, page);
    assert.equal(north.top, 30);
    assert.equal(north.height, 40);
  });

  it("does not let a handle shrink the box away", () => {
    const shrunk = resizeScreenBox(
      { left: 10, top: 10, width: 40, height: 40 },
      "w",
      100,
      0,
      page,
      8,
    );
    assert.ok(shrunk.width >= 8);
    assert.ok(shrunk.left >= 0);
  });

  it("clamps a box that starts past the page", () => {
    const clamped = clampScreenBox({ left: -20, top: 90, width: 300, height: 40 }, page);
    assert.equal(clamped.left, 0);
    assert.equal(clamped.width, 200);
    assert.equal(clamped.top + clamped.height, 100);
  });

  it("flags a page smaller than the box and one the box hangs off", () => {
    const box = { x: 50, y: 40, width: 300, height: 200 };
    assert.equal(pageHoldsBox({ x: 0, y: 0, width: 612, height: 792 }, box), true);
    assert.equal(pageIsSmallerThanBox({ width: 200, height: 200 }, box), true);
    assert.equal(pageHoldsBox({ x: 0, y: 0, width: 200, height: 200 }, box), false);
    assert.equal(
      pageHoldsBox(
        { x: 0, y: 0, width: 612, height: 792 },
        { x: 400, y: 700, width: 300, height: 50 },
      ),
      false,
    );
  });

  it("applies on Enter and cancels on Escape without stealing a typed Enter", () => {
    assert.equal(cropKeyAction({ key: "Enter", typing: false, cropping: true }), "apply");
    assert.equal(cropKeyAction({ key: "Escape", typing: true, cropping: true }), "cancel");
    assert.equal(cropKeyAction({ key: "Enter", typing: true, cropping: true }), null);
    assert.equal(cropKeyAction({ key: "Enter", typing: false, cropping: false }), null);
    assert.equal(cropKeyAction({ key: "z", typing: false, cropping: true }), null);
  });

  it("drops a text box that sits fully outside a cropped page", () => {
    const box = { x: 100, y: 100, width: 200, height: 200 };
    const inside = { page: 1, x: 120, y: 180, width: 40, height: 20 };
    const outside = { page: 1, x: 10, y: 30, width: 40, height: 20 };
    const otherPage = { page: 2, x: 10, y: 30, width: 40, height: 20 };
    assert.equal(keepCropNote(inside, box, [0], []), true);
    assert.equal(keepCropNote(outside, box, [0], []), false);
    assert.equal(keepCropNote(otherPage, box, [0], []), true);
    assert.equal(keepCropNote(outside, box, [0, 1], [1]), true);
  });
});
