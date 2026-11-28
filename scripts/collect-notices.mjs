#!/usr/bin/env node
/**
 * Write Quill's third-party notices.
 *
 *   npm ci
 *   node scripts/collect-notices.mjs
 *
 * Reads scripts/pdfium-pin.json, downloads that pdfium-win-x64.tgz, and
 * keeps LICENSE and licenses/ only after the archive SHA-256 matches.
 * Walks the JavaScript the app imports and the Rust crates the Windows
 * shell links, and copies the license files those packages ship.
 *
 * Writes the same text to:
 *   THIRD_PARTY_NOTICES
 *   public/THIRD_PARTY_NOTICES.txt
 *   src-tauri/resources/THIRD_PARTY_NOTICES
 *
 * The installer bundles the resources copy. The start screen reads the
 * public copy. Rust collection needs cargo metadata for
 * x86_64-pc-windows-msvc (`cargo +stable` when the default toolchain is
 * too old to read the lockfile).
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertSafeTarPaths, assertSha256, loadPin, pdfiumArchiveUrl } from "./pdfium-pin.mjs";
import { omittedLicenseText } from "./license-fallbacks.mjs";
import {
  BUILD_TIME_PACKAGES,
  embedManifest,
  licenseClass,
  licenseFileEntries,
  licenseId,
  readText,
  reservedFontNames,
  sha256Hex,
  shippedCargoPackages,
  shippedNpmPackages,
} from "./notices.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const OUTPUTS = [
  join(root, "THIRD_PARTY_NOTICES"),
  join(root, "public", "THIRD_PARTY_NOTICES.txt"),
  join(root, "src-tauri", "resources", "THIRD_PARTY_NOTICES"),
];

const DEDICATED_NPM = new Set(["pdfjs-dist", "@fontsource/newsreader", "@fontsource/public-sans"]);

export function collectNotices({
  projectRoot = root,
  npmPackages = shippedNpmPackages(projectRoot),
  cargoMetadata = loadCargoMetadata(projectRoot),
  pdfium = loadPdfiumNotices(projectRoot),
} = {}) {
  const cargo = shippedCargoPackages(cargoMetadata);
  const review = [];
  const sections = [
    preamble(),
    pdfiumSection(pdfium, review),
    webView2Section(),
    pdfjsSection(npmPackages),
    fontSection(projectRoot, npmPackages),
    npmSection(npmPackages),
    cargoSection(cargo.shipped),
  ];

  for (const pkg of npmPackages) {
    if (licenseClass(pkg.license) === "permissive") continue;
    review.push({
      name: pkg.name,
      version: pkg.version,
      license: pkg.license,
      shipped: true,
      note: "JavaScript package included in the app.",
    });
  }
  for (const crate of cargo.shipped) {
    if (licenseClass(crate.license) === "permissive") continue;
    review.push({
      name: crate.name,
      version: crate.version,
      license: crate.license,
      shipped: true,
      note: "Rust crate linked into the Windows shell.",
    });
  }
  for (const crate of cargo.compileOnly) {
    if (licenseClass(crate.license) === "permissive") continue;
    review.push({
      name: crate.name,
      version: crate.version,
      license: crate.license,
      shipped: false,
      note: "Proc-macro or other compile-time crate. It is not linked into the app.",
    });
  }
  for (const pkg of installedNpmPackages(projectRoot)) {
    if (npmPackages.some((shipped) => shipped.name === pkg.name && shipped.version === pkg.version))
      continue;
    if (licenseClass(pkg.license) === "permissive") continue;
    review.push({
      name: pkg.name,
      version: pkg.version,
      license: pkg.license,
      shipped: false,
      note: "Installed for the build or the server. Not part of the Windows app bundle.",
    });
  }

  const copyleft = review.filter(
    (item) => item.shipped && licenseClass(item.license) === "copyleft",
  );
  const manifest = {
    pdfium: {
      chromium: pdfium.pin.chromium,
      version: pdfium.version,
      archiveSha256: pdfium.pin.archiveSha256,
      dllSha256: pdfium.pin.dllSha256,
    },
    cargoLockSha256: sha256Hex(readFileSync(join(projectRoot, "src-tauri", "Cargo.lock"))),
    npm: npmPackages.map(({ name, version, license }) => ({ name, version, license })),
    cargo: cargo.shipped.map(({ name, version, license }) => ({ name, version, license })),
    review,
    copyleft,
  };
  const text = embedManifest(sections.filter(Boolean).join("\n\n"), manifest);
  return { text, manifest, cargo };
}

function preamble() {
  return `Third-party notices
====================

Quill includes the software listed here. Each component stays under its own
license. Quill's own code is not covered by this file. Quill's copyright is
in COPYRIGHT and the README.

The Windows installer ships this file next to the app, as a bundle resource,
in the same place it puts pdfium.dll. The start screen's Licenses button
shows the same text.

Refresh this file after a dependency change or a PDFium pin change:

    npm ci
    node scripts/collect-notices.mjs

That command checks scripts/pdfium-pin.json, downloads that pdfium-win-x64.tgz,
and copies LICENSE and licenses/ from the archive only after the archive
SHA-256 matches. It then walks the JavaScript the app imports and the Rust
crates the Windows shell links, and copies the license files those packages
ship. Tailwind is omitted: it is compiled into Quill's stylesheet and is not
shipped. Build scripts and proc-macros are omitted: they are not in the binary.
It rewrites THIRD_PARTY_NOTICES, public/THIRD_PARTY_NOTICES.txt, and
src-tauri/resources/THIRD_PARTY_NOTICES.`;
}

function pdfiumSection(pdfium, review) {
  const icu = pdfium.files.find((file) => file.name === "licenses/icu.txt");
  if (icu && /GNU General Public License/.test(icu.text)) {
    review.push({
      name: "pdfium licenses/icu.txt",
      version: pdfium.version,
      license:
        "GPL-2.0-or-later WITH Autoconf-exception-2.0; GPL-3.0-or-later WITH Autoconf-exception-3.0",
      shipped: false,
      note: "aclocal.m4 and config.guess only, with the Autoconf special exception. Those scripts are not linked into pdfium.dll. The rest of the ICU notice is the ICU license.",
    });
  }
  const files = pdfium.files
    .map((file) => `===== ${file.name} =====\n\n${file.text.trimEnd()}`)
    .join("\n\n");
  return `PDFium
------

Quill ships bin/pdfium.dll from bblanchon/pdfium-binaries, unmodified.

Chromium build: ${pdfium.pin.chromium}
PDFium version: ${pdfium.version}
Archive: pdfium-win-x64.tgz
Archive SHA-256: ${pdfium.pin.archiveSha256}
pdfium.dll SHA-256: ${pdfium.pin.dllSha256}
Package: https://github.com/bblanchon/pdfium-binaries/releases/tag/chromium/${pdfium.pin.chromium}
Source: https://pdfium.googlesource.com/pdfium/+/refs/heads/chromium/${pdfium.pin.chromium}

args.gn from that archive:

${pdfium.args.trimEnd()}

V8 and XFA are off, so this DLL does not include V8. LICENSE and licenses/
below are from the same archive. They cover PDFium and the third-party code
linked into pdfium.dll.

The ICU license file mentions the GNU General Public License for two Autoconf
helper scripts, aclocal.m4 and config.guess, both with the Autoconf special
exception. Those scripts are not linked into pdfium.dll.

${files}`;
}

function webView2Section() {
  return `Microsoft Edge WebView2 Runtime Bootstrapper
---------------------------------------------

The Windows installer embeds Microsoft's WebView2 download bootstrapper
(webviewInstallMode downloadBootstrapper in src-tauri/tauri.conf.json).
The bootstrapper is MicrosoftEdgeWebview2Setup.exe. It downloads the
Evergreen WebView2 Runtime from Microsoft when that runtime is not already
installed. The runtime itself is not stored in the installer.

Copyright (c) Microsoft Corporation.

The bootstrapper is Microsoft software. Redistribution is under the
Microsoft Software License Terms for the Microsoft Edge WebView2 Runtime.
Those terms require an application that distributes the code to add
significant primary functionality, to pass on terms that protect the code
and Microsoft at least as much as Microsoft's terms, to acquire the code
from Microsoft, and to give end users the notices Microsoft requires.
Microsoft's trademarks may not be used to suggest that Microsoft makes or
endorses Quill.

Terms and distribution guidance:
https://developer.microsoft.com/microsoft-edge/webview2/
https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution`;
}

function pdfjsSection(npmPackages) {
  const pkg = npmPackages.find((item) => item.name === "pdfjs-dist");
  if (!pkg) throw new Error("pdfjs-dist is not in the shipped JavaScript set.");
  const copyright = mozillaCopyright(pkg.dir);
  const license = licenseFileEntries(pkg.dir).find((file) => file.name === "LICENSE");
  if (!license) throw new Error("pdfjs-dist is missing LICENSE.");
  return `PDF.js
------

pdfjs-dist ${pkg.version}
${copyright}
https://mozilla.github.io/pdf.js/
Declared license: ${pkg.license || "Apache-2.0"}

Quill ships PDF.js for viewing pages. The cmap files in public/cmaps and the
standard fonts in public/standard_fonts are the PDF.js copies, and their
notices are in "Fonts and cmap data" below.

${license.text.trimEnd()}`;
}

function fontSection(projectRoot, npmPackages) {
  const newsreader = requiredPackage(npmPackages, "@fontsource/newsreader");
  const publicSans = requiredPackage(npmPackages, "@fontsource/public-sans");
  const newsreaderLicense = readText(join(newsreader.dir, "LICENSE"));
  const publicSansLicense = readText(join(publicSans.dir, "LICENSE"));
  const liberationPath = join(projectRoot, "public", "standard_fonts", "LICENSE_LIBERATION");
  const foxitPath = join(projectRoot, "public", "standard_fonts", "LICENSE_FOXIT");
  const cmapPath = join(projectRoot, "public", "cmaps", "LICENSE");
  assertSameFile(
    liberationPath,
    join(requiredPackage(npmPackages, "pdfjs-dist").dir, "standard_fonts", "LICENSE_LIBERATION"),
    "Liberation",
  );
  assertSameFile(
    foxitPath,
    join(requiredPackage(npmPackages, "pdfjs-dist").dir, "standard_fonts", "LICENSE_FOXIT"),
    "Foxit",
  );
  assertSameFile(
    cmapPath,
    join(requiredPackage(npmPackages, "pdfjs-dist").dir, "cmaps", "LICENSE"),
    "CMap",
  );
  const liberation = readText(liberationPath);
  return `Fonts and cmap data
--------------------

Newsreader
Package: @fontsource/newsreader ${newsreader.version}
Used for Quill's display face.
Reserved font names: ${reservedLine(newsreaderLicense)}

${newsreaderLicense.trimEnd()}

Public Sans
Package: @fontsource/public-sans ${publicSans.version}
Used for Quill's interface.
Reserved font names: ${reservedLine(publicSansLicense)}

${publicSansLicense.trimEnd()}

Liberation fonts
Shipped in public/standard_fonts with PDF.js, so standard PDF fonts can be drawn.
Reserved font names: ${reservedLine(liberation)}

${liberation.trimEnd()}

Foxit standard fonts
Shipped in public/standard_fonts with PDF.js. These fonts are not under the
SIL Open Font License. The notice in public/standard_fonts/LICENSE_FOXIT follows.

${readText(foxitPath).trimEnd()}

Adobe CMap resources
Shipped in public/cmaps and used by PDF.js. The notice in public/cmaps/LICENSE follows.

${readText(cmapPath).trimEnd()}`;
}

function npmSection(npmPackages) {
  const blocks = npmPackages
    .filter((pkg) => !DEDICATED_NPM.has(pkg.name))
    .map((pkg) => renderPackage(pkg));
  return `Other JavaScript packages
-------------------------

These are the remaining packages whose code the desktop and browser bundles
can include. PDF.js, Newsreader, and Public Sans are quoted above.

${blocks.join("\n\n")}`;
}

function cargoSection(crates) {
  const blocks = crates.map((crate) => {
    const dir = crate.manifestPath ? dirname(crate.manifestPath) : "";
    const files = dir ? licenseFileEntries(dir) : [];
    const parts = files.map((file) => `----- ${file.name} -----\n\n${file.text.trimEnd()}`);
    if (/Zlib/i.test(crate.license) && !files.some((file) => /zlib/i.test(file.text))) {
      parts.push(
        `----- zlib license (declared ${crate.license}; the crate did not include the zlib text) -----\n\n${ZLIB_LICENSE}`,
      );
    }
    const fileText = parts.length
      ? parts.join("\n\n")
      : missingLicense({ name: crate.name, license: crate.license, authors: crate.authors });
    const home = crate.repository ? `\n${crate.repository}` : "";
    return `${crate.name} ${crate.version}
Declared license: ${crate.license || "(none declared)"}${home}

${fileText}`;
  });
  return `Rust crates in the Windows shell
--------------------------------

These crates are linked into the Windows app. Versions come from
src-tauri/Cargo.lock, filtered with cargo metadata for
x86_64-pc-windows-msvc. Build dependencies and proc-macros are not listed.

${blocks.join("\n\n")}`;
}

function renderPackage(pkg) {
  const meta = JSON.parse(readFileSync(join(pkg.dir, "package.json"), "utf8"));
  const files = licenseFileEntries(pkg.dir);
  const parts = files.map((file) => `----- ${file.name} -----\n\n${file.text.trimEnd()}`);
  if (/Zlib/i.test(pkg.license) && !files.some((file) => /zlib/i.test(file.text))) {
    parts.push(
      `----- zlib license (declared ${pkg.license}; the package did not include the zlib text) -----\n\n${ZLIB_LICENSE}`,
    );
  }
  const fileText = parts.length
    ? parts.join("\n\n")
    : missingLicense({ name: pkg.name, license: pkg.license, authors: authorList(meta) });
  const home = typeof meta.homepage === "string" ? `\n${meta.homepage}` : "";
  const authors = formatAuthors(meta);
  return `${pkg.name} ${pkg.version}
Declared license: ${pkg.license || "(none declared)"}${home}${authors}

${fileText}`;
}

const ZLIB_LICENSE = `This software is provided 'as-is', without any express or implied
warranty. In no event will the authors be held liable for any damages
arising from the use of this software.

Permission is granted to anyone to use this software for any purpose,
including commercial applications, and to alter it and redistribute it
freely, subject to the following restrictions:

1. The origin of this software must not be misrepresented; you must not
   claim that you wrote the original software. If you use this software
   in a product, an acknowledgment in the product documentation would be
   appreciated but is not required.
2. Altered source versions must be plainly marked as such, and must not be
   misrepresented as being the original software.
3. This notice may not be removed or altered from any source distribution.

Jean-loup Gailly
Mark Adler`;

function missingLicense(component) {
  const text = omittedLicenseText(component);
  if (!text) return "This package did not include a license file.";
  return `The published package did not include a license file. Its declared license follows.\n\n${text}`;
}

function authorList(meta) {
  const authors = [];
  if (typeof meta.author === "string") authors.push(meta.author);
  else if (meta.author && typeof meta.author.name === "string") authors.push(meta.author.name);
  if (Array.isArray(meta.contributors)) {
    for (const person of meta.contributors) {
      if (typeof person === "string") authors.push(person);
    }
  }
  return authors;
}

function formatAuthors(meta) {
  const authors = [];
  if (typeof meta.author === "string") authors.push(meta.author);
  else if (meta.author && typeof meta.author.name === "string") authors.push(meta.author.name);
  if (Array.isArray(meta.contributors)) {
    for (const person of meta.contributors) {
      if (typeof person === "string") authors.push(person);
    }
  }
  if (!authors.length) return "";
  return `\nAuthors: ${authors.join("; ")}`;
}

function reservedLine(licenseText) {
  const names = reservedFontNames(licenseText);
  if (names.length === 0) return "none are declared after the copyright notice.";
  return `${names.join(", ")}.`;
}

function requiredPackage(packages, name) {
  const pkg = packages.find((item) => item.name === name);
  if (!pkg) throw new Error(`${name} is not in the shipped JavaScript set.`);
  return pkg;
}

function mozillaCopyright(dir) {
  const head = readFileSync(join(dir, "build", "pdf.mjs"), "utf8").slice(0, 800);
  const match = head.match(/Copyright [^\n*]*/);
  return match ? match[0].trim() : "Copyright Mozilla Foundation";
}

