import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { applyFill, type StampField } from "./pdf-fill.ts";

const textField = (name: string, value: string): StampField => ({
  name,
  kind: "text",
  value,
  page: 1,
  rect: [72, 700, 232, 724],
});

async function textForm(name: string, value: string) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const form = doc.getForm();
  const text = form.createTextField(name);
  text.setText(value);
  text.addToPage(page, { x: 72, y: 700, width: 200, height: 24, font });
  return doc.save();
}

describe("pdf fill", () => {
  it("clears a text field and unchecks a checkbox in the saved file", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const form = doc.getForm();
    const text = form.createTextField("City");
    text.setText("ZebraQuillUnique");
    text.addToPage(page, { x: 72, y: 700, width: 200, height: 24, font });
    const box = form.createCheckBox("Agree");
    box.addToPage(page, { x: 72, y: 660, width: 18, height: 18 });
    box.check();
    const bytes = await doc.save();

    const filled = await applyFill(
      bytes,
      [textField("City", ""), { name: "Agree", kind: "checkbox", value: "Off", page: 1, rect: [72, 660, 90, 678] }],
      [],
    );
    const saved = await PDFDocument.load(filled.bytes);
    assert.equal(saved.getForm().getTextField("City").getText() ?? "", "");
    assert.equal(saved.getForm().getCheckBox("Agree").isChecked(), false);
    assert.equal(filled.report.fields.every((field) => field.status === "written"), true);
  });

  it("keeps characters the standard font can draw and reports the ones it cannot", async () => {
    const bytes = await textForm("City", "");
    const value = "Café — 東京";
    const filled = await applyFill(bytes, [textField("City", value)], []);
    const saved = await PDFDocument.load(filled.bytes);
    assert.equal(saved.getForm().getTextField("City").getText(), value);
    const city = filled.report.fields.find((field) => field.name === "City");
    assert.equal(city?.status, "changed");
    assert.match(city?.detail ?? "", /couldn't draw these characters: 東京/);
    assert.equal(city?.detail?.includes("Café"), false);
    assert.equal(city?.detail?.includes("—"), false);
  });

  it("checks a box, selects a radio button and a dropdown, and can clear them", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const form = doc.getForm();
    const box = form.createCheckBox("Agree");
    box.addToPage(page, { x: 72, y: 660, width: 18, height: 18 });
    const radio = form.createRadioGroup("Plan");
    radio.addOptionToPage("Monthly", page, { x: 72, y: 620, width: 18, height: 18 });
    radio.addOptionToPage("Yearly", page, { x: 72, y: 590, width: 18, height: 18 });
    const color = form.createDropdown("Color");
    color.addOptions(["Red", "Blue"]);
    color.addToPage(page, { x: 72, y: 540, width: 120, height: 24, font });
    const bytes = await doc.save();

    const chosen = await applyFill(
      bytes,
      [
        { name: "Agree", kind: "checkbox", value: "Yes", page: 1, rect: [72, 660, 90, 678] },
        { name: "Plan", kind: "radio", value: "Off", page: 1, rect: [72, 620, 90, 638] },
        { name: "Plan", kind: "radio", value: "Yearly", page: 1, rect: [72, 590, 90, 608] },
        { name: "Color", kind: "dropdown", value: "Blue", page: 1, rect: [72, 540, 192, 564] },
      ],
      [],
    );
    const saved = await PDFDocument.load(chosen.bytes);
    assert.equal(saved.getForm().getCheckBox("Agree").isChecked(), true);
    assert.equal(saved.getForm().getRadioGroup("Plan").getSelected(), "Yearly");
    const byAppearance = await applyFill(bytes, [
      { name: "Plan", kind: "radio", value: "1", page: 1, rect: [72, 590, 90, 608] },
    ], []);
    assert.equal((await PDFDocument.load(byAppearance.bytes)).getForm().getRadioGroup("Plan").getSelected(), "Yearly");
    assert.deepEqual(saved.getForm().getDropdown("Color").getSelected(), ["Blue"]);
    assert.equal(chosen.report.fields.every((field) => field.status === "written"), true);

    const cleared = await applyFill(
      chosen.bytes,
      [
        { name: "Agree", kind: "checkbox", value: "Off", page: 1, rect: [72, 660, 90, 678] },
        { name: "Plan", kind: "radio", value: "Off", page: 1, rect: [72, 620, 90, 638] },
        { name: "Plan", kind: "radio", value: "Off", page: 1, rect: [72, 590, 90, 608] },
        { name: "Color", kind: "dropdown", value: "", page: 1, rect: [72, 540, 192, 564] },
      ],
      [],
    );
    const empty = await PDFDocument.load(cleared.bytes);
    assert.equal(empty.getForm().getCheckBox("Agree").isChecked(), false);
    assert.equal(empty.getForm().getRadioGroup("Plan").getSelected(), undefined);
    assert.deepEqual(empty.getForm().getDropdown("Color").getSelected(), []);
  });

  it("names a missing field and still writes the others", async () => {
    const bytes = await textForm("City", "");
    const filled = await applyFill(
      bytes,
      [textField("Missing", "Nope"), textField("City", "Ada")],
      [],
    );
    const saved = await PDFDocument.load(filled.bytes);
    assert.equal(saved.getForm().getTextField("City").getText(), "Ada");
    const missing = filled.report.fields.find((field) => field.name === "Missing");
    assert.equal(missing?.status, "skipped");
    assert.match(missing?.detail ?? "", /couldn't find this field/);
  });

  it("skips a field that is the wrong type instead of throwing away the save", async () => {
    const bytes = await textForm("City", "Ada");
    const filled = await applyFill(bytes, [{ ...textField("City", "Yes"), kind: "checkbox" }], []);
    assert.equal(filled.report.fields[0]?.status, "skipped");
    assert.match(filled.report.fields[0]?.detail ?? "", /isn't a checkbox/);
    assert.equal((await PDFDocument.load(filled.bytes)).getForm().getTextField("City").getText(), "Ada");
  });

  it("keeps the later answer when two boxes share a name", async () => {
    const bytes = await textForm("City", "");
    const filled = await applyFill(bytes, [textField("City", "Ada"), textField("City", "Bea")], []);
    assert.equal((await PDFDocument.load(filled.bytes)).getForm().getTextField("City").getText(), "Bea");
    assert.equal(filled.report.fields[0]?.status, "changed");
    assert.match(filled.report.fields[0]?.detail ?? "", /saved "Bea"/);
  });

  it("shortens text that does not fit the field and says so", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const text = doc.getForm().createTextField("Code");
    text.setMaxLength(4);
    text.addToPage(page, { x: 72, y: 700, width: 80, height: 24, font });
    const filled = await applyFill(await doc.save(), [textField("Code", "Hello")], []);
    assert.equal((await PDFDocument.load(filled.bytes)).getForm().getTextField("Code").getText(), "Hell");
    assert.match(filled.report.fields[0]?.detail ?? "", /only the first 4 characters fit/);
  });

  it("reports a choice that is not on the form and a field type it cannot fill", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const radio = doc.getForm().createRadioGroup("Plan");
    radio.addOptionToPage("Monthly", page, { x: 72, y: 620, width: 18, height: 18 });
    const filled = await applyFill(
      await doc.save(),
      [
        { name: "Plan", kind: "radio", value: "Weekly", page: 1, rect: [72, 620, 90, 638] },
        { name: "Sign", kind: "unsupported", value: "", page: 1, rect: [72, 500, 90, 518] },
      ],
      [],
    );
    assert.equal(filled.report.fields[0]?.status, "skipped");
    assert.match(filled.report.fields[0]?.detail ?? "", /isn't on the form/);
    assert.equal(filled.report.fields[1]?.status, "skipped");
    assert.match(filled.report.fields[1]?.detail ?? "", /isn't supported/);
  });

  it("keeps a text box when some of its characters cannot be drawn", async () => {
    const bytes = await textForm("City", "");
    const filled = await applyFill(bytes, [], [{ page: 1, x: 72, y: 640, text: "Note 東京", size: 11 }]);
    const saved = await PDFDocument.load(filled.bytes);
    const note = saved.getForm().getFields().find((field) => field.getName().startsWith("Quill.Note."));
    assert.ok(note);
    assert.equal(saved.getForm().getTextField(note.getName()).getText(), "Note 東京");
    assert.match(filled.report.fields.find((field) => field.name === "Text box")?.detail ?? "", /東京/);
  });

  it("lets a broken file and a missing page reach the caller", async () => {
    await assert.rejects(() => applyFill(new Uint8Array([1, 2, 3, 4]), [], []), /PDF|parse|parse|invalid|Couldn't|couldn't/i);
    const bytes = await textForm("City", "");
    await assert.rejects(() => applyFill(bytes, [], [{ page: 4, x: 10, y: 10, text: "Hi", size: 11 }]));
  });
});
