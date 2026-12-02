import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { leaveAfterSave } from "./leave-prompt.ts";

describe("leave prompt save", () => {
  it("closes after a save that the user did not cancel", () => {
    assert.equal(leaveAfterSave(1, 1, "saved"), "close");
    assert.equal(leaveAfterSave(1, 1, "partial"), "partial");
    assert.equal(leaveAfterSave(1, 1, "no"), "stay");
  });

  it("does not close when Keep editing or Escape bumped the epoch during the save", () => {
    assert.equal(leaveAfterSave(1, 2, "saved"), "ignore");
    assert.equal(leaveAfterSave(4, 5, "partial"), "ignore");
    assert.equal(leaveAfterSave(4, 5, "no"), "ignore");
  });
});
