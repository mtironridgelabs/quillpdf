import { packPrefixed, unpackPrefixed } from "./byte-prefix.ts";
import type { PageChars } from "./column-select.ts";
import { dropClientPoint, type ImagePageChoice } from "./image-drop.ts";
import { drainOpenedPdfs } from "./open-queue.ts";
import { type FillReport, type FillResult, type FillStatus } from "./fill-report.ts";
import { invokeMessage } from "./invoke-message.ts";
import { MAX_PDF_BYTES, PDF_TOO_LARGE } from "./pdf-limit.ts";

/**
 * True only for `npm run build:desktop` / `dev:desktop`. The web build replaces
 * this with false and drops the desktop UI.
 */
export const desktopShell = import.meta.env.VITE_QUILL_DESKTOP === "1";

const DEFAULT_APPS_KEY = "quill.defaultAppsPrompt";

export function shouldPromptForDefaultApps(): boolean {
  if (!desktopShell || typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem(DEFAULT_APPS_KEY) !== "seen";
  } catch {
    return false;
  }
}

export function dismissDefaultAppsPrompt(): void {
  try {
    localStorage.setItem(DEFAULT_APPS_KEY, "seen");
  } catch {
    // Private mode can reject storage. The prompt may show again next launch.
  }
}

function invokeBytes(payload: ArrayBuffer | Uint8Array): Uint8Array {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (bytes.byteLength > MAX_PDF_BYTES) throw new Error(PDF_TOO_LARGE);
  return bytes;
}

export async function listenForOpenedPdfs(
  onOpen: (name: string, bytes: Uint8Array, path: string) => void,
  onError: (error: unknown) => void = () => {},
): Promise<() => void> {
  if (!desktopShell) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  const { invoke } = await import("@tauri-apps/api/core");

  let pulling = false;
  let again = false;

  const pull = async () => {
    if (pulling) {
      again = true;
      return;
    }
    pulling = true;
    try {
      do {
        again = false;
        await drainOpenedPdfs(() => invoke<ArrayBuffer | null>("take_opened_pdf"), onOpen, onError);
      } while (again);
    } finally {
      pulling = false;
    }
  };

  // Listen first. A drop or a second launch during the first pull sets `again`
  // and is not missed between the pull and the subscription.
  const unlisten = await listen("quill-open-pdf", () => {
    void pull();
  });
  await pull();
  return unlisten;
}

/**
 * Outline while files are dragged over the window, and report the pointer in
 * CSS pixels. The shell opens the drop. This listener ignores file names.
 */
export async function listenForFileDropHover(
  onHover: (hovering: boolean, point: { x: number; y: number } | null) => void,
): Promise<() => void> {
  if (!desktopShell) return () => {};
  const { getCurrentWebview } = await import("@tauri-apps/api/webview");
  return getCurrentWebview().onDragDropEvent((event) => {
    const kind = event.payload.type;
    if (kind === "enter" || kind === "over") {
      const scale = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
      onHover(true, dropClientPoint(event.payload.position, scale));
      return;
    }
    if (kind === "leave" || kind === "drop") onHover(false, null);
  });
}

export type ImageDropNotice = { id: number; x: number; y: number };

export type ImageClaim = { count: number; skipped: number; message: string };

/** The shell read a JPG/PNG drop. `id` is the batch it is holding. */
export async function listenForImageDrops(
  onDrop: (drop: ImageDropNotice) => void,
): Promise<() => void> {
  if (!desktopShell) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<ImageDropNotice>("quill-image-drop", (event) => {
    const drop = event.payload;
    if (!drop || !Number.isFinite(drop.id)) return;
    onDrop({
      id: drop.id,
      x: Number.isFinite(drop.x) ? drop.x : 0,
      y: Number.isFinite(drop.y) ? drop.y : 0,
    });
  });
}

export async function claimImageDrop(id: number): Promise<ImageClaim> {
  if (!desktopShell) throw new Error("Image pages are only available in the Windows app.");
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    const claim = await invoke<ImageClaim>("claim_image_drop", { id });
    return {
      count: Number.isFinite(claim?.count) ? claim.count : 0,
      skipped: Number.isFinite(claim?.skipped) ? claim.skipped : 0,
      message: typeof claim?.message === "string" ? claim.message : "",
    };
  } catch (error) {
    throw new Error(invokeMessage(error, "Quill couldn't read those images."));
  }
}

/** Turn a claimed image batch into PDF bytes. The shell already read the files. */
export async function composeImagePdf(request: {
  id: number;
  mode: ImagePageChoice;
  pageWidth?: number;
  pageHeight?: number;
}): Promise<Uint8Array> {
  if (!desktopShell) throw new Error("Image pages are only available in the Windows app.");
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    const payload = await invoke<ArrayBuffer>("compose_image_pdf", request);
    const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    if (bytes.byteLength > MAX_PDF_BYTES) throw new Error(PDF_TOO_LARGE);
    return bytes;
  } catch (error) {
    throw new Error(invokeMessage(error, "Quill couldn't make a PDF from those images."));
  }
}

