# Quill

Quill is a Windows PDF editor. The UI is React, Vite, and TypeScript. The shell is Tauri. Files stay on this computer. Save a copy writes a new file and never overwrites the original.

## Checks

```sh
npm ci
npm test
npm run lint
npm run typecheck
npm run build
npm run build:desktop
```

`npm run build` is the browser build. `npm run build:desktop` is the static bundle the Windows shell embeds. Releases are built by GitHub Actions on a `v*` tag. The workflow needs the Actions secret `TAURI_SIGNING_PRIVATE_KEY`. Do not commit that key, and do not change the updater public key in `src-tauri/tauri.conf.json` unless the signing key is rotated on purpose.

The package version, `src-tauri/tauri.conf.json` `version`, and `src-tauri/Cargo.toml` `version` stay in lockstep. Do not bump them as part of an unrelated change.

## Layout

- `src/components/quire` and `src/lib` — the editor (open, view, page edits, form fill, locked PDFs, save, print)
- `src-tauri` — the Windows shell, PDFium fill for locked forms, the save dialog, and the updater
- `public/cmaps` and `public/standard_fonts` — pdf.js font data
- `scripts/build-desktop.mjs` and `scripts/dev-desktop.mjs` — desktop Vite
- `scripts/with-app-env.mjs` — launches Vite by its JS entry so a Windows release does not depend on a `.cmd` shim
- `scripts/fetch-pdfium.mjs` and `scripts/check-updater-release.mjs` — the release workflow
