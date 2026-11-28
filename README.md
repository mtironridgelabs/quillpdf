# Quill

Quill is a Windows app for reading and editing PDFs. Files stay on this computer. The original file is never overwritten. Save a copy writes a new one.

The current installer is the [latest release](https://github.com/mtironridgelabs/quillpdf/releases/latest).

## Install

Download `Quill_*_x64-setup.exe` from that release and run it.

The install is per user and does not ask for an administrator password. Quill appears in Open with. It does not change the default PDF app. On first launch, a button opens the Windows default-apps page if you want to choose Quill yourself.

To update, open Quill with no file open and choose Update.

## What it does

- Open a PDF, including from Explorer
- Reorder, rotate, insert, extract, and remove pages
- Fit the page or the width, and zoom
- Present a page and mark it up
- Fill existing form fields, and add a text box
- Print
- Save a copy

A password-protected PDF is refused.

A PDF that is locked with restrictions, but has no password, can still have its existing fields filled. Save an unlocked copy to keep those fields editable, or a flattened copy to paint the answers onto the pages. A new text box on a locked PDF can only be saved as a picture.

Leaving forms mode keeps the answers on the page. They are written into a file only when you save a copy.

## Build

Releases are built by GitHub Actions on `windows-latest` when a `v*` tag is pushed. The workflow downloads PDFium, checks it, then signs the installer. It needs the Actions secret `TAURI_SIGNING_PRIVATE_KEY`. Do not commit that key.

The PDFium pin is `scripts/pdfium-pin.json`: the chromium build, the SHA-256 of `pdfium-win-x64.tgz`, and the SHA-256 of `bin/pdfium.dll` inside that archive. That file is the only place to change them. `node scripts/fetch-pdfium.mjs` deletes `src-tauri/resources/pdfium.dll` and exits with an error if either hash differs. It does not keep a previous download.

To bump the pin:

1. Pick a `chromium/<build>` release from [bblanchon/pdfium-binaries](https://github.com/bblanchon/pdfium-binaries/releases).
2. Set `archiveSha256` from the `sha256:` digest of asset `pdfium-win-x64.tgz` on the GitHub release API (`assets[].digest` for tag `chromium/<build>`).
3. Download that asset, confirm the SHA-256 matches the digest, extract `bin/pdfium.dll`, and set `dllSha256` to that file's SHA-256.
4. Edit only `scripts/pdfium-pin.json`, then run `node scripts/fetch-pdfium.mjs`.

The Rust crate still binds PDFium API 8125 (`pdfium_8125` in `src-tauri/Cargo.toml`), which is the newest API in pdfium-render 0.9.5. The DLL pin is newer: 8125 is PDFium 158.0.8125.0, before the use-after-free fixed in Chrome 158.0.8127.36. Before moving past the current DLL, compare the new archive's public headers with the ones those bindings were built from. The headers in the 8125 and 8165 `pdfium-win-x64.tgz` archives match.

Local checks that do not need Windows:

```sh
npm ci
npm test
npm run typecheck
```

## Copyright

Copyright (c) 2026 Mike Hixson. All rights reserved.

This source is published so the installer can be downloaded. No license is granted to copy, modify, or redistribute it. See [COPYRIGHT](COPYRIGHT).

## Third-party notices

Quill includes other people's software. Those parts stay under their own licenses. The notices are in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES). The Windows installer copies that file next to Quill, and Licenses on the start screen shows it.

Refresh the notices after a dependency change or a PDFium pin change with `node scripts/collect-notices.mjs`. The top of THIRD_PARTY_NOTICES says what that command reads.
