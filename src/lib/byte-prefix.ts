import { MAX_PDF_BYTES, PDF_TOO_LARGE } from "./pdf-limit.ts";

/**
 * PDF plus a JSON header, shared with the Windows shell.
 * Layout: little-endian u32 JSON byte length, UTF-8 JSON, then the PDF bytes.
 * The shell uses this instead of base64 so a save or locked-form fill does not
 * hold a second encoded copy of the file.
 */
const META_CAP = 32 * 1024 * 1024;

export function packPrefixed(meta: unknown, pdf: Uint8Array, limit = MAX_PDF_BYTES): Uint8Array {
  if (pdf.byteLength > limit) throw new Error(PDF_TOO_LARGE);
  const json = new TextEncoder().encode(JSON.stringify(meta));
  if (json.length > META_CAP) throw new Error("Couldn't read the PDF bytes.");
  const out = new Uint8Array(4 + json.length + pdf.byteLength);
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  out.set(pdf, 4 + json.length);
  return out;
}

export function unpackPrefixed(payload: ArrayBuffer | Uint8Array): { meta: unknown; bytes: Uint8Array } {
  const view = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (view.byteLength < 4) throw new Error("Couldn't read the PDF bytes.");
  const metaLen = new DataView(view.buffer, view.byteOffset, view.byteLength).getUint32(0, true);
  if (metaLen > META_CAP || metaLen > view.byteLength - 4) throw new Error("Couldn't read the PDF bytes.");
  const json = new TextDecoder().decode(view.subarray(4, 4 + metaLen));
  let meta: unknown;
  try {
    meta = JSON.parse(json);
  } catch {
    throw new Error("Couldn't read the PDF bytes.");
  }
  const pdf = new Uint8Array(view.byteLength - 4 - metaLen);
  pdf.set(view.subarray(4 + metaLen));
  return { meta, bytes: pdf };
}
