import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runFetch } from "./fetch-pdfium.mjs";
import {
  assertPin,
  fetchPinnedPdfium,
  loadPin,
  pdfiumArchiveUrl,
  sha256Hex,
} from "./pdfium-pin.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function workspace() {
  return mkdtempSync(join(tmpdir(), "quill-pdfium-test-"));
}

test("the committed pin is the only version and hash", () => {
  const pin = loadPin(join(root, "scripts", "pdfium-pin.json"));
  assert.equal(
    pdfiumArchiveUrl(pin),
    `https://github.com/bblanchon/pdfium-binaries/releases/download/chromium%2F${pin.chromium}/pdfium-win-x64.tgz`,
  );
  const script = readFileSync(join(root, "scripts", "fetch-pdfium.mjs"), "utf8");
  assert.match(script, /pdfium-pin\.json/);
  assert.equal(script.includes('const version = "'), false);
  assert.equal(script.includes("too small"), false);
  assert.equal(script.includes("1_000_000"), false);
});

test("a pin that repeats one hash or uses uppercase hex is rejected", () => {
  const digest = sha256Hex(Buffer.from("bytes"));
  assert.throws(
    () => assertPin({ chromium: "8165", archiveSha256: digest, dllSha256: digest }),
    /same SHA-256/,
  );
  assert.throws(
    () =>
      assertPin({
        chromium: "8165",
        archiveSha256: digest.toUpperCase(),
        dllSha256: sha256Hex(Buffer.from("other")),
      }),
    /archiveSha256/,
  );
});

test("a mismatched archive hash fails and does not extract or keep a DLL", () => {
  const dest = join(workspace(), "pdfium.dll");
  writeFileSync(dest, "leftover unverified dll");
  let extracted = false;
  assert.throws(
    () =>
      fetchPinnedPdfium({
        pin: {
          chromium: "8165",
          archiveSha256: sha256Hex(Buffer.from("official-archive")),
          dllSha256: sha256Hex(Buffer.from("official-dll")),
        },
        archive: Buffer.from("tampered-archive"),
        dest,
        listEntries() {
          throw new Error("listed before the archive hash matched");
        },
        extractDll() {
          extracted = true;
          return Buffer.from("tampered-dll");
        },
      }),
    (error) => {
      assert.match(error.message, /PDFium archive SHA-256 mismatch/);
      assert.match(error.message, /Refusing to keep an unverified file/);
      assert.match(error.message, /expected /);
      assert.match(error.message, /actual {3}/);
      return true;
    },
  );
  assert.equal(extracted, false);
  assert.equal(existsSync(dest), false);
  assert.equal(existsSync(`${dest}.partial`), false);
});

test("a mismatched DLL hash fails and deletes the previous DLL", () => {
  const dir = workspace();
  const dest = join(dir, "resources", "pdfium.dll");
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, "previous dll");
  const archive = Buffer.from("official-archive");
  let extracted = false;
  assert.throws(
    () =>
      fetchPinnedPdfium({
        pin: {
          chromium: "8165",
          archiveSha256: sha256Hex(archive),
          dllSha256: sha256Hex(Buffer.from("official-dll")),
        },
        archive,
        dest,
        listEntries: () => ["bin/pdfium.dll"],
        extractDll(_archive, entry) {
          extracted = true;
          assert.equal(entry, "bin/pdfium.dll");
          return Buffer.from("tampered-dll");
        },
      }),
    /pdfium\.dll SHA-256 mismatch/,
  );
  assert.equal(extracted, true);
  assert.equal(existsSync(dest), false);
});

test("matching hashes are the only way the DLL is written", () => {
  const dest = join(workspace(), "nested", "pdfium.dll");
  const archive = Buffer.from("official-archive-bytes");
  const dll = Buffer.from("official-dll-bytes");
  fetchPinnedPdfium({
    pin: {
      chromium: "8165",
      archiveSha256: sha256Hex(archive),
      dllSha256: sha256Hex(dll),
    },
    archive,
    dest,
    listEntries: () => ["LICENSE", "bin/", "bin/pdfium.dll"],
    extractDll: (_archive, entry) => {
      assert.equal(entry, "bin/pdfium.dll");
      return dll;
    },
  });
  assert.deepEqual(readFileSync(dest), dll);
  assert.equal(existsSync(`${dest}.partial`), false);
});

