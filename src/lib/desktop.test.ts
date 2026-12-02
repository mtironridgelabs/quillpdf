import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { packPrefixed } from "./byte-prefix.ts";
import { invokeMessage } from "./invoke-message.ts";
import { drainOpenedPdfs } from "./open-queue.ts";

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
    assert.equal(
      invokeMessage({ message: "Quill couldn't save this locked PDF." }, "fallback"),
      "Quill couldn't save this locked PDF.",
    );
    assert.equal(
      invokeMessage("", "Quill couldn't fill this locked form."),
      "Quill couldn't fill this locked form.",
    );
  });
});

describe("opened pdf queue", () => {
  it("opens the files behind one that failed", async () => {
    const bad = packPrefixed({ name: "", path: "" }, Uint8Array.from([1]));
    const good = packPrefixed({ name: "b.pdf", path: "/docs/b.pdf" }, Uint8Array.from([2, 3]));
    const later = packPrefixed({ name: "c.pdf", path: "/docs/c.pdf" }, Uint8Array.from([4]));
    const queue: Array<Uint8Array | null> = [bad, good, later, null];
    const opened: string[] = [];
    const errors: string[] = [];
    await drainOpenedPdfs(
      async () => queue.shift() ?? null,
      (name) => opened.push(name),
      (error) => errors.push(error instanceof Error ? error.message : String(error)),
    );
    assert.deepEqual(opened, ["b.pdf", "c.pdf"]);
    assert.equal(errors.length, 1);
  });

  it("keeps draining after the shell rejects one file, then stops if the shell stays down", async () => {
    const good = packPrefixed({ name: "ok.pdf", path: "/docs/ok.pdf" }, Uint8Array.from([9]));
    const steps: Array<"fail" | "ok" | "empty"> = ["fail", "ok", "empty"];
    const opened: string[] = [];
    let failures = 0;
    await drainOpenedPdfs(
      async () => {
        const step = steps.shift();
        if (step === "fail") throw new Error("couldn't read a.pdf");
        if (step === "ok") return good;
        return null;
      },
      (name) => opened.push(name),
      () => {
        failures += 1;
      },
    );
    assert.deepEqual(opened, ["ok.pdf"]);
    assert.equal(failures, 1);

    let calls = 0;
    await drainOpenedPdfs(
      async () => {
        calls += 1;
        throw new Error("queue locked");
      },
      () => {
        throw new Error("should not open");
      },
      () => {},
    );
    assert.equal(calls, 8);
  });
});
