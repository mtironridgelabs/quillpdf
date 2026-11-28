import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decodePDFRawStream,
  PDFDocument,
  PDFHexString,
  PDFRawStream,
  PDFString,
  StandardFonts,
  type PDFDropdown,
  type PDFOptionList,
} from "pdf-lib";
import { applyFill, type StampField } from "./pdf-fill.ts";

const textField = (name: string, value: string): StampField => ({
  name,
  kind: "text",
  value,
  page: 1,
  rect: [72, 700, 232, 724],
});

function appearanceText(field: PDFDropdown | PDFOptionList) {
  const normal = field.acroField.getWidgets()[0]?.getAppearances()?.normal;
  if (!normal) return "";
  let bytes: Uint8Array | undefined;
  if ("getUnencodedContents" in normal && typeof normal.getUnencodedContents === "function") {
    bytes = (normal.getUnencodedContents as () => Uint8Array)();
  } else if (normal instanceof PDFRawStream) bytes = decodePDFRawStream(normal).decode();
  if (!bytes) return "";
  const raw = Buffer.from(bytes).toString("latin1");
  const parts: string[] = [raw];
  for (const match of raw.matchAll(/\((?:\\.|[^\\)])*\)/g)) {
    parts.push(match[0].slice(1, -1).replace(/\\([()\\])/g, "$1"));
  }
  for (const match of raw.matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
    const hex = match[1].replace(/\s/g, "");
    if (hex.length >= 2 && hex.length % 2 === 0) parts.push(Buffer.from(hex, "hex").toString("latin1"));
  }
  return parts.join("\n");
}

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

  it("keeps the first radio option when its appearance name is 0", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const radio = doc.getForm().createRadioGroup("Plan");
    radio.addOptionToPage("Monthly", page, { x: 72, y: 620, width: 18, height: 18 });
    radio.addOptionToPage("Yearly", page, { x: 72, y: 590, width: 18, height: 18 });
    const filled = await applyFill(await doc.save(), [
      { name: "Plan", kind: "radio", value: "0", page: 1, rect: [72, 620, 90, 638] },
      { name: "Plan", kind: "radio", value: "Off", page: 1, rect: [72, 590, 90, 608] },
    ], []);
    const saved = await PDFDocument.load(filled.bytes);
    assert.equal(saved.getForm().getRadioGroup("Plan").getSelected(), "Monthly");
    assert.equal(filled.report.fields[0]?.status, "written");
    assert.equal(filled.report.fields[0]?.detail, undefined);
  });

  it("still treats 0 as an unchecked checkbox", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const box = doc.getForm().createCheckBox("Agree");
    box.addToPage(page, { x: 72, y: 660, width: 18, height: 18 });
    box.check();
    const filled = await applyFill(await doc.save(), [
      { name: "Agree", kind: "checkbox", value: "0", page: 1, rect: [72, 660, 90, 678] },
    ], []);
    assert.equal((await PDFDocument.load(filled.bytes)).getForm().getCheckBox("Agree").isChecked(), false);
    assert.equal(filled.report.fields[0]?.status, "written");
  });

  it("selects a dropdown or list by its export value or its label", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const form = doc.getForm();
    const color = form.createDropdown("Color");
    color.addToPage(page, { x: 72, y: 540, width: 140, height: 24, font });
    const size = form.createOptionList("Size");
    size.addToPage(page, { x: 72, y: 460, width: 140, height: 48, font });
    const pairs = (field: { acroField: object }, options: [string, string][]) => {
      const acro = field.acroField as {
        setOptions(options: { value: unknown; display: unknown }[]): void;
      };
      acro.setOptions(
        options.map(([exportValue, display]) => ({
          value: PDFString.of(exportValue),
          display: PDFString.of(display),
        })),
      );
    };
    pairs(color, [
      ["r", "Red"],
      ["b", "Blue"],
    ]);
    pairs(size, [
      ["s", "Small"],
      ["l", "Large"],
    ]);
    const bytes = await doc.save();
    const byLabel = await applyFill(bytes, [
      { name: "Color", kind: "dropdown", value: "Blue", page: 1, rect: [72, 540, 212, 564] },
      { name: "Size", kind: "optionlist", value: "Small", page: 1, rect: [72, 460, 212, 508] },
    ], []);
    let saved = await PDFDocument.load(byLabel.bytes);
    const savedColor = saved.getForm().getDropdown("Color");
    assert.deepEqual(savedColor.getSelected(), ["b"]);
    assert.equal(savedColor.isEditable(), false);
    assert.equal(appearanceText(savedColor).includes("Blue"), true);
    assert.deepEqual(saved.getForm().getOptionList("Size").getSelected(), ["s"]);
    assert.equal(byLabel.report.fields.every((field) => field.status === "written"), true);

    const byExport = await applyFill(byLabel.bytes, [
      { name: "Color", kind: "dropdown", value: "r", page: 1, rect: [72, 540, 212, 564] },
      { name: "Size", kind: "optionlist", value: "l", page: 1, rect: [72, 460, 212, 508] },
    ], []);
    saved = await PDFDocument.load(byExport.bytes);
    const exported = saved.getForm().getDropdown("Color");
    assert.deepEqual(exported.getSelected(), ["r"]);
    assert.equal(exported.isEditable(), false);
    assert.equal(appearanceText(exported).includes("Red"), true);
    assert.deepEqual(saved.getForm().getOptionList("Size").getSelected(), ["l"]);
  });

  it("does not leave a choice appearance unchanged when the label cannot be drawn", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const color = doc.getForm().createDropdown("Color");
    color.addOptions(["Red"]);
    color.select("Red");
    color.addToPage(page, { x: 72, y: 540, width: 140, height: 24, font });
    const acro = color.acroField as { setOptions(options: { value: unknown; display: unknown }[]): void };
    acro.setOptions([
      { value: PDFHexString.fromText("r"), display: PDFHexString.fromText("Red") },
      { value: PDFHexString.fromText("jp"), display: PDFHexString.fromText("東京") },
    ]);
    color.select("Red");
    color.updateAppearances(font);
    const filled = await applyFill(await doc.save(), [
      { name: "Color", kind: "dropdown", value: "東京", page: 1, rect: [72, 540, 212, 564] },
    ], []);
    const saved = await PDFDocument.load(filled.bytes);
    const dropdown = saved.getForm().getDropdown("Color");
    assert.deepEqual(dropdown.getSelected(), ["jp"]);
    assert.equal(dropdown.isEditable(), false);
    assert.equal(appearanceText(dropdown).includes("Red"), false);
    const detail = filled.report.fields[0]?.detail ?? "";
    assert.equal(filled.report.fields[0]?.status, "changed");
    assert.match(detail, /on-page text could not be updated/);
    assert.equal(detail.includes("couldn't draw these characters"), false);
  });

  it("paints a mixed-script choice from its drawable letters and keeps a fixed dropdown fixed", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const color = doc.getForm().createDropdown("Color");
    color.addToPage(page, { x: 72, y: 540, width: 140, height: 24, font });
    const acro = color.acroField as { setOptions(options: { value: unknown; display: unknown }[]): void };
    acro.setOptions([
      { value: PDFHexString.fromText("r"), display: PDFHexString.fromText("Red") },
      { value: PDFHexString.fromText("tky"), display: PDFHexString.fromText("Tokyo 東京") },
    ]);
    color.select("Red");
    color.updateAppearances(font);
    assert.equal(color.isEditable(), false);
    const filled = await applyFill(await doc.save(), [
      { name: "Color", kind: "dropdown", value: "Tokyo 東京", page: 1, rect: [72, 540, 212, 564] },
    ], []);
    const saved = await PDFDocument.load(filled.bytes);
    const dropdown = saved.getForm().getDropdown("Color");
    const shown = appearanceText(dropdown);
    assert.deepEqual(dropdown.getSelected(), ["tky"]);
    assert.equal(dropdown.getOptions().includes("Tokyo 東京"), true);
    assert.equal(dropdown.isEditable(), false);
    assert.equal(shown.includes("Tokyo"), true);
    assert.equal(shown.includes("Red"), false);
    assert.equal(filled.report.fields[0]?.status, "changed");
    assert.match(filled.report.fields[0]?.detail ?? "", /on-page text could not be updated/);
    assert.equal((filled.report.fields[0]?.detail ?? "").includes("couldn't draw these characters"), false);
  });

  it("selects a mixed-script list option instead of a stripped prefix", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const color = doc.getForm().createOptionList("Color");
    color.addToPage(page, { x: 72, y: 460, width: 140, height: 48, font });
    const acro = color.acroField as { setOptions(options: { value: unknown; display: unknown }[]): void };
    acro.setOptions([
      { value: PDFHexString.fromText("r"), display: PDFHexString.fromText("Red") },
      { value: PDFHexString.fromText("tky"), display: PDFHexString.fromText("Tokyo 東京") },
    ]);
    color.select("Red");
    const filled = await applyFill(await doc.save({ updateFieldAppearances: false }), [
      { name: "Color", kind: "optionlist", value: "Tokyo 東京", page: 1, rect: [72, 460, 212, 508] },
    ], []);
    const saved = await PDFDocument.load(filled.bytes);
    const list = saved.getForm().getOptionList("Color");
    const shown = appearanceText(list);
    assert.deepEqual(list.getSelected(), ["tky"]);
    assert.equal(list.getOptions().includes("Tokyo 東京"), true);
    assert.equal(shown.includes("Tokyo"), true);
    assert.equal(filled.report.fields[0]?.status, "changed");
    assert.match(filled.report.fields[0]?.detail ?? "", /on-page text could not be updated/);
  });

  it("leaves an invalid choice and its appearance untouched", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const color = doc.getForm().createOptionList("Color");
    color.addToPage(page, { x: 72, y: 460, width: 140, height: 48, font });
    const acro = color.acroField as { setOptions(options: { value: unknown; display: unknown }[]): void };
    acro.setOptions([
      { value: PDFHexString.fromText("r"), display: PDFHexString.fromText("Red") },
      { value: PDFHexString.fromText("b"), display: PDFHexString.fromText("Blue") },
    ]);
    color.select("Red");
    color.updateAppearances(font);
    const before = appearanceText(color);
    assert.equal(before.includes("Red"), true);
    const filled = await applyFill(await doc.save(), [
      { name: "Color", kind: "optionlist", value: "東京", page: 1, rect: [72, 460, 212, 508] },
    ], []);
    const saved = await PDFDocument.load(filled.bytes);
    const list = saved.getForm().getOptionList("Color");
    assert.deepEqual(list.getSelected(), ["Red"]);
    assert.equal(appearanceText(list).includes("Red"), true);
    assert.equal(filled.report.fields[0]?.status, "skipped");
    assert.match(filled.report.fields[0]?.detail ?? "", /isn't on the form/);
  });

  it("reports a tab or form feed instead of failing the save", async () => {
    const bytes = await textForm("City", "Old");
    const value = "A\tB\fC\u000BD";
    const filled = await applyFill(bytes, [textField("City", value)], []);
    assert.equal((await PDFDocument.load(filled.bytes)).getForm().getTextField("City").getText(), value);
    assert.equal(filled.report.fields[0]?.status, "changed");
    assert.match(filled.report.fields[0]?.detail ?? "", /couldn't draw these characters/);
  });

  it("lets a broken file and a missing page reach the caller", async () => {
    await assert.rejects(() => applyFill(new Uint8Array([1, 2, 3, 4]), [], []), /PDF|parse|parse|invalid|Couldn't|couldn't/i);
    const bytes = await textForm("City", "");
    await assert.rejects(() => applyFill(bytes, [], [{ page: 4, x: 10, y: 10, text: "Hi", size: 11 }]));
  });
});