function assertSameFile(left, right, label) {
  if (readText(left) !== readText(right)) {
    throw new Error(`${label} notice in public/ does not match the pdfjs-dist copy.`);
  }
}

function installedNpmPackages(projectRoot) {
  /** @type {{ name: string, version: string, license: string }[]} */
  const found = [];
  walk(join(projectRoot, "node_modules"));
  return found;

  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === ".bin") continue;
      const path = join(dir, entry.name);
      const pkgPath = join(path, "package.json");
      try {
        if (statSync(pkgPath).isFile()) {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
          if (typeof pkg.name === "string") {
            found.push({
              name: pkg.name,
              version: typeof pkg.version === "string" ? pkg.version : "",
              license: licenseId(pkg.license ?? pkg.licenses),
            });
          }
          const nested = join(path, "node_modules");
          try {
            if (statSync(nested).isDirectory()) walk(nested);
          } catch {
            // No nested installs.
          }
          continue;
        }
      } catch {
        // Scoped directory, or a folder that is not a package.
      }
      if (entry.name.startsWith("@")) walk(path);
    }
  }
}

export function loadCargoMetadata(projectRoot) {
  const manifest = join(projectRoot, "src-tauri", "Cargo.toml");
  const args = [
    "metadata",
    "--format-version",
    "1",
    "--locked",
    "--filter-platform",
    "x86_64-pc-windows-msvc",
    "--manifest-path",
    manifest,
  ];
  const attempts = [
    ["cargo", ["+stable", ...args]],
    ["cargo", args],
  ];
  let last = "";
  for (const [command, commandArgs] of attempts) {
    try {
      const stdout = execFileSync(command, commandArgs, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      return JSON.parse(stdout);
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(
    `cargo metadata failed. Install a Rust new enough to read src-tauri/Cargo.lock.\n${last}`,
  );
}

export function loadPdfiumNotices(projectRoot) {
  const pin = loadPin(join(projectRoot, "scripts", "pdfium-pin.json"));
  const scratch = mkdtempSync(join(tmpdir(), "quill-pdfium-notices-"));
  try {
    const archivePath = join(scratch, "pdfium.tgz");
    execFileSync("curl", ["-fsSL", "--retry", "3", "-o", archivePath, pdfiumArchiveUrl(pin)], {
      stdio: "inherit",
    });
    const archive = readFileSync(archivePath);
    assertSha256("PDFium archive", archive, pin.archiveSha256);
    const listing = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8" })
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    assertSafeTarPaths(listing);
    const wanted = listing.filter(
      (entry) =>
        entry === "LICENSE" ||
        entry === "VERSION" ||
        entry === "args.gn" ||
        (entry.startsWith("licenses/") && !entry.endsWith("/")),
    );
    if (!wanted.includes("LICENSE") || !wanted.some((entry) => entry.startsWith("licenses/"))) {
      throw new Error("PDFium archive is missing LICENSE or licenses/.");
    }
    execFileSync("tar", ["-xzf", archivePath, "-C", scratch, "--no-same-owner", ...wanted], {
      stdio: "inherit",
    });
    const files = wanted
      .filter((entry) => entry !== "VERSION" && entry !== "args.gn")
      .map((entry) => ({ name: entry, text: readText(join(scratch, entry)) }));
    const versionFile = readText(join(scratch, "VERSION"));
    const version = pdfiumVersion(versionFile);
    return {
      pin,
      version,
      args: readText(join(scratch, "args.gn")),
      files,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function pdfiumVersion(text) {
  const field = (name) => {
    const match = text.match(new RegExp(`^${name}=(\\d+)$`, "m"));
    return match ? match[1] : "0";
  };
  return `${field("MAJOR")}.${field("MINOR")}.${field("BUILD")}.${field("PATCH")}`;
}

function requireShipped(npmPackages) {
  const names = new Set(npmPackages.map((pkg) => pkg.name));
  const required = [
    "react",
    "react-dom",
    "pdfjs-dist",
    "pdf-lib",
    "@fontsource/newsreader",
    "@fontsource/public-sans",
    "@tanstack/react-router",
    "@tanstack/react-start",
    "@tauri-apps/api",
    "lucide-react",
    "@radix-ui/react-dialog",
  ];
  const missing = required.filter((name) => !names.has(name));
  if (missing.length) {
    throw new Error(`Shipped JavaScript set is missing ${missing.join(", ")}.`);
  }
  for (const name of BUILD_TIME_PACKAGES) {
    if (names.has(name)) throw new Error(`${name} was treated as shipped. It is a build tool.`);
  }
}

function isDirectRun() {
  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(entry).href;
}

if (isDirectRun()) {
  const { text, manifest } = collectNotices();
  requireShipped(manifest.npm.map((pkg) => ({ name: pkg.name })));
  for (const path of OUTPUTS) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  const copyleft = manifest.copyleft;
  console.log(`Wrote ${OUTPUTS.length} copies of the notices (${text.length} bytes).`);
  console.log(
    `JavaScript packages: ${manifest.npm.length}. Rust crates: ${manifest.cargo.length}.`,
  );
  if (copyleft.length) {
    console.log("Copyleft licenses in the shipped app:");
    for (const item of copyleft) console.log(`  ${item.name} ${item.version} ${item.license}`);
  } else {
    console.log("No GPL, AGPL, LGPL, or SSPL license in the shipped JavaScript or Rust set.");
  }
  const weak = manifest.review.filter((item) => licenseClass(item.license) === "weak-copyleft");
  if (weak.length) {
    console.log("Weak copyleft (review, not removed):");
    for (const item of weak) {
      console.log(
        `  ${item.shipped ? "shipped" : "not shipped"} ${item.name} ${item.version} ${item.license}`,
      );
    }
  }
}
