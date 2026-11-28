import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_UNDO_STEPS, pushUndoSnapshot } from "./undo-stack.ts";

function snap(id: number, bytes = 8) {
  return { id, bytes: new Uint8Array(bytes) };
}

describe("undo byte budget", () => {
  it("keeps eight snapshots when they fit, and drops the oldest after that", () => {
    let stack: Array<ReturnType<typeof snap>> = [];
    for (let id = 0; id < 10; id++) stack = pushUndoSnapshot(stack, snap(id));
    assert.equal(stack.length, MAX_UNDO_STEPS);
    assert.deepEqual(
      stack.map((entry) => entry.id),
      [2, 3, 4, 5, 6, 7, 8, 9],
    );
  });

  it("drops older copies when the total bytes would exceed the budget", () => {
    let stack: Array<ReturnType<typeof snap>> = [];
    for (let id = 0; id < 4; id++) {
      stack = pushUndoSnapshot(stack, snap(id, 30), { maxBytes: 70 });
    }
    assert.deepEqual(
      stack.map((entry) => entry.id),
      [2, 3],
    );
    assert.ok(stack.reduce((sum, entry) => sum + entry.bytes.byteLength, 0) <= 70);
  });

  it("keeps the newest snapshot even when it alone exceeds the budget", () => {
    const newest = snap(2, 100);
    const stack = pushUndoSnapshot([snap(1, 10)], newest, { maxBytes: 50 });
    assert.equal(stack.length, 1);
    assert.equal(stack[0], newest);
  });
});
