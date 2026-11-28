/** Same ceiling as `MAX_PDF_BYTES` in the Windows shell. */
export const MAX_PDF_BYTES = 256 * 1024 * 1024;

/** Shown when a PDF is over the cap. Matches the shell's `too_big_message`. */
export const PDF_TOO_LARGE =
  "This PDF is larger than 256 MB, which is as much as Quill will handle.";

export type SizedPdfFile = {
  size: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
};

/**
 * Read a PDF the user picked. `arrayBuffer` is not called when `size` is over
 * the cap, so the bytes stay on disk and the open document is left alone.
 * Open (`readFile`) and insert (`InsertDialog.choose`) both use this.
 */
export async function readCappedPdfFile(
  file: SizedPdfFile,
  limit = MAX_PDF_BYTES,
): Promise<Uint8Array> {
  if (file.size > limit) throw new Error(PDF_TOO_LARGE);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > limit) throw new Error(PDF_TOO_LARGE);
  return bytes;
}

/** An edit or insert result that would replace the open document. */
export function rejectOversizedPdf(byteLength: number, limit = MAX_PDF_BYTES): void {
  if (byteLength > limit) throw new Error(PDF_TOO_LARGE);
}
