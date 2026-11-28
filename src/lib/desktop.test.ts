import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { invokeMessage } from "./invoke-message.ts";

describe("desktop shell errors", () => {
  it("turns a string from the shell into the message the toast shows", () => {
    assert.equal(
      invokeMessage("Quill couldn't find those fields.", "Quill couldn't fill this locked form."),
      "Quill couldn't find those fields.",
    );
    assert.equal(
      invokeMessage(new Error("  Quill couldn't open this locked PDF.  "), "fallback"),
      "Quill couldn't open this locked PDF.",
    );
    assert.equal(invokeMessage({ message: "Quill couldn't save this locked PDF." }, "fallback"), "Quill couldn't save this locked PDF.");
    assert.equal(invokeMessage("", "Quill couldn't fill this locked form."), "Quill couldn't fill this locked form.");
  });
});
