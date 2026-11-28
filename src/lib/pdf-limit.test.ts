import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_PDF_BYTES, readCappedPdfFile } from "./pdf-limit.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

function sliceBetween(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, start);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(to, -1, end);
  return source.slice(from, to);
}

describe("pdf size cap on open and insert", () => {
  it("does not read a file over 256 MB", async () => {
    let reads = 0;
    const file = {
      size: MAX_PDF_BYTES + 1,
      arrayBuffer: async () => {
        reads += 1;
        return new ArrayBuffer(0);
      },
    };
    await assert.rejects(readCappedPdfFile(file), /256 MB/);
    assert.equal(reads, 0);
  });

  it("reads a file that reports exactly 256 MB", async () => {
    const payload = Uint8Array.from([0x25, 0x50, 0x44, 0x46]);
    let reads = 0;
    const bytes = await readCappedPdfFile({
      size: MAX_PDF_BYTES,
      arrayBuffer: async () => {
        reads += 1;
        return payload.buffer;
      },
    });
    assert.equal(reads, 1);
    assert.deepEqual(bytes, payload);
  });

  it("drops bytes that grew past the cap after the size check", async () => {
    const payload = Uint8Array.from([1, 2, 3, 4]);
    await assert.rejects(
      readCappedPdfFile(
        {
          size: payload.byteLength,
          arrayBuffer: async () => payload.buffer,
        },
        payload.byteLength - 1,
      ),
      /256 MB/,
    );
  });

  it("checks open and insert before arrayBuffer", () => {
    const reader = readFileSync(join(root, "src/components/quire/reader.tsx"), "utf8");
    const insert = readFileSync(join(root, "src/components/quire/insert-dialog.tsx"), "utf8");
    const readFile = sliceBetween(reader, "const readFile", "const edit");
    const choose = sliceBetween(insert, "async function choose", "const count");
    assert.match(readFile, /readCappedPdfFile\(file\)/);
    assert.equal(readFile.includes("arrayBuffer"), false);
    assert.match(choose, /readCappedPdfFile\(file\)/);
    assert.equal(choose.includes("arrayBuffer"), false);
    const shell = readFileSync(join(root, "src-tauri/src/lib.rs"), "utf8");
    const take = sliceBetween(shell, "fn take_opened_pdf", "fn note_open_pdf");
    assert.match(take, /reject_pdf_len\(meta\.len\(\)\)\?/);
    assert.equal(take.includes("fs::read"), false);
  });
});
