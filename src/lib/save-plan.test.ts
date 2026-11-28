import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { saveFollowThrough } from "./fill-report.ts";
import {
  LOCKED_FIELDS,
  LOCKED_FIELDS_BROWSER,
  LOCKED_PAGES,
  LOCKED_PAGES_BROWSER,
  NOTES_ONLY_LOCKED,
  TEXT_BOX_LOCKED,
  isOwnerLocked,
  planSave,
  releasedCopyName,
  savedCopyMessage,
} from "./save-plan.ts";

describe("locked form save", () => {
  it("treats a permission list as an owner lock and null as a normal file", () => {
    assert.equal(isOwnerLocked(null), false);
    assert.equal(isOwnerLocked([4, 256]), true);
  });

  it("writes an unlocked file, and uses PDFium only for a locked file on Windows", () => {
    assert.deepEqual(planSave({ hasAnswers: true, hasNotes: false, locked: false, canPdfium: true }), { kind: "write" });
    assert.deepEqual(planSave({ hasAnswers: false, hasNotes: true, locked: false, canPdfium: false }), { kind: "write" });
    assert.deepEqual(planSave({ hasAnswers: false, hasNotes: false, locked: true, canPdfium: true }), { kind: "none" });
    assert.deepEqual(planSave({ hasAnswers: true, hasNotes: false, locked: true, canPdfium: true }), { kind: "pdfium" });
    assert.deepEqual(planSave({ hasAnswers: true, hasNotes: false, locked: true, canPdfium: false }), {
      kind: "picture",
      notice: "picture-browser",
    });
    assert.deepEqual(planSave({ hasAnswers: true, hasNotes: true, locked: true, canPdfium: true }), { kind: "ask" });
    assert.deepEqual(planSave({ hasAnswers: false, hasNotes: true, locked: true, canPdfium: false }), { kind: "ask" });
  });

  it("explains the choice when a save cannot keep the fields", () => {
    assert.match(LOCKED_PAGES, /unlocked copy/);
    assert.match(LOCKED_PAGES, /flattened copy/);
    assert.match(LOCKED_PAGES_BROWSER, /Windows app/);
    assert.match(LOCKED_FIELDS, /picture/);
    assert.match(LOCKED_FIELDS_BROWSER, /picture/);
    assert.match(TEXT_BOX_LOCKED, /picture/);
    assert.match(NOTES_ONLY_LOCKED, /save a picture/);
    assert.match(savedCopyMessage("locked-fields"), /stay editable/);
    assert.match(savedCopyMessage("locked-fields-notes"), /left out/);
    assert.match(savedCopyMessage("picture-browser"), /Windows app/);
    assert.match(savedCopyMessage("picture-notes"), /cannot be edited later/);
    assert.match(savedCopyMessage("picture-failed", "Quill couldn't find its PDF library."), /PDF library/);
    assert.match(savedCopyMessage("picture-failed", "Quill couldn't find its PDF library."), /cannot be edited later/);
    const partial = savedCopyMessage("fields", undefined, {
      fields: [
        { name: "City", status: "written" },
        { name: "Plan", status: "skipped", detail: "that choice isn't on the form" },
        { name: "Notes", status: "changed", detail: "couldn't draw these characters: 東京" },
      ],
    });
    assert.match(partial, /Saved a copy/);
    assert.match(partial, /Some answers were not written: Plan \(that choice isn't on the form\)/);
    assert.match(partial, /Some answers were changed: Notes \(couldn't draw these characters: 東京\)/);
    assert.equal(partial.includes("City"), false);
    const skipped = saveFollowThrough({
      notice: "fields",
      report: { fields: [{ name: "Plan", status: "skipped", detail: "that choice isn't on the form" }] },
    });
    assert.deepEqual(skipped, { reload: false, markClean: false, allowClose: false });
    const changed = saveFollowThrough({
      notice: "fields",
      report: { fields: [{ name: "City", status: "changed", detail: "couldn't draw these characters: 東京" }] },
    });
    assert.deepEqual(changed, { reload: true, markClean: true, allowClose: false });
    assert.deepEqual(saveFollowThrough({ notice: "fields", report: { fields: [{ name: "City", status: "written" }] } }), {
      reload: true,
      markClean: true,
      allowClose: true,
    });
    assert.equal(saveFollowThrough({ notice: "picture-failed", report: { fields: [] } }).allowClose, false);
    const unlocked = saveFollowThrough({
      notice: "locked-fields",
      report: { fields: [{ name: "City", status: "skipped", detail: "couldn't edit this field" }] },
    });
    assert.deepEqual(unlocked, { reload: false, markClean: false, allowClose: false });
    assert.equal(releasedCopyName("Contract.pdf", false), "Contract (unlocked).pdf");
    assert.equal(releasedCopyName("Contract.PDF", true), "Contract (flattened).pdf");
    assert.equal(releasedCopyName("notes", false), "notes (unlocked).pdf");
  });
});
