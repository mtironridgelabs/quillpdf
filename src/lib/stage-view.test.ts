import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nextViewBox, pageAfterSpy, pageScale, rememberScroll } from "./stage-view.ts";

describe("hidden tab layout", () => {
  it("keeps the last real viewport when a hidden tab reports 0×0", () => {
    const current = { w: 900, h: 700 };
    assert.deepEqual(nextViewBox(current, { w: 0, h: 0 }), current);
    assert.deepEqual(nextViewBox(current, { w: 0, h: 400 }), current);
    assert.deepEqual(nextViewBox(current, { w: 640, h: 480 }), { w: 640, h: 480 });
  });

  it("does not let a hidden pane change the page or the saved scroll", () => {
    assert.equal(pageAfterSpy(3, 1, { w: 0, h: 0 }), 3);
    assert.equal(pageAfterSpy(3, 1, { w: 900, h: 700 }), 1);
    assert.equal(pageAfterSpy(3, null, { w: 900, h: 700 }), 3);

    const memory = { top: 420, left: 15 };
    assert.deepEqual(rememberScroll(memory, { w: 0, h: 0 }, { top: 0, left: 0 }), memory);
    assert.deepEqual(rememberScroll(memory, { w: 900, h: 700 }, { top: 80, left: 0 }), {
      top: 80,
      left: 0,
    });
  });

  it("does not clamp pages to the minimum scale for a 0×0 box", () => {
    const size = { w: 600, h: 800 };
    assert.equal(pageScale({ w: 0, h: 0 }, size, "fit-width", 1.4), 1.4);
    const fitted = pageScale({ w: 900, h: 700 }, size, "fit-width", 1);
    assert.ok(fitted > 0.25);
    assert.ok(fitted <= 4);
  });
});
