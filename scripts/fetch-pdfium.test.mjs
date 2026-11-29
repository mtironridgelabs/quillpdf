import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { assertHttpsUrl, isDirectRun, runFetch } from "./fetch-pdfium.mjs";
import {
  assertPin,
  assertSafeTarPaths,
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
  assert.match(script, /--proto",\s*"=https"/);
  assert.match(script, /--proto-redir",\s*"=https"/);
  assert.match(script, /--connect-timeout/);
  assert.match(script, /--max-time/);
  assert.match(script, /discardUnverified\(dllDest\)/);
  assert.match(script, /realpathSync/);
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

test("runFetch removes an existing DLL before the download starts", () => {
  const dir = workspace();
  const dest = join(dir, "pdfium.dll");
  writeFileSync(dest, "stale unverified dll");
  const archive = Buffer.from("official-archive");
  const dll = Buffer.from("official-dll");
  const pinPath = join(dir, "pdfium-pin.json");
  writeFileSync(
    pinPath,
    JSON.stringify({
      chromium: "8165",
      archiveSha256: sha256Hex(archive),
      dllSha256: sha256Hex(dll),
    }),
  );
  let existedDuringDownload = true;
  runFetch({
    pinPath,
    dest,
    download(_url, archivePath) {
      existedDuringDownload = existsSync(dest);
      writeFileSync(archivePath, archive);
    },
    listEntries: () => ["bin/pdfium.dll"],
    extractDll: () => dll,
  });
  assert.equal(existedDuringDownload, false);
  assert.deepEqual(readFileSync(dest), dll);
});

test("a PDFium download URL must be https", () => {
  assert.equal(
    assertHttpsUrl("https://github.com/bblanchon/pdfium-binaries/releases/download/x.tgz"),
    "https://github.com/bblanchon/pdfium-binaries/releases/download/x.tgz",
  );
  assert.throws(() => assertHttpsUrl("http://example.com/pdfium.tgz"), /HTTPS/);
  assert.throws(() => assertHttpsUrl("file:///tmp/pdfium.tgz"), /HTTPS/);
  assert.throws(() => assertHttpsUrl("not a url"), /not a valid URL/);
});

test("tar paths from the pinned archive shape are accepted and escapes are not", () => {
  assertSafeTarPaths([
    "LICENSE",
    "bin/",
    "bin/pdfium.dll",
    "./include/fpdfview.h.orig",
    "include/cpp/fpdf_scopers.h",
    "licenses/dragonbox-Apache2-LLVM.txt",
    "lib/pdfium.dll.lib",
  ]);
  for (const entry of [
    "../pdfium.dll",
    "/bin/pdfium.dll",
    "C:/pdfium.dll",
    "bin/../../pdfium.dll",
    "bin//pdfium.dll",
    "bin/./pdfium.dll",
    "bin\\..\\pdfium.dll",
    "*",
    "bin/pdfium.dll:stream",
    "-rf",
    "bin/pdfium.dll\0extra",
  ]) {
    assert.throws(() => assertSafeTarPaths([entry]), /unsafe path|empty or oversized/, entry);
  }
});

test("isDirectRun follows the real script path and refuses a same-named mismatch", () => {
  const script = join(root, "scripts", "fetch-pdfium.mjs");
  const metaUrl = pathToFileURL(script).href;
  assert.equal(isDirectRun(script, metaUrl), true);
  const dir = workspace();
  const link = join(dir, "linked.mjs");
  try {
    symlinkSync(script, link);
    assert.equal(isDirectRun(link, metaUrl), true);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : "";
    if (process.platform !== "win32" || code !== "EPERM") throw error;
  }
  assert.equal(isDirectRun(join(root, "scripts", "fetch-pdfium.test.mjs"), metaUrl), false);
  assert.equal(isDirectRun(join(dir, "missing.js"), metaUrl), false);
  const sameName = join(dir, "fetch-pdfium.mjs");
  writeFileSync(sameName, "// not the fetcher\n");
  assert.throws(() => isDirectRun(sameName, metaUrl), /Refusing to exit without fetching/);
  assert.throws(
    () => isDirectRun(join(dir, "gone", "fetch-pdfium.mjs"), metaUrl),
    /Refusing to exit without fetching/,
  );
});

test("runFetch extracts pdfium.dll with the system tar", () => {
  const dir = workspace();
  const payload = Buffer.from("%PDF-1.4\nnot-a-real-dll-but-bytes");
  const stage = join(dir, "stage");
  mkdirSync(join(stage, "bin"), { recursive: true });
  writeFileSync(join(stage, "bin", "pdfium.dll"), payload);
  writeFileSync(join(stage, "LICENSE"), "license\n");
  const archivePath = join(dir, "pdfium.tgz");
  execFileSync("tar", ["-czf", archivePath, "-C", stage, "bin", "LICENSE"]);
  const archive = readFileSync(archivePath);
  const dest = join(dir, "out", "pdfium.dll");
  const pinPath = join(dir, "pdfium-pin.json");
  writeFileSync(
    pinPath,
    JSON.stringify({
      chromium: "8165",
      archiveSha256: sha256Hex(archive),
      dllSha256: sha256Hex(payload),
    }),
  );
  const pin = runFetch({
    pinPath,
    dest,
    download(_url, target) {
      writeFileSync(target, archive);
    },
  });
  assert.equal(pin.chromium, "8165");
  assert.deepEqual(readFileSync(dest), payload);
});

test("runFetch rejects a tar symlink member with the system tar", () => {
  const dir = workspace();
  const dest = join(dir, "pdfium.dll");
  writeFileSync(dest, "stale");
  const archive = gzipSync(ustarSymlink("bin/pdfium.dll", "../outside.bin"));
  const pinPath = join(dir, "pdfium-pin.json");
  writeFileSync(
    pinPath,
    JSON.stringify({
      chromium: "8165",
      archiveSha256: sha256Hex(archive),
      dllSha256: sha256Hex(Buffer.from("not the dll")),
    }),
  );
  assert.throws(
    () =>
      runFetch({
        pinPath,
        dest,
        download(_url, target) {
          writeFileSync(target, archive);
        },
      }),
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (process.platform === "win32") {
        assert.match(message, /not a regular file|unsafe path|escapes the scratch|Command failed/);
      } else {
        assert.match(message, /not a regular file/);
      }
      return true;
    },
  );
  assert.equal(existsSync(dest), false);
});

function ustarSymlink(name, linkname) {
  const header = Buffer.alloc(512, 0);
  const write = (value, offset, length) => {
    header.write(value, offset, length, "utf8");
  };
  write(name, 0, 100);
  write("0000777\0", 100, 8);
  write("0000000\0", 108, 8);
  write("0000000\0", 116, 8);
  write("00000000000\0", 124, 12);
  write("00000000000\0", 136, 12);
  header.fill(0x20, 148, 156);
  header[156] = "2".charCodeAt(0);
  write(linkname, 157, 100);
  write("ustar\0", 257, 6);
  write("00", 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return Buffer.concat([header, Buffer.alloc(1024)]);
}
