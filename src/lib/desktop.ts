import { base64ToBytes, bytesToBase64 } from "@/lib/desktop-bytes";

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

type OpenedPdf = { name: string; base64: string; path: string };

export async function listenForOpenedPdfs(
  onOpen: (name: string, bytes: Uint8Array, path: string) => void,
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
        for (;;) {
          const next = await invoke<OpenedPdf | null>("take_opened_pdf");
          if (!next) break;
          onOpen(next.name, base64ToBytes(next.base64), next.path);
        }
      } while (again);
    } finally {
      pulling = false;
    }
  };

  await pull();
  return listen("quill-open-pdf", () => {
    void pull();
  });
}

/** Keep the fields on an owner-locked PDF. The Windows app does this. The browser cannot. */
export async function fillLockedForm(
  bytes: Uint8Array,
  fields: Array<{ name: string; kind: string; value: string }>,
): Promise<Uint8Array> {
  if (!desktopShell)
    throw new Error("Keeping a locked form editable is only available in the Windows app.");
  const { invoke } = await import("@tauri-apps/api/core");
  const base64 = await invoke<string>("fill_locked_form", {
    base64: bytesToBase64(bytes),
    fields: fields.map((field) => ({ name: field.name, kind: field.kind, value: field.value })),
  });
  return base64ToBytes(base64);
}

/** Drop an owner lock. Flatten paints the fields onto the pages first. Windows only. */
export async function releaseLockedForm(
  bytes: Uint8Array,
  fields: Array<{ name: string; kind: string; value: string }>,
  flatten: boolean,
): Promise<Uint8Array> {
  if (!desktopShell) throw new Error("Removing a lock is only available in the Windows app.");
  const { invoke } = await import("@tauri-apps/api/core");
  const base64 = await invoke<string>("release_locked_form", {
    base64: bytesToBase64(bytes),
    fields: fields.map((field) => ({ name: field.name, kind: field.kind, value: field.value })),
    flatten,
  });
  return base64ToBytes(base64);
}

/** Close the window without asking again. Used after the unsaved-changes dialog. */
export async function destroyWindow(): Promise<void> {
  if (!desktopShell) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().destroy();
}

/**
 * Tell the shell which file is on screen, or null when the open file has no path.
 * `generation` lets a newer note win if an open and a close overlap.
 * The shell uses this only to refuse saving over that file. It is not the write path.
 */
export async function noteOpenPdf(path: string | null, generation: number): Promise<void> {
  if (!desktopShell) return;
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    await invoke("note_open_pdf", { path, generation });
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
    return await invoke<string | null>("save_pdf_copy", {
      filename: suggested,
      base64: bytesToBase64(bytes),
    });
  } catch (error) {
    throw new Error(
      invokeMessage(error, "Couldn't save the PDF. The file you chose was not changed."),
    );
  }
}

function invokeMessage(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  return fallback;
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
