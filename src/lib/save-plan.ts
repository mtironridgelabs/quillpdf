import { partialFillClause, type FillReport } from "./fill-report.ts";

/** An owner lock (or any encryption pdf.js could still open). pdf-lib cannot rewrite these. */
export function isOwnerLocked(permissions: number[] | null): boolean {
  return permissions != null;
}

export const LOCKED_PAGES =
  "This PDF is locked. Save an unlocked copy to keep the fields, or a flattened copy to paint the answers onto the pages. Then you can change the pages.";

export const LOCKED_PAGES_BROWSER =
  "This PDF is locked. This browser can't change the pages. The Windows app can save an unlocked copy or a flattened copy so you can.";

export const LOCKED_FIELDS =
  "Fill the existing fields. Save a copy keeps them editable. A new text box can only be saved as a picture, because this PDF is locked.";

export const LOCKED_FIELDS_BROWSER =
  "You can type into the fields here. This browser can only save a picture of a locked PDF. The Windows app keeps the existing fields editable.";

export const TEXT_BOX = "Add a text box. Save a copy turns it into a field you can edit later.";

export const TEXT_BOX_LOCKED =
  "This PDF is locked. A new text box can only be saved as a picture. The existing fields can still be saved and edited later.";

export const NOTES_ONLY_LOCKED =
  "The text boxes can't be saved into a locked PDF. Fill an existing field, or save a picture.";

export type SaveNotice =
  | "fields"
  | "locked-fields"
  | "locked-fields-notes"
  | "picture-browser"
  | "picture-notes"
  | "picture-failed";

export type SavePlan =
  | { kind: "none" }
  | { kind: "write" }
  | { kind: "pdfium" }
  | { kind: "ask" }
  | { kind: "picture"; notice: "picture-browser" };

export function planSave(input: {
  hasAnswers: boolean;
  hasNotes: boolean;
  locked: boolean;
  canPdfium: boolean;
}): SavePlan {
  if (!input.hasAnswers && !input.hasNotes) return { kind: "none" };
  if (!input.locked) return { kind: "write" };
  if (input.hasNotes) return { kind: "ask" };
  if (input.canPdfium && input.hasAnswers) return { kind: "pdfium" };
  return { kind: "picture", notice: "picture-browser" };
}

export function releasedCopyName(name: string, flatten: boolean): string {
  const stem = name.replace(/\.pdf$/i, "").trim() || "document";
  return `${stem} (${flatten ? "flattened" : "unlocked"}).pdf`;
}

export function savedCopyMessage(notice: SaveNotice, detail?: string, report?: FillReport): string {
  let message: string;
  switch (notice) {
    case "fields":
      message = "Saved a copy.";
      break;
    case "locked-fields":
      message = "Saved a copy. The fields stay editable.";
      break;
    case "locked-fields-notes":
      message = "Saved a copy. The fields stay editable. The text boxes were left out, because this PDF is locked.";
      break;
    case "picture-browser":
      message = "Saved a picture. This browser can't keep a locked form editable. The Windows app can.";
      break;
    case "picture-notes":
      message = "Saved a picture. It shows the text boxes, but this copy cannot be edited later.";
      break;
    case "picture-failed": {
      const reason = detail?.trim().replace(/\.$/, "") || "Quill couldn't keep the fields";
      message = `Saved a picture. ${reason}. This copy cannot be edited later.`;
      break;
    }
  }
  const partial = partialFillClause(report);
  return partial ? `${message} ${partial}` : message;
}
