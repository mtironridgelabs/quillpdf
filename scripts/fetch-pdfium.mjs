#!/usr/bin/env node
/**
 * Download the pinned Windows PDFium build and refuse anything else.
 *
 * scripts/pdfium-pin.json is the only place that names the chromium build
 * and the two SHA-256 digests. This script downloads that exact
 * pdfium-win-x64.tgz from bblanchon/pdfium-binaries, checks the archive,
 * extracts bin/pdfium.dll, checks the DLL, and only then writes
 * src-tauri/resources/pdfium.dll. Any DLL already at that path is deleted
 * before the download. A mismatch, a bad pin, or a failed download deletes
 * that DLL and exits non-zero. A size check is not a substitute for the hash.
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
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

const CURL_CONNECT_TIMEOUT_SECONDS = "20";
const CURL_MAX_TIME_SECONDS = "180";

export function runFetch({ pinPath: pinFile, dest: dllDest, download, listEntries, extractDll }) {
  let scratch;
  try {
    // Drop a previous DLL before any network call. A failed or killed
    // download must not leave the last file in place for the bundler.
    discardUnverified(dllDest);
    const pin = loadPin(pinFile);
    const url = assertHttpsUrl(pdfiumArchiveUrl(pin));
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

export function assertHttpsUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new Error("PDFium download URL is not a valid URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("PDFium download must use HTTPS.");
  }
  return parsed.href;
}

function downloadWithCurl(url, archivePath) {
  const href = assertHttpsUrl(url);
  execFileSync(
    "curl",
    [
      "-fsSL",
      "--retry",
      "3",
      "--connect-timeout",
      CURL_CONNECT_TIMEOUT_SECONDS,
      "--max-time",
      CURL_MAX_TIME_SECONDS,
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "-o",
      archivePath,
      href,
    ],
    { stdio: "inherit" },
  );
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
  return readExtractedFile(scratch, entry);
}

function readExtractedFile(scratch, entry) {
  const rootDir = realpathSync(scratch);
  const target = resolve(scratch, entry);
  if (escapesRoot(rootDir, target)) {
    throw new Error(`PDFium archive path escapes the scratch directory: ${entry}`);
  }
  let info;
  try {
    info = lstatSync(target);
  } catch (error) {
    throw new Error(
      `PDFium archive did not extract ${entry}: ${error instanceof Error ? error.message : error}`,
    );
  }
  if (!info.isFile()) {
    throw new Error(`PDFium archive member is not a regular file: ${entry}`);
  }
  const real = realpathSync(target);
  if (escapesRoot(rootDir, real)) {
    throw new Error(`PDFium archive path escapes the scratch directory: ${entry}`);
  }
  return readFileSync(real);
}

function escapesRoot(rootDir, target) {
  const rel = relative(rootDir, target);
  if (rel === "") return true;
  return isAbsolute(rel) || rel.split(/[/\\]/).includes("..");
}

/**
 * True when this file is the program Node was asked to run.
 * Real paths, so a relative argv, a symlink, or a Windows drive-letter
 * difference still counts. A path that looks like this script but does
 * not resolve to it throws, so the process cannot exit 0 without fetching.
 */
export function isDirectRun(entry = process.argv[1], metaUrl = import.meta.url) {
  if (!entry) return false;
  const selfPath = fileURLToPath(metaUrl);
  let entryReal;
  let selfReal;
  try {
    entryReal = realpathSync(resolve(entry));
    selfReal = realpathSync(selfPath);
  } catch (error) {
    if (basename(entry) === basename(selfPath)) {
      throw new Error(
        `Refusing to exit without fetching PDFium. Could not resolve ${entry}: ${error instanceof Error ? error.message : error}`,
      );
    }
    return false;
  }
  if (samePath(entryReal, selfReal)) return true;
  if (basename(entryReal) === basename(selfReal)) {
    throw new Error(
      `Refusing to exit without fetching PDFium. Invoked ${entryReal}, which is not ${selfReal}.`,
    );
  }
  return false;
}

function samePath(left, right) {
  if (process.platform === "win32") return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

function runIfInvoked() {
  let direct = false;
  try {
    direct = isDirectRun();
  } catch (error) {
    console.error(`[fetch-pdfium] ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
  if (!direct) return;
  try {
    const pin = runFetch({ pinPath, dest });
    console.log(`[fetch-pdfium] wrote ${dest} (chromium/${pin.chromium}, hashes matched)`);
  } catch (error) {
    console.error(`[fetch-pdfium] ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}

runIfInvoked();
