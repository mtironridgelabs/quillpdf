import { unpackPrefixed } from "./byte-prefix.ts";
import { MAX_PDF_BYTES, PDF_TOO_LARGE } from "./pdf-limit.ts";

/** Stop if the shell itself keeps failing, so a broken command cannot spin. */
export const MAX_OPEN_DRAIN_FAILURES = 8;

function invokeBytes(payload: ArrayBuffer | Uint8Array): Uint8Array {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (bytes.byteLength > MAX_PDF_BYTES) throw new Error(PDF_TOO_LARGE);
  return bytes;
}

/**
 * Pull queued PDFs until the queue is empty. One bad file is reported and
 * skipped. The files behind it are still opened.
 */
export async function drainOpenedPdfs(
  take: () => Promise<ArrayBuffer | Uint8Array | null>,
  onOpen: (name: string, bytes: Uint8Array, path: string) => void,
  onError: (error: unknown) => void,
): Promise<void> {
  let failures = 0;
  for (;;) {
    let payload: ArrayBuffer | Uint8Array | null;
    try {
      payload = await take();
      failures = 0;
    } catch (error) {
      onError(error);
      failures += 1;
      if (failures >= MAX_OPEN_DRAIN_FAILURES) break;
      continue;
    }
    if (!payload) break;
    try {
      const unpacked = unpackPrefixed(payload);
      const meta = unpacked.meta;
      const name =
        meta && typeof meta === "object" && "name" in meta
          ? String((meta as { name?: unknown }).name ?? "")
          : "";
      const path =
        meta && typeof meta === "object" && "path" in meta
          ? String((meta as { path?: unknown }).path ?? "")
          : "";
      if (!name || !path) {
        onError(new Error("Quill couldn't read this PDF."));
        continue;
      }
      onOpen(name, invokeBytes(unpacked.bytes), path);
    } catch (error) {
      onError(error);
    }
  }
}
