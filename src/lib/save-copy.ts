import type { PDFDocumentProxy } from "pdfjs-dist";
import { type FillReport, type FillResult } from "./fill-report.ts";
import { applyFill, type StampField, type StampNote } from "./pdf-fill.ts";
import { rasterStamp } from "./raster-fill.ts";
import { NOTES_ONLY_LOCKED, planSave, type SaveNotice } from "./save-plan.ts";

export type LockedChoice = "fields" | "picture" | "cancel";

export type SavedCopy = { bytes: Uint8Array; notice: SaveNotice; detail?: string; report: FillReport };

const emptyReport: FillReport = { fields: [] };

/** Turn the open document into the bytes that should be written. Null means the user cancelled. */
export async function buildSavedCopy(input: {
  bytes: Uint8Array;
  pdf: PDFDocumentProxy;
  answers: StampField[];
  notes: StampNote[];
  locked: boolean;
  canPdfium: boolean;
  ask: () => Promise<LockedChoice>;
  fillLocked?: (bytes: Uint8Array, fields: StampField[]) => Promise<FillResult>;
}): Promise<SavedCopy | null> {
  const plan = planSave({
    hasAnswers: input.answers.length > 0,
    hasNotes: input.notes.length > 0,
    locked: input.locked,
    canPdfium: input.canPdfium,
  });
  if (plan.kind === "none") return { bytes: input.bytes, notice: "fields", report: emptyReport };
  if (plan.kind === "write") {
    try {
      const filled = await applyFill(input.bytes, input.answers, input.notes);
      return { bytes: filled.bytes, notice: "fields", report: filled.report };
    } catch (error) {
      const picture = await rasterStamp(input.pdf, input.answers, input.notes);
      return {
        bytes: picture.bytes,
        notice: "picture-failed",
        detail: error instanceof Error ? error.message : undefined,
        report: picture.report,
      };
    }
  }
  if (plan.kind === "picture") {
    const picture = await rasterStamp(input.pdf, input.answers, input.notes);
    return {
      bytes: picture.bytes,
      notice: plan.notice,
      report: picture.report,
    };
  }

  let notice: SaveNotice = "locked-fields";
  if (plan.kind === "ask") {
    const choice = await input.ask();
    if (choice === "cancel") return null;
    if (choice === "picture") {
      const picture = await rasterStamp(input.pdf, input.answers, input.notes);
      return {
        bytes: picture.bytes,
        notice: "picture-notes",
        report: picture.report,
      };
    }
    if (input.answers.length === 0) throw new Error(NOTES_ONLY_LOCKED);
    notice = "locked-fields-notes";
  }

  if (!input.fillLocked) {
    const picture = await rasterStamp(input.pdf, input.answers, input.notes);
    return {
      bytes: picture.bytes,
      notice: "picture-browser",
      report: picture.report,
    };
  }
  try {
    const filled = await input.fillLocked(input.bytes, input.answers);
    return { bytes: filled.bytes, notice, report: filled.report };
  } catch (error) {
    const picture = await rasterStamp(input.pdf, input.answers, input.notes);
    return {
      bytes: picture.bytes,
      notice: "picture-failed",
      detail: error instanceof Error ? error.message : undefined,
      report: picture.report,
    };
  }
}
