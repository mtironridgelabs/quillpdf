#!/usr/bin/env node
/**
 * Download the pinned Windows PDFium build and refuse anything else.
 *
 * scripts/pdfium-pin.json is the only place that names the chromium build
 * and the two SHA-256 digests. This script downloads that exact
 * pdfium-win-x64.tgz from bblanchon/pdfium-binaries, checks the archive,
 * extracts bin/pdfium.dll, checks the DLL, and only then writes
 * src-tauri/resources/pdfium.dll. A mismatch, a bad pin, or a failed
 * download deletes that DLL and exits non-zero. A previous file is not
 * reused. A size check is not a substitute for the hash.
 *
 * To bump the pin, follow the PDFium steps in the README, then run this
 * script. The release workflow runs it before the installer is signed.
 *
 * Bindings stay on pdfium-render 0.9.5 feature pdfium_8125. That crate has
 * no newer PDFium feature. The DLL is newer on purpose. chromium/8125 is
 * PDFium 158.0.8125.0, which is before CVE-2026-130976, the use-after-free
 * fixed in Chrome 158.0.8127.36. The current pin, chromium/8165, is PDFium
 * 160.0.8165.0. The public C headers inside the official pdfium-win-x64.tgz
 * for those two releases are byte-identical, including fpdf_formfill.h, so
 * the 8125 bindings match the 8165 ABI. Quill passes FPDF_FORMFILLINFO
 * version 2, which is still the whole struct, and uses the build without
 * V8. Do not pin the DLL back to 8125. When bumping past 8165, compare the
 * new archive's public headers with that pair before trusting the same
 * bindings.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertSafeTarPaths,
  discardUnverified,
  fetchPinnedPdfium,
  loadPin,
  pdfiumArchiveUrl,
} from "./pdfium-pin.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pinPath = join(root, "scripts", "pdfium-pin.json");
const dest = join(root, "src-tauri", "resources", "pdfium.dll");

export function runFetch({ pinPath: pinFile, dest: dllDest, download, listEntries, extractDll }) {
  let scratch;
  try {
    const pin = loadPin(pinFile);
    const url = pdfiumArchiveUrl(pin);
    scratch = mkdtempSync(join(tmpdir(), `quill-pdfium-${pin.chromium}-`));
    const archivePath = join(scratch, "pdfium.tgz");
    const downloadArchive = download ?? downloadWithCurl;
    const listArchive = listEntries ?? listTarEntries;
    const readDll = extractDll ?? ((path, entry) => extractTarEntry(path, scratch, entry));
    downloadArchive(url, archivePath);
    const archive = readFileSync(archivePath);
    fetchPinnedPdfium({
      pin,
      archive,
      dest: dllDest,
      listEntries: () => listArchive(archivePath),
      extractDll: (_archive, entry) => readDll(archivePath, entry),
    });
    return pin;
  } catch (error) {
    discardUnverified(dllDest);
    throw error;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

function downloadWithCurl(url, archivePath) {
  execFileSync("curl", ["-fsSL", "--retry", "3", "-o", archivePath, url], { stdio: "inherit" });
}

function listTarEntries(archivePath) {
  const output = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8" });
  return output.split(/\r?\n/).filter((line) => line.length > 0);
}

function extractTarEntry(archivePath, scratch, entry) {
  assertSafeTarPaths([entry]);
  execFileSync("tar", ["-xzf", archivePath, "-C", scratch, "--no-same-owner", entry], {
    stdio: "inherit",
  });
  const rootDir = resolve(scratch);
  const target = resolve(scratch, entry);
  const rel = relative(rootDir, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`PDFium archive path escapes the scratch directory: ${entry}`);
  }
  return readFileSync(target);
}

function isDirectRun() {
  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(entry).href;
}

if (isDirectRun()) {
  try {
    const pin = runFetch({ pinPath, dest });
    console.log(`[fetch-pdfium] wrote ${dest} (chromium/${pin.chromium}, hashes matched)`);
  } catch (error) {
    console.error(`[fetch-pdfium] ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
