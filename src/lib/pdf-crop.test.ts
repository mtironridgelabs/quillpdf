import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFTextField,
  StandardFonts,
  decodePDFRawStream,
} from "pdf-lib";
import { cropPages } from "./pdf-crop.ts";

const require = createRequire(import.meta.url);
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(
  require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"),
).href;

/** 8×4 JPEG, left half red and right half blue. */
const HALF_JPEG = Uint8Array.from(
  Buffer.from(
    "/9j//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABUAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAAAAYQAAMBAQAAAAAAAAAAAAAAAAAGRMODEQADAQEAAAAAAAAAAAAAAAAACEbEhf/AABEIAAQACAMBEgACEgADEgD/2gAMAwEAAhEDEQA/AJo1R98w1R98yqWWr4+8LLV8feWrDTPVxBhpnq4j/9k=",
    "base64",
  ),
);

async function digitalPage() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText("INSIDE", { x: 200, y: 400, size: 24, font });
  page.drawText("OUTSIDE", { x: 20, y: 40, size: 24, font });
  page.drawRectangle({ x: 220, y: 380, width: 40, height: 40, borderWidth: 2 });
  page.drawRectangle({ x: 10, y: 10, width: 30, height: 30, borderWidth: 1 });
  const outside = doc.context.obj({
    Type: "Annot",
    Subtype: "Text",
    Rect: [12, 12, 36, 36],
    Contents: PDFHexString.fromText("SECRET-OUT"),
  });
  const inside = doc.context.obj({
    Type: "Annot",
    Subtype: "Text",
    Rect: [210, 390, 250, 430],
    Contents: PDFHexString.fromText("SECRET-IN"),
  });
  const outsideRef = doc.context.register(outside);
  const insideRef = doc.context.register(inside);
  page.node.set(PDFName.of("Annots"), doc.context.obj([outsideRef, insideRef]));
  return doc.save();
}

async function pageText(bytes: Uint8Array) {
  const pdf = await pdfjs.getDocument({
    data: bytes.slice(0),
    isEvalSupported: false,
    disableFontFace: true,
  }).promise;
  const parts: string[] = [];
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const content = await page.getTextContent();
    parts.push(content.items.map((item) => ("str" in item ? item.str : "")).join(""));
  }
  await pdf.destroy();
  return parts;
}

async function noteText(bytes: Uint8Array) {
  const pdf = await pdfjs.getDocument({
    data: bytes.slice(0),
    isEvalSupported: false,
    disableFontFace: true,
  }).promise;
  const notes: string[] = [];
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const annots = await page.getAnnotations();
    for (const annot of annots) {
      const contents = annot.contentsObj?.str ?? annot.contents;
      if (typeof contents === "string" && contents) notes.push(contents);
    }
  }
  await pdf.destroy();
  return notes;
}

function decodedStreams(bytes: Uint8Array) {
  return PDFDocument.load(bytes).then((doc) => {
    let text = "";
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      try {
        text += Buffer.from(decodePDFRawStream(obj).decode()).toString("latin1");
      } catch {
        /* Image bytes that are not a content stream. */
      }
    }
    return text;
  });
}

function imageSizes(bytes: Uint8Array) {
  return PDFDocument.load(bytes).then((doc) => {
    const sizes: { width: number; height: number; samples: Uint8Array }[] = [];
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      const subtype = obj.dict.lookup(PDFName.of("Subtype"));
      if (!(subtype instanceof PDFName) || subtype.asString() !== "/Image") continue;
      const width = obj.dict.lookup(PDFName.of("Width"));
      const height = obj.dict.lookup(PDFName.of("Height"));
      if (!(width instanceof PDFNumber) || !(height instanceof PDFNumber)) continue;
      let samples = obj.contents;
      try {
        samples = Uint8Array.from(decodePDFRawStream(obj).decode());
      } catch {
        samples = obj.contents;
      }
      sizes.push({ width: width.asNumber(), height: height.asNumber(), samples });
    }
    return sizes;
  });
}

const crop = { x: 150, y: 300, width: 250, height: 250 };

