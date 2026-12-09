import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  UPDATER_CONF_FILE,
  UPDATER_PUBKEY_PATH,
  UPDATER_PUBKEY_PLACEHOLDER,
  updaterReleaseErrors,
} from "./updater-release.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function read(path) {
  return readFileSync(join(root, path), "utf8");
}

function assertPinnedActions(workflow) {
  const lines = workflow.split(/\r?\n/);
  let uses = 0;
  for (const line of lines) {
    const match = line.match(/uses:\s*(\S+)/);
    if (!match) continue;
    uses += 1;
    assert.match(match[1], /@[0-9a-f]{40}$/, match[1]);
    assert.match(line, /#\s*(v[\d.]+|stable)\s*$/);
  }
  assert.ok(uses > 0);
}

describe("desktop shell contract", () => {
  const conf = JSON.parse(read(UPDATER_CONF_FILE));
  const pkg = JSON.parse(read("package.json"));
  const cargo = read("src-tauri/Cargo.toml");
  const hooks = read("src-tauri/windows/hooks.nsh");
  const release = read(".github/workflows/release.yml");

  it("keeps version 1.3.0 on the app, the shell, and the npm package", () => {
    assert.equal(conf.version, "1.3.0");
    assert.equal(pkg.version, "1.3.0");
    assert.match(cargo, /^version = "1\.3\.0"$/m);
  });

  it("names the per-user NSIS app Quill", () => {
    assert.equal(conf.productName, "Quill");
    assert.equal(conf.identifier, "com.bridgetowealth.quill");
    assert.deepEqual(conf.bundle.targets, ["nsis"]);
    assert.equal(conf.bundle.windows.nsis.installMode, "currentUser");
    assert.equal(conf.bundle.createUpdaterArtifacts, true);
    assert.equal(conf.app.windows[0].title, "Quill");
  });

  it("does not register a file association that seizes the .pdf default", () => {
    assert.equal(conf.bundle.fileAssociations, undefined);
    assert.equal(hooks.includes("!insertmacro APP_ASSOCIATE"), false);
    assert.match(hooks, /OpenWithProgids/);
    assert.match(hooks, /RegisteredApplications/);
    assert.match(hooks, /NSIS_HOOK_POSTINSTALL/);
    assert.match(hooks, /NSIS_HOOK_POSTUNINSTALL/);
    assert.equal(hooks.includes('Software\\Classes\\.pdf" ""'), false);
  });

  it("points the updater at the GitHub latest.json endpoint and the minisign public key", () => {
    assert.equal(
      conf.plugins.updater.pubkey,
      "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDQwNzcwMEY1RDM2RDUwQUYKUldTdlVHM1Q5UUIzUUpFSUo1OENILzVXVVpOMWEyU3hLN2ZUM1NWdGxpdDdVVkcwRjhGM25xQ3YK",
    );
    assert.equal(conf.plugins.updater.pubkey.includes(UPDATER_PUBKEY_PLACEHOLDER), false);
    assert.deepEqual(conf.plugins.updater.endpoints, [
      "https://github.com/mtironridgelabs/quillpdf/releases/latest/download/latest.json",
    ]);
    assert.equal(UPDATER_PUBKEY_PATH, "plugins.updater.pubkey");
  });

  it("lets a release build send PDF bytes on the IPC channel", () => {
    const csp = conf.app.security.csp;
    const connect = csp
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("connect-src "));
    assert.ok(connect, csp);
    const sources = connect.slice("connect-src ".length).split(/\s+/);
    assert.ok(sources.includes("'self'"));
    assert.ok(sources.includes("blob:"));
    assert.ok(sources.includes("ipc:"));
    assert.ok(sources.includes("http://ipc.localhost"));
    assert.equal(sources.includes("*"), false);
    assert.equal(
      sources.some((source) => source.includes("*")),
      false,
    );
    assert.notEqual(conf.app.windows[0].useHttpsScheme, true);
    assert.equal(conf.app.security.devCsp, null);
  });

  it("opens an OS drop in the shell and listens before the first pull", () => {
    assert.equal(conf.app.windows[0].dragDropEnabled, true);
    const rust = read("src-tauri/src/lib.rs");
    assert.equal(rust.includes("fn queue_pdf_paths"), false);
    assert.equal(rust.includes("queue_pdf_paths,"), false);
    const handler = rust.slice(
      rust.indexOf("fn open_dropped_pdfs"),
      rust.indexOf("fn take_opened_pdf"),
    );
    assert.match(handler, /dropped_pdf_paths\(paths\)/);
    assert.match(handler, /enqueue_pdf_args\(/);
    assert.match(handler, /focus_main\(app\)/);
    assert.match(handler, /emit\("quill-open-pdf"/);
    assert.match(rust, /WindowEvent::DragDrop\(tauri::DragDropEvent::Drop/);
    assert.equal(rust.includes("on_webview_event"), false);
    const run = rust.slice(rust.indexOf("pub fn run()"));
    assert.ok(run.indexOf("on_window_event") > 0);
    const desktop = read("src/lib/desktop.ts");
    assert.equal(desktop.includes("queue_pdf_paths"), false);
    assert.equal(desktop.includes("queueDroppedPdfs"), false);
    const opened = desktop.slice(desktop.indexOf("export async function listenForOpenedPdfs"));
    const listenAt = opened.indexOf('listen("quill-open-pdf"');
    const pullAt = opened.indexOf("await pull()");
    assert.ok(listenAt > 0 && pullAt > listenAt);
    const hoverStart = desktop.indexOf("export async function listenForFileDropHover");
    const hover = desktop.slice(hoverStart, desktop.indexOf("type RawField", hoverStart));
    assert.match(hover, /onDragDropEvent/);
    assert.equal(hover.includes("paths"), false);
    const workspace = read("src/components/quire/workspace.tsx");
    assert.match(workspace, /listenForFileDropHover\(/);
    assert.match(workspace, /setDragging\(hovering\)/);
    assert.match(workspace, /listenForImageDrops\(/);
    assert.equal(workspace.includes("queueDroppedPdfs"), false);
    assert.equal(workspace.includes("claim_image_drop"), false);
    assert.match(read("src/lib/desktop.ts"), /claim_image_drop/);
    assert.match(rust, /fn claim_image_drop/);
    assert.match(rust, /open_dropped_files\(/);
    assert.equal(workspace.includes("dataTransfer.files[0]"), false);
    assert.equal(read("src/components/quire/reader.tsx").includes("dataTransfer.files[0]"), false);
    const vite = read("vite.config.ts");
    assert.match(vite, /@tauri-apps\/api\/webview/);
  });

  it("binds the dev server to loopback", () => {
    assert.match(pkg.scripts.dev, /--host 127\.0\.0\.1/);
    assert.equal(pkg.scripts.dev.includes("0.0.0.0"), false);
    const vite = read("vite.config.ts");
    assert.match(vite, /host: "127\.0\.0\.1"/);
    assert.equal(vite.includes("0.0.0.0"), false);
    assert.match(vite, /@tauri-apps\/api\/window/);
  });

  it("pins every GitHub Action to a commit and fetches PDFium before publishing", () => {
    const fetchAt = release.indexOf("scripts/fetch-pdfium.mjs");
    const actionAt = release.search(/tauri-apps\/tauri-action@[0-9a-f]{40}/);
    assert.ok(fetchAt > 0);
    assert.ok(actionAt > fetchAt);
    assertPinnedActions(release);
    assertPinnedActions(read(".github/workflows/ci.yml"));
  });

  it("runs the PDFium fetch and the Windows shell tests on windows-latest", () => {
    const ci = read(".github/workflows/ci.yml");
    assert.match(ci, /windows-latest/);
    assert.match(ci, /node scripts\/fetch-pdfium\.mjs/);
    assert.match(ci, /scripts\/fetch-pdfium\.test\.mjs/);
    assert.match(ci, /cargo test --locked --manifest-path src-tauri\/Cargo\.toml/);
  });

  it("publishes a Windows release only after the pubkey and signing secret are real", () => {
    assert.match(release, /windows-latest/);
    assert.match(release, /tags:[\s\S]*- "v\*"/);
    assert.match(release, /contents: write/);
    assert.match(release, /includeUpdaterJson: true/);
    assert.match(release, /updaterJsonPreferNsis: true/);
    assert.match(release, /releaseDraft: false/);
    assert.match(release, /TAURI_SIGNING_PRIVATE_KEY/);
    assert.match(release, /TAURI_SIGNING_PRIVATE_KEY_PASSWORD/);
    assert.match(release, /check-updater-release\.mjs/);
    assert.match(release, /fetch-pdfium\.mjs/);
    assert.equal(release.includes("contents: write"), true);
    const jobBlock = release.slice(release.indexOf("jobs:"));
    assert.equal(jobBlock.includes("contents: read"), false);
  });

  it("ships the pinned PDFium DLL beside the app so a locked form can be saved", () => {
    assert.equal(conf.bundle.resources["resources/pdfium.dll"], "pdfium.dll");
    assert.match(cargo, /pdfium-render/);
    assert.match(cargo, /pdfium_8125/);
    assert.match(cargo, /thread_safe/);
    const pin = JSON.parse(read("scripts/pdfium-pin.json"));
    assert.match(pin.chromium, /^[0-9]{3,6}$/);
    assert.match(pin.archiveSha256, /^[0-9a-f]{64}$/);
    assert.match(pin.dllSha256, /^[0-9a-f]{64}$/);
    assert.notEqual(pin.archiveSha256, pin.dllSha256);
    const fetchScript = read("scripts/fetch-pdfium.mjs");
    const pinModule = read("scripts/pdfium-pin.mjs");
    assert.match(fetchScript, /pdfium-pin\.json/);
    assert.match(pinModule, /chromium%2F\$\{checked\.chromium\}/);
    assert.match(pinModule, /pdfium-win-x64\.tgz/);
    assert.equal(fetchScript.includes("too small"), false);
    const rust = read("src-tauri/src/lib.rs");
    const fill = read("src-tauri/src/pdfium_fill.rs");
    const capability = read("src-tauri/capabilities/default.json");
    assert.equal(rust.includes("fill_locked_form"), true);
    assert.equal(rust.includes("fn save_pdf_copy"), true);
    assert.equal(rust.includes("fn write_pdf_file"), false);
    assert.equal(fill.includes("xfa_disabled: 1"), true);
    assert.equal(capability.includes("dialog:allow-save"), false);
    assert.equal(read("src/lib/desktop.ts").includes("save_pdf_copy"), true);
    assert.equal(read("src/lib/desktop.ts").includes("write_pdf_file"), false);
  });

  it("rejects a placeholder pubkey and a missing signing secret", () => {
    const errors = updaterReleaseErrors({
      pubkey: UPDATER_PUBKEY_PLACEHOLDER,
      signingKeyPresent: false,
    });
    assert.equal(errors.length, 2);
    assert.match(errors[0], /src-tauri\/tauri\.conf\.json/);
    assert.match(errors[0], /plugins\.updater\.pubkey/);
    assert.match(errors[1], /TAURI_SIGNING_PRIVATE_KEY/);
    assert.deepEqual(
      updaterReleaseErrors({ pubkey: "real-public-key", signingKeyPresent: true }),
      [],
    );
  });
});