test("an archive path that escapes the scratch directory is rejected before extract", () => {
  const dest = join(workspace(), "pdfium.dll");
  writeFileSync(dest, "stale");
  const archive = Buffer.from("official-archive");
  let extracted = false;
  assert.throws(
    () =>
      fetchPinnedPdfium({
        pin: {
          chromium: "8165",
          archiveSha256: sha256Hex(archive),
          dllSha256: sha256Hex(Buffer.from("dll")),
        },
        archive,
        dest,
        listEntries: () => ["../pdfium.dll"],
        extractDll() {
          extracted = true;
          return Buffer.from("dll");
        },
      }),
    /unsafe path/,
  );
  assert.equal(extracted, false);
  assert.equal(existsSync(dest), false);
});

test("more than one pdfium.dll in the archive is rejected", () => {
  const archive = Buffer.from("official-archive");
  assert.throws(
    () =>
      fetchPinnedPdfium({
        pin: {
          chromium: "8165",
          archiveSha256: sha256Hex(archive),
          dllSha256: sha256Hex(Buffer.from("dll")),
        },
        archive,
        dest: join(workspace(), "pdfium.dll"),
        listEntries: () => ["a/pdfium.dll", "b/pdfium.dll"],
        extractDll: () => Buffer.from("dll"),
      }),
    /more than one pdfium\.dll/,
  );
});

test("runFetch writes the DLL only after both hashes match", () => {
  const dir = workspace();
  const dest = join(dir, "pdfium.dll");
  const pinPath = join(dir, "pdfium-pin.json");
  const archive = Buffer.from("archive-bytes");
  const dll = Buffer.from("dll-bytes");
  writeFileSync(
    pinPath,
    JSON.stringify({
      chromium: "8165",
      archiveSha256: sha256Hex(archive),
      dllSha256: sha256Hex(dll),
    }),
  );
  const pin = runFetch({
    pinPath,
    dest,
    download(_url, archivePath) {
      writeFileSync(archivePath, archive);
    },
    listEntries() {
      return ["bin/pdfium.dll"];
    },
    extractDll(_archivePath, entry) {
      assert.equal(entry, "bin/pdfium.dll");
      return dll;
    },
  });
  assert.equal(pin.chromium, "8165");
  assert.deepEqual(readFileSync(dest), dll);
});

test("runFetch deletes a leftover DLL when the download does not match the pin", () => {
  const dir = workspace();
  const dest = join(dir, "pdfium.dll");
  writeFileSync(dest, "stale unverified dll");
  const pinPath = join(dir, "pdfium-pin.json");
  const archive = Buffer.from("official-archive");
  writeFileSync(
    pinPath,
    JSON.stringify({
      chromium: "8165",
      archiveSha256: sha256Hex(archive),
      dllSha256: sha256Hex(Buffer.from("official-dll")),
    }),
  );
  let extracted = false;
  assert.throws(
    () =>
      runFetch({
        pinPath,
        dest,
        download(_url, archivePath) {
          writeFileSync(archivePath, Buffer.from("tampered-download"));
        },
        listEntries() {
          throw new Error("listed an unverified archive");
        },
        extractDll() {
          extracted = true;
          return Buffer.from("tampered-dll");
        },
      }),
    /PDFium archive SHA-256 mismatch/,
  );
  assert.equal(extracted, false);
  assert.equal(existsSync(dest), false);
});

test("runFetch deletes a leftover DLL when the pin cannot be read", () => {
  const dir = workspace();
  const dest = join(dir, "pdfium.dll");
  writeFileSync(dest, "stale unverified dll");
  assert.throws(
    () =>
      runFetch({
        pinPath: join(dir, "missing-pin.json"),
        dest,
        download() {
          throw new Error("should not download");
        },
      }),
    /Could not read the PDFium pin/,
  );
  assert.equal(existsSync(dest), false);
});

test("runFetch deletes a leftover DLL when the download itself fails", () => {
  const dir = workspace();
  const dest = join(dir, "pdfium.dll");
  writeFileSync(dest, "stale unverified dll");
  const pinPath = join(dir, "pdfium-pin.json");
  writeFileSync(pinPath, readFileSync(join(root, "scripts", "pdfium-pin.json")));
  assert.throws(
    () =>
      runFetch({
        pinPath,
        dest,
        download() {
          throw new Error("curl failed");
        },
      }),
    /curl failed/,
  );
  assert.equal(existsSync(dest), false);
});