describe("permanent page crop", () => {
  it("removes text outside the box from search, selection, and extraction", async () => {
    const original = await digitalPage();
    const before = original.slice(0);
    const cropped = await cropPages(original, [0], crop);
    assert.deepEqual(original, before);

    const text = await pageText(cropped.bytes);
    assert.equal(text.length, 1);
    assert.match(text[0] ?? "", /INSIDE/);
    assert.equal((text[0] ?? "").includes("OUTSIDE"), false);

    const streams = await decodedStreams(cropped.bytes);
    assert.equal(streams.includes("OUTSIDE"), false);
    assert.equal(streams.includes("4f555453494445"), false);
    assert.equal(streams.includes("4F555453494445"), false);

    const doc = await PDFDocument.load(cropped.bytes);
    const media = doc.getPage(0).getMediaBox();
    const box = doc.getPage(0).getCropBox();
    assert.equal(media.width, 250);
    assert.equal(media.height, 250);
    assert.equal(box.width, 250);
    assert.equal(box.height, 250);
    assert.equal(streams.includes("0 30 l"), false);
    assert.match(streams, /0 40 l/);
  });

  it("drops annotations outside the box and keeps the ones inside", async () => {
    const cropped = await cropPages(await digitalPage(), [0], crop);
    const notes = await noteText(cropped.bytes);
    assert.deepEqual(notes, ["SECRET-IN"]);
    const raw = Buffer.from(cropped.bytes).toString("latin1");
    assert.equal(raw.includes("SECRET-OUT"), false);
  });

  it("keeps every glyph that falls inside a box cutting through a word", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText("ABCD", { x: 180, y: 400, size: 24, font });
    const cropped = await cropPages(await doc.save(), [0], {
      x: 200,
      y: 300,
      width: 200,
      height: 200,
    });
    const [text] = await pageText(cropped.bytes);
    assert.equal(text?.includes("A"), false);
    assert.match(text ?? "", /BCD/);
  });

  it("crops raster samples on a scanned-style page and a JPEG page", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([100, 100]);
    const width = 10;
    const height = 10;
    const data = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = (y * width + x) * 3;
        const red = x < 5;
        data[index] = red ? 255 : 0;
        data[index + 1] = 0;
        data[index + 2] = red ? 0 : 255;
      }
    }
    const image = doc.context.flateStream(data, {
      Type: "XObject",
      Subtype: "Image",
      Width: width,
      Height: height,
      ColorSpace: "DeviceRGB",
      BitsPerComponent: 8,
    });
    const ref = doc.context.register(image);
    page.node.set(
      PDFName.of("Resources"),
      doc.context.obj({ XObject: doc.context.obj({ Im0: ref }) }),
    );
    page.node.set(
      PDFName.of("Contents"),
      doc.context.stream("q\n100 0 0 100 0 0 cm\n/Im0 Do\nQ\n"),
    );
    const cropped = await cropPages(await doc.save(), [0], { x: 0, y: 0, width: 50, height: 100 });
    const images = await imageSizes(cropped.bytes);
    assert.equal(images.length, 1);
    assert.equal(images[0]?.width, 5);
    assert.equal(images[0]?.height, 10);
    const samples = images[0]?.samples ?? new Uint8Array();
    assert.ok(samples.length >= 15);
    assert.equal(samples[0], 255);
    assert.equal(samples[2], 0);
    assert.equal(
      samples.includes(255) && !samples.some((value, index) => index % 3 === 2 && value > 20),
      true,
    );

    const jpegDoc = await PDFDocument.create();
    const jpegPage = jpegDoc.addPage([80, 40]);
    const embedded = await jpegDoc.embedJpg(HALF_JPEG);
    jpegPage.drawImage(embedded, { x: 0, y: 0, width: 80, height: 40 });
    const jpegCrop = await cropPages(await jpegDoc.save(), [0], {
      x: 0,
      y: 0,
      width: 40,
      height: 40,
    });
    const jpegImages = await imageSizes(jpegCrop.bytes);
    assert.equal(jpegImages.length, 1);
    assert.equal(jpegImages[0]?.width, 4);
    const jpegSamples = jpegImages[0]?.samples ?? new Uint8Array();
    let red = 0;
    let blue = 0;
    for (let index = 0; index + 2 < jpegSamples.length; index += 3) {
      if ((jpegSamples[index] ?? 0) > 200 && (jpegSamples[index + 2] ?? 0) < 40) red += 1;
      if ((jpegSamples[index + 2] ?? 0) > 200 && (jpegSamples[index] ?? 0) < 40) blue += 1;
    }
    assert.ok(red > 0);
    assert.equal(blue, 0);
    const jpegDocAfter = await PDFDocument.load(jpegCrop.bytes);
    assert.equal(jpegDocAfter.getPage(0).getSize().width, 40);
  });

  it("skips a page smaller than the box and leaves that page's text in place", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const large = doc.addPage([612, 792]);
    large.drawText("KEEP", { x: 200, y: 400, size: 24, font });
    large.drawText("DROP", { x: 20, y: 40, size: 24, font });
    const small = doc.addPage([200, 200]);
    small.drawText("SMALL", { x: 20, y: 100, size: 18, font });
    const cropped = await cropPages(await doc.save(), [0, 1], crop);
    assert.deepEqual(cropped.skipped, [2]);
    const text = await pageText(cropped.bytes);
    assert.match(text[0] ?? "", /KEEP/);
    assert.equal((text[0] ?? "").includes("DROP"), false);
    assert.match(text[1] ?? "", /SMALL/);
    const reloaded = await PDFDocument.load(cropped.bytes);
    assert.equal(reloaded.getPage(1).getSize().width, 200);
    assert.equal(reloaded.getPage(0).getSize().width, 250);
  });

  it("removes a form field outside the box and keeps one inside", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    const form = doc.getForm();
    const outside = form.createTextField("Outside");
    outside.setText("FIELD-OUT");
    outside.addToPage(page, { x: 20, y: 40, width: 120, height: 20, font });
    const inside = form.createTextField("Inside");
    inside.setText("FIELD-IN");
    inside.addToPage(page, { x: 200, y: 400, width: 120, height: 20, font });
    const cropped = await cropPages(await doc.save(), [0], crop);
    const loaded = await PDFDocument.load(cropped.bytes);
    const names = loaded
      .getForm()
      .getFields()
      .map((field) => {
        const value = field instanceof PDFTextField ? field.getText() : "";
        return `${field.getName()}=${value ?? ""}`;
      });
    assert.deepEqual(names, ["Inside=FIELD-IN"]);
    const text = await pageText(cropped.bytes);
    assert.equal((text[0] ?? "").includes("FIELD-OUT"), false);
  });

  it("leaves the caller's bytes unchanged when every page is too small", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const original = await doc.save();
    const before = original.slice(0);
    await assert.rejects(
      () => cropPages(original, [0], { x: 0, y: 0, width: 400, height: 400 }),
      /smaller than the crop box/,
    );
    assert.deepEqual(original, before);
  });
});