export async function discardImageDrop(id: number): Promise<void> {
  if (!desktopShell) return;
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    await invoke("discard_image_drop", { id });
  } catch {
    // The batch is already gone, or the shell is closing.
  }
}

type RawField = { name?: string; status?: string; detail?: string };

function fillStatus(status: string | undefined): FillStatus {
  if (status === "written" || status === "skipped" || status === "changed") return status;
  return "skipped";
}

function fillResult(bytes: Uint8Array, fields: RawField[] | undefined): FillResult {
  const report: FillReport = {
    fields: (fields ?? []).map((field) => ({
      name: field.name?.trim() || "Unnamed field",
      status: fillStatus(field.status),
      detail: field.detail?.trim() || undefined,
    })),
  };
  return { bytes, report };
}

function resultFromPacked(payload: ArrayBuffer | Uint8Array): FillResult {
  const unpacked = unpackPrefixed(payload);
  const meta = unpacked.meta;
  const fields =
    meta && typeof meta === "object" && "fields" in meta
      ? (meta as { fields?: RawField[] }).fields
      : undefined;
  return fillResult(invokeBytes(unpacked.bytes), fields);
}

function fieldPayload(fields: Array<{ name: string; kind: string; value: string }>) {
  return fields.map((field) => ({ name: field.name, kind: field.kind, value: field.value }));
}

/** Keep the fields on an owner-locked PDF. The Windows app does this. The browser cannot. */
export async function fillLockedForm(
  bytes: Uint8Array,
  fields: Array<{ name: string; kind: string; value: string }>,
): Promise<FillResult> {
  if (!desktopShell)
    throw new Error("Keeping a locked form editable is only available in the Windows app.");
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    const packed = packPrefixed({ fields: fieldPayload(fields) }, bytes);
    const payload = await invoke<ArrayBuffer>("fill_locked_form", packed);
    return resultFromPacked(payload);
  } catch (error) {
    throw new Error(invokeMessage(error, "Quill couldn't fill this locked form."));
  }
}

/** Drop an owner lock. Flatten paints the fields onto the pages first. Windows only. */
export async function releaseLockedForm(
  bytes: Uint8Array,
  fields: Array<{ name: string; kind: string; value: string }>,
  flatten: boolean,
): Promise<FillResult> {
  if (!desktopShell) throw new Error("Removing a lock is only available in the Windows app.");
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    const packed = packPrefixed({ fields: fieldPayload(fields), flatten }, bytes);
    const payload = await invoke<ArrayBuffer>("release_locked_form", packed);
    return resultFromPacked(payload);
  } catch (error) {
    throw new Error(invokeMessage(error, "Quill couldn't save that copy."));
  }
}

/** Close the window without asking again. Used after the unsaved-changes dialog. */
export async function destroyWindow(): Promise<void> {
  if (!desktopShell) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().destroy();
}

/**
 * Tell the shell which originals are open. An empty list means none.
 * `generation` lets a newer note win if an open and a close overlap.
 * The shell uses this only to refuse saving over those files. It is not the write path.
 */
export async function noteOpenPdf(
  paths: readonly (string | null)[],
  generation: number,
): Promise<void> {
  if (!desktopShell) return;
  const list = paths.filter(
    (path): path is string => typeof path === "string" && path.trim() !== "",
  );
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    await invoke("note_open_pdf", { paths: list, generation });
  } catch (error) {
    throw new Error(
      invokeMessage(error, "Quill couldn't protect the original PDF from being overwritten."),
    );
  }
}

/**
 * Native save dialog, owned by the shell. The page never chooses the path.
 * Returns the chosen path, or null when the user cancels.
 * A shell error is thrown as an Error whose message is the text the user should see.
 */
export async function savePdfWithDialog(
  bytes: Uint8Array,
  filename: string,
): Promise<string | null> {
  if (!desktopShell) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  const suggested = filename.toLowerCase().endsWith(".pdf") ? filename : `${filename}.pdf`;
  try {
    return await invoke<string | null>(
      "save_pdf_copy",
      packPrefixed({ filename: suggested }, bytes),
    );
  } catch (error) {
    throw new Error(
      invokeMessage(error, "Couldn't save the PDF. The file you chose was not changed."),
    );
  }
}

/** Character boxes for one page, from PDFium. Page indexes start at 0. Windows only. */
export async function readPageChars(bytes: Uint8Array, page: number): Promise<PageChars> {
  if (!desktopShell) {
    throw new Error("Column copy reads the page with PDFium, which is only in the Windows app.");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<PageChars>("page_chars", packPrefixed({ page }, bytes));
  } catch (error) {
    throw new Error(invokeMessage(error, "Quill couldn't read the text on this page."));
  }
}

export async function openDefaultApps(): Promise<void> {
  if (!desktopShell) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_default_apps");
}

export async function checkAndInstallUpdate(): Promise<"none" | "installed"> {
  if (!desktopShell) throw new Error("Updates are only available in the Windows app.");
  const { check } = await import("@tauri-apps/plugin-updater");
  const { relaunch } = await import("@tauri-apps/plugin-process");
  const update = await check();
  if (!update) return "none";
  await update.downloadAndInstall();
  await relaunch();
  return "installed";
}
