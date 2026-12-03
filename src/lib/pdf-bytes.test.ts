import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PDFDocument, StandardFonts } from "pdf-lib";

const require = createRequire(import.meta.url);
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(
  require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"),
).href;

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

async function onePage(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([200, 200]);
  page.drawText("Quill", { x: 20, y: 100, size: 18, font });
  const saved = await doc.save();
  return Uint8Array.from(saved);
}

describe("pdf bytes kept for extract and save", () => {
  it("leaves the caller's bytes intact after pdf.js takes the copy it was given", async () => {
    const kept = await onePage();
    const given = kept.slice(0);
    const task = pdfjs.getDocument({
      data: given,
      isEvalSupported: false,
      disableFontFace: true,
    });
    const doc = await task.promise;
    assert.equal(doc.numPages, 1);
    await doc.destroy();
    assert.equal(given.byteLength, 0);
    assert.ok(kept.byteLength > 8);
    assert.equal(String.fromCharCode(...kept.subarray(0, 5)), "%PDF-");
  });

  it("opens the viewer from a copy of the bytes", () => {
    const client = readFileSync(join(root, "src/lib/pdfjs-client.ts"), "utf8");
    const at = client.indexOf("export async function openPdfDocument");
    assert.ok(at > 0);
    const open = client.slice(at);
    assert.match(open, /data: bytes\.slice\(0\)/);
    assert.equal(open.includes("data: bytes,"), false);
    assert.equal(open.includes("data: bytes.buffer"), false);
  });
});
