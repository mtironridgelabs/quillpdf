import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { packPrefixed, unpackPrefixed } from "./byte-prefix.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("prefixed pdf bytes", () => {
  it("round-trips a filename and the pdf without base64", () => {
    const pdf = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);
    const packed = packPrefixed({ filename: "notes.pdf" }, pdf);
    const json = new TextEncoder().encode('{"filename":"notes.pdf"}');
    assert.equal(packed[0], json.length);
    assert.equal(packed[1], 0);
    assert.equal(packed[2], 0);
    assert.equal(packed[3], 0);
    assert.deepEqual(packed.subarray(4, 4 + json.length), json);
    assert.deepEqual(packed.subarray(4 + json.length), pdf);
    const unpacked = unpackPrefixed(packed);
    assert.deepEqual(unpacked.meta, { filename: "notes.pdf" });
    assert.deepEqual(unpacked.bytes, pdf);
  });

  it("reads a field report in front of the pdf bytes", () => {
    const report = {
      fields: [{ name: "A", status: "skipped", detail: "missing" }],
    };
    const pdf = Uint8Array.from([0x25, 0x50, 0x44, 0x46]);
    const unpacked = unpackPrefixed(packPrefixed(report, pdf));
    assert.deepEqual(unpacked.meta, report);
    assert.deepEqual(unpacked.bytes, pdf);
  });

  it("rejects a truncated payload", () => {
    assert.throws(() => unpackPrefixed(new Uint8Array([1, 0, 0])), /Couldn't read the PDF bytes/);
  });

  it("refuses to copy a pdf that is already over the cap", () => {
    assert.throws(() => packPrefixed({ filename: "a.pdf" }, Uint8Array.from([1, 2, 3]), 2), /256 MB/);
  });

  it("sends save and locked-form bytes as a raw body", () => {
    const desktop = readFileSync(join(root, "src/lib/desktop.ts"), "utf8");
    assert.equal(desktop.includes("base64"), false);
    assert.equal(desktop.includes("bytesToBase64"), false);
    assert.match(desktop, /packPrefixed\(\{ filename: suggested \}, bytes\)/);
    assert.match(desktop, /invoke<ArrayBuffer>\("fill_locked_form", packed\)/);
    assert.match(desktop, /invoke<ArrayBuffer \| null>\("take_opened_pdf"\)/);
    assert.equal(desktop.includes("read_opened_pdf"), false);
  });
});