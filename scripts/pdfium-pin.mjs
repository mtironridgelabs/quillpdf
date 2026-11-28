/**
 * The PDFium pin and the checks that decide whether a download may be kept.
 * scripts/pdfium-pin.json is the only version and hash. fetch-pdfium.mjs
 * does the download.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const PDFIUM_REPOSITORY = "bblanchon/pdfium-binaries";
export const PDFIUM_ASSET = "pdfium-win-x64.tgz";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function loadPin(path) {
  let pin;
  try {
    pin = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read the PDFium pin at ${path}: ${error instanceof Error ? error.message : error}`,
    );
  }
  return assertPin(pin);
}

export function assertPin(pin) {
  if (!pin || typeof pin !== "object") {
    throw new Error("PDFium pin is missing (scripts/pdfium-pin.json).");
  }
  if (typeof pin.chromium !== "string" || !/^[0-9]{3,6}$/.test(pin.chromium)) {
    throw new Error("PDFium pin is missing a chromium build number (scripts/pdfium-pin.json).");
  }
  assertHashField(pin.archiveSha256, "archiveSha256");
  assertHashField(pin.dllSha256, "dllSha256");
  if (pin.archiveSha256 === pin.dllSha256) {
    throw new Error(
      "PDFium pin uses the same SHA-256 for the archive and the DLL (scripts/pdfium-pin.json).",
    );
  }
  return pin;
}

export function pdfiumArchiveUrl(pin) {
  const checked = assertPin(pin);
  return `https://github.com/${PDFIUM_REPOSITORY}/releases/download/chromium%2F${checked.chromium}/${PDFIUM_ASSET}`;
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function assertSha256(label, bytes, expected) {
  if (typeof expected !== "string" || !SHA256_HEX.test(expected)) {
    throw new Error(`${label} SHA-256 pin is missing or is not lowercase hex.`);
  }
  const actual = sha256Hex(bytes);
  const actualBuf = Buffer.from(actual, "hex");
  const expectedBuf = Buffer.from(expected, "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new Error(
      `${label} SHA-256 mismatch.\n  expected ${expected}\n  actual   ${actual}\nDiscarded the download. Refusing to keep an unverified file.`,
    );
  }
}

/**
 * Reject tar members that would write outside the scratch directory.
 * Called only after the archive hash matches, and again before extract.
 */
export function assertSafeTarPaths(entries) {
  if (!Array.isArray(entries)) {
    throw new Error("PDFium archive listing is missing.");
  }
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error("PDFium archive listing has an empty path.");
    }
    const name = entry.replaceAll("\\", "/");
    if (name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.split("/").includes("..")) {
      throw new Error(`PDFium archive has an unsafe path: ${entry}`);
    }
  }
}

export function selectDllEntry(entries) {
  const matches = [];
  for (const entry of entries) {
    if (entry.endsWith("/") || entry.endsWith("\\")) continue;
    const name = entry.replaceAll("\\", "/").replace(/\/+$/, "");
    if (name.split("/").pop().toLowerCase() === "pdfium.dll") matches.push(entry);
  }
  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? "The PDFium archive did not contain pdfium.dll."
        : "The PDFium archive contained more than one pdfium.dll.",
    );
  }
  return matches[0];
}

/**
 * Check the archive, then the DLL, and write `dest` only if both match.
 * On any failure, delete `dest` so a later bundle step cannot ship a leftover.
 * `extractDll` is not called until the archive hash and the listing are good.
 */
export function fetchPinnedPdfium({ pin, archive, dest, listEntries, extractDll }) {
  try {
    assertPin(pin);
    assertSha256("PDFium archive", archive, pin.archiveSha256);
    const entries = listEntries(archive);
    assertSafeTarPaths(entries);
    const entry = selectDllEntry(entries);
    const dll = extractDll(archive, entry);
    if (!Buffer.isBuffer(dll) || dll.length === 0) {
      throw new Error("The PDFium archive did not contain pdfium.dll.");
    }
    assertSha256("pdfium.dll", dll, pin.dllSha256);
    writeVerifiedDll(dest, dll);
  } catch (error) {
    discardUnverified(dest);
    throw error;
  }
}

export function discardUnverified(dest) {
  rmSync(dest, { force: true });
  rmSync(`${dest}.partial`, { force: true });
}

function assertHashField(value, name) {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) {
    throw new Error(
      `PDFium pin ${name} must be a lowercase SHA-256 hex digest (scripts/pdfium-pin.json).`,
    );
  }
}

function writeVerifiedDll(dest, dll) {
  mkdirSync(dirname(dest), { recursive: true });
  const partial = `${dest}.partial`;
  writeFileSync(partial, dll);
  renameSync(partial, dest);
}
