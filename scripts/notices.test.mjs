import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  cargoDirectDependencies,
  licenseClass,
  noticesForDisplay,
  packageNameFromSpecifier,
  readManifest,
  reservedFontNames,
  sha256Hex,
  shippedCargoPackages,
  shippedNpmPackages,
  specifiersInSource,
} from "./notices.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function read(path) {
  return readFileSync(join(root, path), "utf8");
}

describe("third-party notices", () => {
  it("names a package from an import specifier", () => {
    assert.equal(packageNameFromSpecifier("react"), "react");
    assert.equal(packageNameFromSpecifier("pdfjs-dist/build/pdf.worker.min.mjs?url"), "pdfjs-dist");
    assert.equal(
      packageNameFromSpecifier("@fontsource/public-sans/latin-400.css"),
      "@fontsource/public-sans",
    );
    assert.equal(packageNameFromSpecifier("@tanstack/react-start/client"), "@tanstack/react-start");
    assert.equal(packageNameFromSpecifier("./local"), null);
    assert.equal(packageNameFromSpecifier("node:fs"), null);
  });

  it("skips type-only imports and keeps the modules the app loads", () => {
    const specs = specifiersInSource(`
      import type { PDFDocumentProxy } from "pdfjs-dist";
      import { useState } from "react";
      export type { Foo } from "only-types";
      const loaded = import("pdfjs-dist");
      require("@tauri-apps/api/core");
    `);
    assert.deepEqual(specs.sort(), ["@tauri-apps/api/core", "pdfjs-dist", "react"]);
  });

  it("reads reserved font names from the copyright notice", () => {
    const liberation = read("public/standard_fonts/LICENSE_LIBERATION");
    assert.deepEqual(reservedFontNames(liberation), ["Arimo", "Tinos", "Cousine", "Liberation"]);
    const newsreader = readFileSync(
      join(root, "node_modules/@fontsource/newsreader/LICENSE"),
      "utf8",
    );
    assert.deepEqual(reservedFontNames(newsreader), []);
  });

  it("treats GPL as copyleft and MPL as weak copyleft", () => {
    assert.equal(licenseClass("GPL-3.0-only"), "copyleft");
    assert.equal(licenseClass("AGPL-3.0-or-later"), "copyleft");
    assert.equal(licenseClass("LGPL-2.1-or-later"), "copyleft");
    assert.equal(licenseClass("MPL-2.0"), "weak-copyleft");
    assert.equal(licenseClass("MIT OR Apache-2.0"), "permissive");
    assert.equal(licenseClass("Apache-2.0 WITH LLVM-exception"), "permissive");
  });

  it("drops build dependencies and proc-macros from the Windows shell", () => {
    const metadata = {
      resolve: {
        root: "quill",
        nodes: [
          {
            id: "quill",
            deps: [
              { name: "runtime", pkg: "runtime", dep_kinds: [{ kind: null }] },
              { name: "builder", pkg: "builder", dep_kinds: [{ kind: "build" }] },
            ],
          },
          {
            id: "runtime",
            deps: [
              { name: "macro", pkg: "macro", dep_kinds: [{ kind: null }] },
              { name: "linux-only", pkg: "linux-only", dep_kinds: [{ kind: "dev" }] },
            ],
          },
          { id: "builder", deps: [] },
          { id: "macro", deps: [] },
          { id: "linux-only", deps: [] },
        ],
      },
      packages: [
        { id: "quill", name: "quill", version: "1.0.2", license: null, targets: [], authors: [] },
        {
          id: "runtime",
          name: "runtime",
          version: "1.0.0",
          license: "MIT",
          targets: [{ kind: ["lib"] }],
          authors: [],
        },
        {
          id: "builder",
          name: "builder",
          version: "1.0.0",
          license: "GPL-3.0-only",
          targets: [{ kind: ["lib"] }],
          authors: [],
        },
        {
          id: "macro",
          name: "macro",
          version: "1.0.0",
          license: "MPL-2.0",
          targets: [{ kind: ["proc-macro"] }],
          authors: [],
        },
        {
          id: "linux-only",
          name: "linux-only",
          version: "1.0.0",
          license: "MIT",
          targets: [{ kind: ["lib"] }],
          authors: [],
        },
      ],
    };
    const { shipped, compileOnly } = shippedCargoPackages(metadata);
    assert.deepEqual(
      shipped.map((crate) => crate.name),
      ["runtime"],
    );
    assert.deepEqual(
      compileOnly.map((crate) => crate.name),
      ["macro"],
    );
  });

  it("does not treat proc-macro dependencies as linked into the app", () => {
    const lib = (id) => ({
      id,
      name: id,
      version: "1.0.0",
      license: "MIT OR Apache-2.0",
      targets: [{ kind: ["lib"] }],
      authors: [],
    });
    const macro = (id) => ({
      id,
      name: id,
      version: "1.0.0",
      license: "MIT OR Apache-2.0",
      targets: [{ kind: ["proc-macro"] }],
      authors: [],
    });
    const edge = (pkg) => ({ name: pkg, pkg, dep_kinds: [{ kind: null }] });
    const metadata = {
      resolve: {
        root: "quill",
        nodes: [
          {
            id: "quill",
            deps: [edge("runtime"), edge("serde_derive"), edge("tauri-macros")],
          },
          { id: "runtime", deps: [] },
          { id: "serde_derive", deps: [edge("syn"), edge("quote"), edge("proc-macro2")] },
          { id: "tauri-macros", deps: [edge("tauri-codegen")] },
          { id: "tauri-codegen", deps: [edge("quote")] },
          { id: "syn", deps: [edge("quote"), edge("proc-macro2")] },
          { id: "quote", deps: [edge("proc-macro2")] },
          { id: "proc-macro2", deps: [] },
        ],
      },
      packages: [
        { id: "quill", name: "quill", version: "1.0.2", license: null, targets: [], authors: [] },
        lib("runtime"),
        macro("serde_derive"),
        macro("tauri-macros"),
        lib("tauri-codegen"),
        lib("syn"),
        lib("quote"),
        lib("proc-macro2"),
      ],
    };
    const { shipped } = shippedCargoPackages(metadata);
    assert.deepEqual(
      shipped.map((crate) => crate.name),
      ["runtime"],
    );
  });

  it("keeps Quill's copyright and ships the notices with the installer", () => {
    const readme = read("README.md");
    const copyright = read("COPYRIGHT").trimEnd();
    assert.equal(
      copyright,
      "Copyright (c) 2026 Mike Hixson. All rights reserved.\n\nThis source is published so the installer can be downloaded.\nNo license is granted to copy, modify, or redistribute it.",
    );
    assert.match(
      readme,
      /## Copyright\n\nCopyright \(c\) 2026 Mike Hixson\. All rights reserved\./,
    );
    assert.match(
      readme,
      /No license is granted to copy, modify, or redistribute it\. See \[COPYRIGHT\]\(COPYRIGHT\)\./,
    );
    assert.match(readme, /## Third-party notices/);
    assert.match(readme, /THIRD_PARTY_NOTICES/);
    assert.match(readme, /node scripts\/collect-notices\.mjs/);
    const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
    assert.equal(conf.bundle.resources["resources/THIRD_PARTY_NOTICES"], "THIRD_PARTY_NOTICES");
    assert.equal(conf.bundle.resources["resources/pdfium.dll"], "pdfium.dll");
    assert.match(read("src/components/quire/reader.tsx"), /Licenses/);
    assert.match(read("src/components/quire/licenses-dialog.tsx"), /THIRD_PARTY_NOTICES\.txt/);
  });

  it("matches the JavaScript the app imports and the pinned PDFium archive", () => {
    const notices = read("THIRD_PARTY_NOTICES");
    const manifest = readManifest(notices);
    assert.equal(read("public/THIRD_PARTY_NOTICES.txt"), notices);
    assert.equal(read("src-tauri/resources/THIRD_PARTY_NOTICES"), notices);
    const pin = JSON.parse(read("scripts/pdfium-pin.json"));
    assert.equal(manifest.pdfium.chromium, pin.chromium);
    assert.equal(manifest.pdfium.archiveSha256, pin.archiveSha256);
    assert.equal(manifest.pdfium.dllSha256, pin.dllSha256);
    for (const phrase of [
      "PDFium version: 160.0.8165.0",
      "pdf_enable_v8 = false",
      "pdf_enable_xfa = false",
      "Copyright 2014 The PDFium Authors",
      "Copyright 2014-2025 Benoit Blanchon",
      "The FreeType Project LICENSE",
      "SIL OPEN FONT LICENSE Version 1.1",
      "Reserved font names: Arimo, Tinos, Cousine, Liberation.",
      "Reserved font names: none are declared after the copyright notice.",
      "Copyright 2020 The Newsreader Project Authors",
      "Copyright 2015 The Public Sans Project Authors",
      "Copyright 2024 Mozilla Foundation",
      "Adobe Systems Incorporated",
      "webviewInstallMode to downloadBootstrapper",
      "https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution",
      "Quill does not modify them.",
      "https://crates.io/crates/cssparser/0.37.0",
      "https://crates.io/crates/selectors/0.38.0",
      "https://crates.io/crates/dtoa-short/0.3.5",
      "https://crates.io/crates/option-ext/0.2.0",
      "https://github.com/mtironridgelabs/quillpdf/issues",
      "Copyright (c) 2021 Bill Avery",
      "Copyright (c) 2016 Dropbox, Inc.",
      "Copyright (c) Anton Korzunov",
      "Mozilla Public License Version 2.0",
    ]) {
      assert.ok(notices.includes(phrase), `notices are missing ${phrase}`);
    }
    const live = shippedNpmPackages(root).map(({ name, version, license }) => ({
      name,
      version,
      license,
    }));
    assert.deepEqual(manifest.npm, live);
    assert.equal(
      manifest.cargoLockSha256,
      sha256Hex(readFileSync(join(root, "src-tauri", "Cargo.lock"))),
    );
    for (const name of cargoDirectDependencies(read("src-tauri/Cargo.toml"))) {
      assert.ok(
        manifest.cargo.some((crate) => crate.name === name),
        `${name} is a shell dependency and needs a notice`,
      );
    }
    assert.deepEqual(manifest.copyleft, []);
    for (const item of [...manifest.npm, ...manifest.cargo]) {
      assert.notEqual(licenseClass(item.license), "copyleft", `${item.name} ${item.license}`);
    }
    assert.ok(
      manifest.review.some(
        (item) => item.name === "cssparser" && item.shipped && item.license === "MPL-2.0",
      ),
    );
    assert.ok(
      manifest.review.some((item) => item.name === "lightningcss" && item.shipped === false),
    );
    assert.equal(
      manifest.review.some((item) => /-(linux|win32|darwin)-/.test(item.name)),
      false,
    );
    const foldhash = crateNotice(notices, "foldhash 0.2.0");
    assert.match(foldhash, /Orson Peters/);
    assert.equal(foldhash.includes("Jean-loup Gailly"), false);
    const bytemuck = crateNotice(notices, "bytemuck 1.25.2");
    assert.match(bytemuck, /Lokathor/);
    assert.equal(bytemuck.includes("Jean-loup Gailly"), false);
    assert.ok(
      manifest.review.some(
        (item) => item.name === "pdfium licenses/icu.txt" && item.shipped === false,
      ),
    );
  });

  it("hides the manifest comment in the Licenses view", () => {
    const notices = read("THIRD_PARTY_NOTICES");
    const shown = noticesForDisplay(notices);
    assert.equal(shown.includes("quill-notices-manifest"), false);
    assert.match(shown, /Third-party notices/);
    assert.equal(readManifest(notices).pdfium.chromium, "8165");
  });

  it("matches cargo metadata for the Windows shell when cargo can run offline", () => {
    const cargo = spawnSync("cargo", ["--version"], { encoding: "utf8" });
    if (cargo.error) {
      console.log("skip: cargo is not installed, so the Windows crate list was not rechecked");
      return;
    }
    const manifestPath = join(root, "src-tauri", "Cargo.toml");
    const args = [
      "metadata",
      "--format-version",
      "1",
      "--locked",
      "--offline",
      "--filter-platform",
      "x86_64-pc-windows-msvc",
      "--manifest-path",
      manifestPath,
    ];
    let result = spawnSync("cargo", ["+stable", ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0) {
      result = spawnSync("cargo", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    }
    if (result.status !== 0) {
      const detail = `${result.stderr || ""}${result.stdout || ""}`.trim();
      console.log(
        `skip: cargo metadata could not be run, so the Windows crate list was not rechecked.\n${detail}`,
      );
      return;
    }
    const metadata = JSON.parse(result.stdout);
    const { shipped } = shippedCargoPackages(metadata);
    const manifest = readManifest(read("THIRD_PARTY_NOTICES"));
    for (const name of ["syn", "tauri-codegen", "serde_derive", "tauri-macros"]) {
      assert.equal(
        shipped.some((crate) => crate.name === name),
        false,
        `${name} is compile-time only and must not be listed as linked into the app`,
      );
    }
    assert.deepEqual(
      manifest.cargo.map(({ name, version, license }) => ({ name, version, license })),
      shipped.map(({ name, version, license }) => ({ name, version, license })),
    );
  });
});

function crateNotice(notices, heading) {
  const start = notices.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `notices are missing ${heading}`);
  const declared = notices.indexOf("\nDeclared license:", start + heading.length);
  const nextDeclared = notices.indexOf("\nDeclared license:", declared + 1);
  assert.ok(nextDeclared > declared, `notices have no crate after ${heading}`);
  const boundary = notices.lastIndexOf("\n\n", nextDeclared);
  return notices.slice(start, boundary);
}
