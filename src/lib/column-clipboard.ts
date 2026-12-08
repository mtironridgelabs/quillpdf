import { columnTextFromPage, type Box, type PageChars } from "./column-select.ts";
import { readPageChars } from "./desktop.ts";

export type ColumnCopyResult =
  { status: "copied"; rows: number; columns: number } | { status: "empty" } | { status: "stale" };

let latest = 0;
let chain: Promise<void> = Promise.resolve();
let cached: { bytes: Uint8Array; page: number; chars: PageChars } | null = null;

/**
 * Read one page locally, keep the characters inside the box, and copy them.
 * A newer drag supersedes an older one before either writes the clipboard.
 */
export function copyColumnSelection(
  bytes: Uint8Array,
  pageIndex: number,
  box: Box,
): Promise<ColumnCopyResult> {
  const id = ++latest;
  const run = chain.then(() => copyNow(bytes, pageIndex, box, id));
  chain = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function copyNow(
  bytes: Uint8Array,
  pageIndex: number,
  box: Box,
  id: number,
): Promise<ColumnCopyResult> {
  if (!Number.isInteger(pageIndex) || pageIndex < 0) {
    throw new Error("That page isn't in this PDF.");
  }
  const page = await loadPage(bytes, pageIndex);
  if (id !== latest) return { status: "stale" };
  const copy = columnTextFromPage(page, box);
  if (!copy) return { status: "empty" };
  await writeClipboard(copy.text);
  if (id !== latest) return { status: "stale" };
  return { status: "copied", rows: copy.rows, columns: copy.columns };
}

async function loadPage(bytes: Uint8Array, page: number): Promise<PageChars> {
  if (cached && cached.bytes === bytes && cached.page === page) return cached.chars;
  const chars = await readPageChars(bytes, page);
  cached = { bytes, page, chars };
  return chars;
}

async function writeClipboard(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // The page read can outlive the drag gesture. The field below still copies locally.
  }
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.left = "-9999px";
  document.body.append(field);
  field.select();
  const copied = document.execCommand("copy");
  field.remove();
  if (!copied) throw new Error("Couldn't copy that column to the clipboard.");
}
