import { Encodings, Font, type IFontNames } from "@pdf-lib/standard-fonts";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
  type PDFPage,
} from "pdf-lib";
import { pageHoldsBox, pageIsSmallerThanBox, type CropBox } from "./crop-box.ts";
import { pruneOrphanFields } from "./pdf-ops.ts";
import { LOCKED_PAGES } from "./save-plan.ts";

/**
 * Crop pages by cutting the content down to a rectangle.
 * Text operators outside the box are deleted, so search and extraction cannot
 * find them. Vector paths that miss the box are dropped, and the page is clipped
 * to the box. Image samples that cross the box are rewritten to the overlap when
 * the image can be decoded. Annotations that miss the box are removed.
 * The MediaBox and CropBox both become the rectangle, so the page shrinks to it.
 */

export type CropOutcome = {
  bytes: Uint8Array;
  /** 1-based pages left unchanged because the box does not fit. */
  skipped: number[];
};

type Matrix = [number, number, number, number, number, number];

type Tok =
  | { k: "num"; n: number; raw: string }
  | { k: "name"; name: string; raw: string }
  | { k: "str"; bytes: Uint8Array; raw: string }
  | { k: "arr"; items: Tok[]; raw: string }
  | { k: "dict"; raw: string }
  | { k: "bool"; raw: string }
  | { k: "null"; raw: string }
  | { k: "op"; name: string; raw: string }
  | { k: "inline"; raw: string; width: number; height: number };

type GState = {
  ctm: Matrix;
  charSpacing: number;
  wordSpacing: number;
  horizontalScaling: number;
  leading: number;
  fontKey: string | null;
  fontSize: number;
  rise: number;
};

type FontInfo = {
  bytesPerGlyph: 1 | 2;
  /** Glyph width in 1000-unit em space. */
  widthOf: (code: number) => number;
  vertical: boolean;
};

type Piece = {
  bytes: Uint8Array | null;
  dx: number;
  dy: number;
  ink: number;
  lead?: boolean;
};

const ID: Matrix = [1, 0, 0, 1, 0, 0];
const PAINT = new Set(["S", "s", "f", "F", "f*", "B", "B*", "b", "b*", "n"]);
const PATH = new Set(["m", "l", "c", "v", "y", "h", "re"]);

const STANDARD: Record<string, IFontNames> = {
  Courier: "Courier",
  "Courier-Bold": "Courier-Bold",
  "Courier-Oblique": "Courier-Oblique",
  "Courier-BoldOblique": "Courier-BoldOblique",
  Helvetica: "Helvetica",
  "Helvetica-Bold": "Helvetica-Bold",
  "Helvetica-Oblique": "Helvetica-Oblique",
  "Helvetica-BoldOblique": "Helvetica-BoldOblique",
  "Times-Roman": "Times-Roman",
  "Times-Bold": "Times-Bold",
  "Times-Italic": "Times-Italic",
  "Times-BoldItalic": "Times-BoldItalic",
  Symbol: "Symbol",
  ZapfDingbats: "ZapfDingbats",
};

const standardWidths = new Map<string, number[]>();

export async function cropPages(
  bytes: Uint8Array,
  indices: readonly number[],
  box: CropBox,
): Promise<CropOutcome> {
  if (indices.length === 0) throw new Error("Choose a page to crop.");
  if (!(box.width > 1) || !(box.height > 1)) throw new Error("Drag a larger crop box.");
  const doc = await load(bytes.slice(0));
  const count = doc.getPageCount();
  const targets = [...new Set(indices)];
  for (const index of targets) {
    if (index < 0 || index >= count) throw new Error("That page is outside the document.");
  }
  const skipped: number[] = [];
  const fitting = targets.filter((index) => {
    const media = doc.getPage(index).getMediaBox();
    if (pageHoldsBox(media, box)) return true;
    skipped.push(index + 1);
    return false;
  });
  if (fitting.length === 0) {
    const smaller = targets.some((index) =>
      pageIsSmallerThanBox(doc.getPage(index).getMediaBox(), box),
    );
    throw new Error(
      smaller
        ? "Every page is smaller than the crop box."
        : "The crop box does not fit on the page.",
    );
  }
  const drop: PDFRef[] = [];
  for (const index of fitting) {
    await cropPage(doc, doc.getPage(index), box, drop);
  }
  pruneOrphanFields(doc);
  const live = reachableRefs(doc);
  for (const ref of drop) {
    if (!live.has(ref)) doc.context.delete(ref);
  }
  return { bytes: await doc.save(), skipped: skipped.sort((a, b) => a - b) };
}

async function load(bytes: Uint8Array) {
  try {
    return await PDFDocument.load(bytes, { ignoreEncryption: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/encrypt|password/i.test(message)) throw new Error(LOCKED_PAGES);
    throw new Error("Quill couldn't read that PDF.");
  }
}

async function cropPage(doc: PDFDocument, page: PDFPage, box: CropBox, drop: PDFRef[]) {
  const resources = claimResources(page);
  const previous = contentRefs(page);
  const source = decodePageContent(page);
  const session = new Session(doc, drop);
  const inner = await rewriteContent(source, resources, ID, box, session, 0);
  const clipped = `q\n${num(box.x)} ${num(box.y)} ${num(box.width)} ${num(box.height)} re\nW\nn\n${inner}\nQ\n`;
  const stream = doc.context.flateStream(encodeLatin1(clipped));
  const ref = doc.context.register(stream);
  page.node.set(PDFName.of("Contents"), ref);
  for (const old of previous) drop.push(old);
  sweepUnused(resources, session.used, drop);
  trimAnnotations(page, box, drop);
  const rect = [box.x, box.y, box.x + box.width, box.y + box.height];
  for (const name of ["MediaBox", "CropBox", "BleedBox", "TrimBox", "ArtBox"]) {
    page.node.set(PDFName.of(name), doc.context.obj(rect));
  }
}

function claimResources(page: PDFPage) {
  const context = page.node.context;
  const current = page.node.Resources();
  const resources = current ? current.clone(context) : context.obj({});
  for (const name of [
    "XObject",
    "Font",
    "ExtGState",
    "ColorSpace",
    "Pattern",
    "Shading",
    "Properties",
  ]) {
    const child = resources.lookup(PDFName.of(name));
    if (child instanceof PDFDict || child instanceof PDFArray)
      resources.set(PDFName.of(name), child.clone(context));
  }
  page.node.set(PDFName.of("Resources"), resources);
  return resources;
}

function contentRefs(page: PDFPage) {
  const refs: PDFRef[] = [];
  const push = (item: unknown) => {
    if (item instanceof PDFRef) {
      refs.push(item);
      push(page.node.context.lookup(item));
      return;
    }
    if (item instanceof PDFArray) {
      for (let index = 0; index < item.size(); index++) {
        const child = item.get(index);
        if (child instanceof PDFRef) refs.push(child);
      }
    }
  };
  push(page.node.get(PDFName.of("Contents")));
  return refs;
}

function decodePageContent(page: PDFPage) {
  const contents = page.node.Contents();
  const parts: Uint8Array[] = [];
  const push = (obj: unknown) => {
    if (!(obj instanceof PDFRawStream)) return;
    parts.push(decodeStream(obj));
    parts.push(new Uint8Array([10]));
  };
  if (contents instanceof PDFArray) {
    for (let index = 0; index < contents.size(); index++)
      push(page.node.context.lookup(contents.get(index)));
  } else push(contents);
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function decodeStream(stream: PDFRawStream) {
  const filter = stream.dict.get(PDFName.of("Filter"));
  if (!filter) return stream.contents.slice();
  try {
    return Uint8Array.from(decodePDFRawStream(stream).decode());
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    throw new Error(
      message ? `Quill couldn't crop this page. ${message}` : "Quill couldn't crop this page.",
    );
  }
}

class Session {
  readonly used = new Set<string>();
  readonly fonts = new Map<string, FontInfo>();
  readonly doc: PDFDocument;
  readonly drop: PDFRef[];

  constructor(doc: PDFDocument, drop: PDFRef[]) {
    this.doc = doc;
    this.drop = drop;
  }
}

async function rewriteContent(
  bytes: Uint8Array,
  resources: PDFDict,
  ctm: Matrix,
  box: CropBox,
  session: Session,
  depth: number,
) {
  const ops = groupOps(new Parser(bytes).parse());
  const state: GState = {
    ctm: [...ctm] as Matrix,
    charSpacing: 0,
    wordSpacing: 0,
    horizontalScaling: 100,
    leading: 0,
    fontKey: null,
    fontSize: 0,
    rise: 0,
  };
  const stack: GState[] = [];
  let textMatrix: Matrix = [...ID];
  let lineMatrix: Matrix = [...ID];
  const out: string[] = [];
  let path: Tok[][] | null = null;
  let pathClip = false;
  let pathPoint: [number, number] | null = null;
  let pathStart: [number, number] | null = null;
  let sawPoint = false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const write = (text: string) => out.push(text);
  const emitRaw = (tokens: Tok[]) => {
    const text = tokens.map((token) => token.raw).join(" ");
    if (text) write(`${text}\n`);
  };
  const flushPath = (keep: boolean) => {
    if (!path) return;
    if (keep) for (const tokens of path) emitRaw(tokens);
    path = null;
    pathClip = false;
    sawPoint = false;
    minX = Infinity;
    minY = Infinity;
    maxX = -Infinity;
    maxY = -Infinity;
  };
  const userOf = (x: number, y: number) => apply(state.ctm, x, y);
  const notePoint = (x: number, y: number) => {
    const point = userOf(x, y);
    pathPoint = point;
    sawPoint = true;
    minX = Math.min(minX, point[0]);
    minY = Math.min(minY, point[1]);
    maxX = Math.max(maxX, point[0]);
    maxY = Math.max(maxY, point[1]);
    return point;
  };

  for (const op of ops) {
    if (path && op.name !== "W" && op.name !== "W*" && !PAINT.has(op.name) && !PATH.has(op.name))
      flushPath(true);
    if (PATH.has(op.name)) {
      path ??= [];
      path.push(op.tokens);
      const a = op.args;
      const numAt = (index: number) => (a[index]?.k === "num" ? a[index].n : 0);
      if (op.name === "m") {
        const point = notePoint(numAt(0), numAt(1));
        pathStart = point;
      } else if (op.name === "l") notePoint(numAt(0), numAt(1));
      else if (op.name === "c") {
        notePoint(numAt(0), numAt(1));
        notePoint(numAt(2), numAt(3));
        notePoint(numAt(4), numAt(5));
      } else if (op.name === "v") {
        if (pathPoint) notePoint(pathPoint[0], pathPoint[1]);
        notePoint(numAt(0), numAt(1));
        notePoint(numAt(2), numAt(3));
      } else if (op.name === "y") {
        notePoint(numAt(0), numAt(1));
        notePoint(numAt(2), numAt(3));
      } else if (op.name === "h") {
        if (pathStart) pathPoint = pathStart;
      } else if (op.name === "re") {
        const x = numAt(0);
        const y = numAt(1);
        const w = numAt(2);
        const h = numAt(3);
        notePoint(x, y);
        notePoint(x + w, y);
        notePoint(x + w, y + h);
        notePoint(x, y + h);
        pathStart = userOf(x, y);
      }
      continue;
    }
    if (op.name === "W" || op.name === "W*") {
      if (path) {
        path.push(op.tokens);
        pathClip = true;
      } else emitRaw(op.tokens);
      continue;
    }
    if (PAINT.has(op.name)) {
      if (path) {
        path.push(op.tokens);
        const hits = sawPoint && boxesIntersectLoose(minX, minY, maxX, maxY, box);
        flushPath(pathClip || hits || !sawPoint);
      } else emitRaw(op.tokens);
      continue;
    }

    if (op.name === "q") {
      stack.push(cloneState(state));
      emitRaw(op.tokens);
    } else if (op.name === "Q") {
      const restored = stack.pop();
      if (restored) copyState(state, restored);
      emitRaw(op.tokens);
    } else if (op.name === "cm" && op.args.length >= 6 && op.args.every((arg) => arg.k === "num")) {
      const m = op.args.map((arg) => (arg.k === "num" ? arg.n : 0)) as Matrix;
      state.ctm = multiply(state.ctm, m);
      emitRaw(op.tokens);
    } else if (op.name === "BT") {
      textMatrix = [...ID];
      lineMatrix = [...ID];
      emitRaw(op.tokens);
    } else if (op.name === "ET") {
      emitRaw(op.tokens);
    } else if (op.name === "Tm" && op.args.length >= 6) {
      const m = op.args.slice(0, 6).map((arg) => (arg.k === "num" ? arg.n : 0)) as Matrix;
      textMatrix = m;
      lineMatrix = [...m];
      emitRaw(op.tokens);
    } else if (op.name === "Td" || op.name === "TD") {
      const tx = op.args[0]?.k === "num" ? op.args[0].n : 0;
      const ty = op.args[1]?.k === "num" ? op.args[1].n : 0;
      if (op.name === "TD") state.leading = -ty;
      lineMatrix = translateText(lineMatrix, tx, ty);
      textMatrix = [...lineMatrix];
      emitRaw(op.tokens);
    } else if (op.name === "T*") {
      lineMatrix = translateText(lineMatrix, 0, -state.leading);
      textMatrix = [...lineMatrix];
      emitRaw(op.tokens);
    } else if (op.name === "Tc") {
      state.charSpacing = op.args[0]?.k === "num" ? op.args[0].n : 0;
      emitRaw(op.tokens);
    } else if (op.name === "Tw") {
      state.wordSpacing = op.args[0]?.k === "num" ? op.args[0].n : 0;
      emitRaw(op.tokens);
    } else if (op.name === "Tz") {
      state.horizontalScaling = op.args[0]?.k === "num" ? op.args[0].n : 100;
      emitRaw(op.tokens);
    } else if (op.name === "TL") {
      state.leading = op.args[0]?.k === "num" ? op.args[0].n : 0;
      emitRaw(op.tokens);
    } else if (op.name === "Ts") {
      state.rise = op.args[0]?.k === "num" ? op.args[0].n : 0;
      emitRaw(op.tokens);
    } else if (op.name === "Tf") {
      const font = op.args[0]?.k === "name" ? op.args[0].name : null;
      state.fontKey = font;
      state.fontSize = op.args[1]?.k === "num" ? op.args[1].n : state.fontSize;
      emitRaw(op.tokens);
    } else if (op.name === "Tj" || op.name === "TJ" || op.name === "'" || op.name === '"') {
      const shown = showPieces(op, state, resources, session);
      textMatrix = await emitPieces(shown, textMatrix, state, box, write);
    } else if (op.name === "Do") {
      const name = op.args[0]?.k === "name" ? op.args[0] : null;
      if (!name || depth > 6) {
        if (name) session.used.add(name.name);
        emitRaw(op.tokens);
      } else {
        write(await paintXObject(name, state.ctm, box, resources, session, depth));
      }
    } else if (op.name === "inline") {
      const inline = op.tokens[0];
      if (inline?.k === "inline" && imageMisses(state.ctm, box)) {
        /* The sampled inline image sits fully outside the crop. */
      } else emitRaw(op.tokens);
    } else emitRaw(op.tokens);
  }
  flushPath(true);
  return out.join("");
}

function showPieces(op: Grouped, state: GState, resources: PDFDict, session: Session): Piece[] {
  const font = fontInfo(resources, state.fontKey, session);
  if (op.name === "'") {
    const text = op.args[0]?.k === "str" ? piecesFromBytes(op.args[0].bytes, font, state) : [];
    return [{ bytes: null, dx: 0, dy: 0, ink: 0, lead: true }, ...text];
  }
  if (op.name === '"') {
    const word = op.args[0]?.k === "num" ? op.args[0].n : state.wordSpacing;
    const char = op.args[1]?.k === "num" ? op.args[1].n : state.charSpacing;
    const text =
      op.args[2]?.k === "str"
        ? piecesFromBytes(op.args[2].bytes, font, {
            ...state,
            wordSpacing: word,
            charSpacing: char,
          })
        : [];
    return [{ bytes: null, dx: 0, dy: 0, ink: 0, lead: true }, ...text];
  }
  if (op.name === "TJ" && op.args[0]?.k === "arr") {
    const pieces: Piece[] = [];
    for (const item of op.args[0].items) {
      if (item.k === "num") {
        const dx = (-item.n / 1000) * state.fontSize * (state.horizontalScaling / 100);
        pieces.push({ bytes: null, dx, dy: 0, ink: 0 });
      } else if (item.k === "str") pieces.push(...piecesFromBytes(item.bytes, font, state));
    }
    return pieces;
  }
  if (op.args[0]?.k === "str") return piecesFromBytes(op.args[0].bytes, font, state);
  return [];
}

function piecesFromBytes(bytes: Uint8Array, font: FontInfo, state: GState): Piece[] {
  const step = font.bytesPerGlyph;
  const scale = state.horizontalScaling / 100;
  const pieces: Piece[] = [];
  for (let index = 0; index + step <= bytes.length; index += step) {
    const slice = bytes.subarray(index, index + step);
    const code = step === 2 ? ((slice[0] ?? 0) << 8) | (slice[1] ?? 0) : (slice[0] ?? 0);
    const ink = (font.widthOf(code) / 1000) * state.fontSize * scale;
    const space = step === 1 && code === 32 ? state.wordSpacing * scale : 0;
    const advance = ink + state.charSpacing * scale + space;
    pieces.push({
      bytes: Uint8Array.from(slice),
      dx: font.vertical ? 0 : advance,
      dy: font.vertical ? advance : 0,
      ink,
    });
  }
  return pieces;
}

async function emitPieces(
  pieces: Piece[],
  start: Matrix,
  state: GState,
  box: CropBox,
  write: (text: string) => void,
) {
  let matrix = start;
  let runStart: Matrix | null = null;
  let run: number[] = [];
  const flush = () => {
    if (!runStart || run.length === 0) {
      runStart = null;
      run = [];
      return;
    }
    write(`${matrixText(runStart)} Tm\n${hexBytes(Uint8Array.from(run))} Tj\n`);
    runStart = null;
    run = [];
  };
  for (const piece of pieces) {
    const dy = piece.dy;
    if (piece.lead) {
      flush();
      matrix = translateText(matrix, 0, -state.leading);
      continue;
    }
    if (piece.bytes && piece.bytes.length > 0) {
      const inside = glyphHits(matrix, state, piece.ink, dy, box);
      if (inside) {
        runStart ??= [...matrix] as Matrix;
        for (const byte of piece.bytes) run.push(byte);
      } else flush();
    }
    matrix = translateText(matrix, piece.dx, dy);
  }
  flush();
  write(`${matrixText(matrix)} Tm\n`);
  return matrix;
}

function glyphHits(matrix: Matrix, state: GState, ink: number, dy: number, box: CropBox) {
  const rise = state.rise;
  const height = state.fontSize || 0;
  const width = Math.max(ink, height * 0.01);
  const vertical = dy !== 0 && ink === 0 ? height : width;
  const corners: [number, number][] = [
    [0, -height * 0.25 + rise],
    [vertical, -height * 0.25 + rise],
    [vertical, height * 0.85 + rise],
    [0, height * 0.85 + rise],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of corners) {
    const text = apply(matrix, x, y);
    const user = apply(state.ctm, text[0], text[1]);
    minX = Math.min(minX, user[0]);
    minY = Math.min(minY, user[1]);
    maxX = Math.max(maxX, user[0]);
    maxY = Math.max(maxY, user[1]);
  }
  return boxesIntersectLoose(minX, minY, maxX, maxY, box);
}

function boxesIntersectLoose(minX: number, minY: number, maxX: number, maxY: number, box: CropBox) {
  return minX <= box.x + box.width && maxX >= box.x && minY <= box.y + box.height && maxY >= box.y;
}

function pointInBox(x: number, y: number, box: CropBox) {
  return x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
}

type Grouped = { name: string; args: Tok[]; tokens: Tok[] };

function groupOps(tokens: Tok[]): Grouped[] {
  const ops: Grouped[] = [];
  let args: Tok[] = [];
  for (const token of tokens) {
    if (token.k === "op") {
      ops.push({ name: token.name, args, tokens: [...args, token] });
      args = [];
    } else if (token.k === "inline") {
      ops.push({ name: "inline", args: [], tokens: [token] });
    } else args.push(token);
  }
  return ops;
}

async function paintXObject(
  name: Tok & { k: "name" },
  ctm: Matrix,
  box: CropBox,
  resources: PDFDict,
  session: Session,
  depth: number,
) {
  const xobjects = resources.lookup(PDFName.of("XObject"));
  if (!(xobjects instanceof PDFDict)) {
    session.used.add(name.name);
    return `${name.raw} Do\n`;
  }
  const value = xobjects.get(PDFName.of(name.name));
  const stream = value instanceof PDFRef ? session.doc.context.lookup(value) : value;
  if (!(stream instanceof PDFRawStream)) {
    session.used.add(name.name);
    return `${name.raw} Do\n`;
  }
  const subtype = stream.dict.lookup(PDFName.of("Subtype"));
  const kind = subtype instanceof PDFName ? subtype.asString() : "";
  if (kind === "/Form")
    return paintForm(
      name,
      stream,
      value instanceof PDFRef ? value : null,
      ctm,
      box,
      xobjects,
      session,
      depth,
    );
  if (kind === "/Image")
    return paintImage(
      name,
      stream,
      value instanceof PDFRef ? value : null,
      ctm,
      box,
      xobjects,
      session,
    );
  session.used.add(name.name);
  return `${name.raw} Do\n`;
}

async function paintForm(
  name: Tok & { k: "name" },
  stream: PDFRawStream,
  ref: PDFRef | null,
  ctm: Matrix,
  box: CropBox,
  xobjects: PDFDict,
  session: Session,
  depth: number,
) {
  const matrix = readMatrix(stream.dict, "Matrix") ?? ID;
  const placed = multiply(ctm, matrix);
  const bbox = readRect(stream.dict, "BBox");
  if (bbox && !rectHits(placed, bbox, box)) return "";
  try {
    const formResources = stream.dict.lookup(PDFName.of("Resources"));
    const resources =
      formResources instanceof PDFDict
        ? formResources.clone(session.doc.context)
        : session.doc.context.obj({});
    for (const key of ["XObject", "Font"]) {
      const child = resources.lookup(PDFName.of(key));
      if (child instanceof PDFDict)
        resources.set(PDFName.of(key), child.clone(session.doc.context));
    }
    const inner = await rewriteContent(
      decodeStream(stream),
      resources,
      placed,
      box,
      session,
      depth + 1,
    );
    const next = session.doc.context.flateStream(encodeLatin1(inner));
    for (const [key, value] of stream.dict.entries()) {
      const label = key.asString();
      if (label === "/Length" || label === "/Filter" || label === "/DecodeParms") continue;
      next.dict.set(key, label === "/Resources" ? resources : value);
    }
    sweepUnused(resources, session.used, session.drop);
    const created = session.doc.context.register(next);
    const key = xobjects.uniqueKey("Fm");
    xobjects.set(key, created);
    session.used.add(key.decodeText());
    if (ref) session.drop.push(ref);
    return `${key.asString()} Do\n`;
  } catch {
    session.used.add(name.name);
    return `${name.raw} Do\n`;
  }
}

async function paintImage(
  name: Tok & { k: "name" },
  stream: PDFRawStream,
  ref: PDFRef | null,
  ctm: Matrix,
  box: CropBox,
  xobjects: PDFDict,
  session: Session,
) {
  if (imageMisses(ctm, box)) return "";
  if (imageInside(ctm, box)) {
    session.used.add(name.name);
    return `${name.raw} Do\n`;
  }
  const cropped = await cropImage(stream, ctm, box, session);
  if (!cropped) {
    session.used.add(name.name);
    return `${clipToBox(ctm, box)}${name.raw} Do\nQ\n`;
  }
  const created = session.doc.context.register(cropped.stream);
  const key = xobjects.uniqueKey("Im");
  xobjects.set(key, created);
  session.used.add(key.decodeText());
  if (ref) session.drop.push(ref);
  return `q\n${matrixText(cropped.adjust)} cm\n${key.asString()} Do\nQ\n`;
}

function imageMisses(ctm: Matrix, box: CropBox) {
  return !quadHits(ctm, box);
}

function imageInside(ctm: Matrix, box: CropBox) {
  const corners: [number, number][] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  return corners.every(([x, y]) => {
    const point = apply(ctm, x, y);
    return pointInBox(point[0], point[1], box) || nearBox(point[0], point[1], box);
  });
}

function nearBox(x: number, y: number, box: CropBox) {
  const slack = 0.5;
  return (
    x >= box.x - slack &&
    x <= box.x + box.width + slack &&
    y >= box.y - slack &&
    y <= box.y + box.height + slack
  );
}

function quadHits(ctm: Matrix, box: CropBox) {
  const corners = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ].map(([x, y]) => apply(ctm, x ?? 0, y ?? 0));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of corners) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return boxesIntersectLoose(minX, minY, maxX, maxY, box);
}

function rectHits(ctm: Matrix, rect: CropBox, box: CropBox) {
  const corners: [number, number][] = [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x + rect.width, rect.y + rect.height],
    [rect.x, rect.y + rect.height],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of corners) {
    const point = apply(ctm, x, y);
    minX = Math.min(minX, point[0]);
    minY = Math.min(minY, point[1]);
    maxX = Math.max(maxX, point[0]);
    maxY = Math.max(maxY, point[1]);
  }
  return boxesIntersectLoose(minX, minY, maxX, maxY, box);
}

function clipToBox(ctm: Matrix, box: CropBox) {
  const inv = inverse(ctm);
  if (!inv) return "q\n";
  const corners: [number, number][] = [
    [box.x, box.y],
    [box.x + box.width, box.y],
    [box.x + box.width, box.y + box.height],
    [box.x, box.y + box.height],
  ];
  const points = corners.map(([x, y]) => apply(inv, x, y));
  const [first, ...rest] = points;
  if (!first) return "q\n";
  const lines = rest.map(([x, y]) => `${num(x)} ${num(y)} l`).join(" ");
  return `q\n${num(first[0])} ${num(first[1])} m ${lines} h\nW\nn\n`;
}

type CroppedImage = { stream: PDFRawStream; adjust: Matrix };

async function cropImage(
  stream: PDFRawStream,
  ctm: Matrix,
  box: CropBox,
  session: Session,
): Promise<CroppedImage | null> {
  const inv = inverse(ctm);
  if (!inv) return null;
  const decoded = await decodeImage(stream);
  if (!decoded) return null;
  const user = intersection(imageBounds(ctm), box);
  if (!user) return null;
  const mapped = cornersOf(user).map(([x, y]) => apply(inv, x, y));
  let minU = 1;
  let maxU = 0;
  let minV = 1;
  let maxV = 0;
  for (const [u, v] of mapped) {
    minU = Math.min(minU, u);
    maxU = Math.max(maxU, u);
    minV = Math.min(minV, v);
    maxV = Math.max(maxV, v);
  }
  minU = clamp01(minU);
  maxU = clamp01(maxU);
  minV = clamp01(minV);
  maxV = clamp01(maxV);
  if (maxU - minU < 1e-4 || maxV - minV < 1e-4) return null;
  let col0 = Math.floor(minU * decoded.width);
  let col1 = Math.ceil(maxU * decoded.width);
  let row0 = Math.floor((1 - maxV) * decoded.height);
  let row1 = Math.ceil((1 - minV) * decoded.height);
  col0 = clampInt(col0, 0, decoded.width - 1);
  col1 = clampInt(col1, col0 + 1, decoded.width);
  row0 = clampInt(row0, 0, decoded.height - 1);
  row1 = clampInt(row1, row0 + 1, decoded.height);
  const samples = sliceSamples(
    decoded.samples,
    decoded.width,
    decoded.components,
    col0,
    row0,
    col1,
    row1,
  );
  const u0 = col0 / decoded.width;
  const u1 = col1 / decoded.width;
  const v1 = 1 - row0 / decoded.height;
  const v0 = 1 - row1 / decoded.height;
  const p00 = apply(ctm, u0, v0);
  const p10 = apply(ctm, u1, v0);
  const p01 = apply(ctm, u0, v1);
  const desired: Matrix = [
    p10[0] - p00[0],
    p10[1] - p00[1],
    p01[0] - p00[0],
    p01[1] - p00[1],
    p00[0],
    p00[1],
  ];
  const adjust = multiply(inv, desired);
  const next = session.doc.context.flateStream(samples, {
    Type: "XObject",
    Subtype: "Image",
    Width: col1 - col0,
    Height: row1 - row0,
    BitsPerComponent: 8,
  });
  next.dict.set(PDFName.of("ColorSpace"), decoded.colorSpace);
  return { stream: next, adjust };
}

function imageBounds(ctm: Matrix): CropBox {
  const corners = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ].map(([x, y]) => apply(ctm, x ?? 0, y ?? 0));
  const xs = corners.map((point) => point[0]);
  const ys = corners.map((point) => point[1]);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

function intersection(a: CropBox, b: CropBox): CropBox | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const top = Math.min(a.y + a.height, b.y + b.height);
  if (right - x < 0.01 || top - y < 0.01) return null;
  return { x, y, width: right - x, height: top - y };
}

function cornersOf(box: CropBox): [number, number][] {
  return [
    [box.x, box.y],
    [box.x + box.width, box.y],
    [box.x + box.width, box.y + box.height],
    [box.x, box.y + box.height],
  ];
}

function sliceSamples(
  samples: Uint8Array,
  width: number,
  components: number,
  col0: number,
  row0: number,
  col1: number,
  row1: number,
) {
  const cropW = col1 - col0;
  const cropH = row1 - row0;
  const out = new Uint8Array(cropW * cropH * components);
  for (let row = 0; row < cropH; row++) {
    const src = ((row0 + row) * width + col0) * components;
    out.set(samples.subarray(src, src + cropW * components), row * cropW * components);
  }
  return out;
}

type DecodedImage = {
  width: number;
  height: number;
  components: number;
  samples: Uint8Array;
  colorSpace: PDFName | PDFArray | PDFRef;
};

async function decodeImage(stream: PDFRawStream): Promise<DecodedImage | null> {
  const width = intOf(stream.dict, "Width");
  const height = intOf(stream.dict, "Height");
  if (!width || !height) return null;
  const filters = filterNames(stream.dict);
  const jpeg = filters.includes("/DCTDecode") && filters.every((filter) => filter === "/DCTDecode");
  let samples: Uint8Array;
  let components = colorComponents(stream.dict);
  let colorSpace = colorSpaceOf(stream.dict, components);
  if (jpeg) {
    const decoded = await decodeJpeg(stream.contents);
    if (!decoded) return null;
    samples = decoded.samples;
    components = decoded.components;
    colorSpace = PDFName.of(components === 1 ? "DeviceGray" : "DeviceRGB");
    if (decoded.width !== width || decoded.height !== height) return null;
  } else if (
    filters.some(
      (filter) =>
        filter === "/DCTDecode" || filter === "/JPXDecode" || filter === "/CCITTFaxDecode",
    )
  ) {
    return null;
  } else {
    let raw: Uint8Array;
    try {
      raw = decodeStream(stream);
    } catch {
      return null;
    }
    const bpc =
      intOf(stream.dict, "BitsPerComponent") ||
      (stream.dict.lookup(PDFName.of("ImageMask")) ? 1 : 8);
    const predictor = predictorOf(stream.dict);
    if (predictor >= 10) {
      if (bpc !== 8) return null;
      raw = pngUnpredict(raw, width, height, components, bpc);
    } else if (predictor === 2) {
      if (bpc !== 8) return null;
      raw = tiffUnpredict(raw, width, height, components);
    }
    if (bpc !== 8) raw = expandBits(raw, width, height, components, bpc);
    const expected = width * height * components;
    if (raw.length < expected) return null;
    samples = raw.subarray(0, expected);
  }
  return { width, height, components, samples, colorSpace };
}

async function decodeJpeg(data: Uint8Array) {
  try {
    const mod = await import("pdfjs-dist/image_decoders/pdf.image_decoders.mjs");
    const jpeg = new mod.JpegImage();
    jpeg.parse(data);
    const components = jpeg.numComponents === 1 ? 1 : 3;
    const samples = jpeg.getData({
      width: jpeg.width,
      height: jpeg.height,
      forceRGB: components === 3,
    });
    return {
      width: jpeg.width,
      height: jpeg.height,
      components,
      samples: Uint8Array.from(samples),
    };
  } catch {
    return null;
  }
}

function filterNames(dict: PDFDict) {
  const filter = dict.lookup(PDFName.of("Filter"));
  if (filter instanceof PDFName) return [filter.asString()];
  if (filter instanceof PDFArray) {
    const names: string[] = [];
    for (let index = 0; index < filter.size(); index++) {
      const item = filter.lookup(index);
      if (item instanceof PDFName) names.push(item.asString());
    }
    return names;
  }
  return [];
}

function colorComponents(dict: PDFDict) {
  if (dict.lookup(PDFName.of("ImageMask"))) return 1;
  const space = dict.lookup(PDFName.of("ColorSpace"));
  if (space instanceof PDFName) return componentsOfName(space.asString());
  if (space instanceof PDFArray && space.size() > 0) {
    const first = space.lookup(0);
    if (first instanceof PDFName) {
      const name = first.asString();
      if (name === "/Indexed") return 1;
      if (name === "/ICCBased") {
        const profile = space.lookup(1);
        const stream =
          profile instanceof PDFRawStream
            ? profile
            : profile instanceof PDFRef
              ? dict.context.lookup(profile)
              : undefined;
        if (stream instanceof PDFRawStream) return intOf(stream.dict, "N") || 3;
      }
      if (name === "/CalGray" || name === "/DeviceGray") return 1;
      if (name === "/CalRGB" || name === "/DeviceRGB" || name === "/Lab") return 3;
      if (name === "/DeviceCMYK") return 4;
      if (name === "/DeviceN" || name === "/Separation") return 1;
    }
  }
  return 3;
}

function componentsOfName(name: string) {
  if (name === "/DeviceGray" || name === "/G") return 1;
  if (name === "/DeviceCMYK" || name === "/CMYK") return 4;
  return 3;
}

function colorSpaceOf(dict: PDFDict, components: number): PDFName | PDFArray | PDFRef {
  const space = dict.get(PDFName.of("ColorSpace"));
  if (space instanceof PDFName || space instanceof PDFArray || space instanceof PDFRef)
    return space;
  const looked = dict.lookup(PDFName.of("ColorSpace"));
  if (looked instanceof PDFName || looked instanceof PDFArray) return looked;
  return PDFName.of(
    components === 1 ? "DeviceGray" : components === 4 ? "DeviceCMYK" : "DeviceRGB",
  );
}

function predictorOf(dict: PDFDict) {
  const params = dict.lookup(PDFName.of("DecodeParms"));
  const record = params instanceof PDFArray ? params.lookup(0) : params;
  if (!(record instanceof PDFDict)) return 1;
  return intOf(record, "Predictor") || 1;
}

function pngUnpredict(
  data: Uint8Array,
  width: number,
  height: number,
  components: number,
  bpc: number,
) {
  const bpp = Math.max(1, Math.ceil((components * bpc) / 8));
  const rowBytes = Math.ceil((width * components * bpc) / 8);
  const out = new Uint8Array(height * rowBytes);
  let src = 0;
  for (let row = 0; row < height; row++) {
    const filter = data[src++] ?? 0;
    const start = row * rowBytes;
    for (let column = 0; column < rowBytes; column++) {
      const left = column >= bpp ? (out[start + column - bpp] ?? 0) : 0;
      const up = row > 0 ? (out[start - rowBytes + column] ?? 0) : 0;
      const upLeft = row > 0 && column >= bpp ? (out[start - rowBytes + column - bpp] ?? 0) : 0;
      const raw = data[src++] ?? 0;
      let value = raw;
      if (filter === 1) value = (raw + left) & 255;
      else if (filter === 2) value = (raw + up) & 255;
      else if (filter === 3) value = (raw + Math.floor((left + up) / 2)) & 255;
      else if (filter === 4) value = (raw + paeth(left, up, upLeft)) & 255;
      out[start + column] = value;
    }
  }
  return out;
}

function paeth(left: number, up: number, upLeft: number) {
  const estimate = left + up - upLeft;
  const dl = Math.abs(estimate - left);
  const du = Math.abs(estimate - up);
  const dul = Math.abs(estimate - upLeft);
  if (dl <= du && dl <= dul) return left;
  if (du <= dul) return up;
  return upLeft;
}

function tiffUnpredict(data: Uint8Array, width: number, height: number, components: number) {
  const rowBytes = width * components;
  const out = data.slice(0, height * rowBytes);
  for (let row = 0; row < height; row++) {
    const start = row * rowBytes;
    for (let column = components; column < rowBytes; column++) {
      out[start + column] =
        ((out[start + column] ?? 0) + (out[start + column - components] ?? 0)) & 255;
    }
  }
  return out;
}

function expandBits(
  data: Uint8Array,
  width: number,
  height: number,
  components: number,
  bpc: number,
) {
  const out = new Uint8Array(width * height * components);
  const rowBytes = Math.ceil((width * components * bpc) / 8);
  const max = (1 << bpc) - 1;
  let dest = 0;
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width * components; column++) {
      const bit = column * bpc;
      const byte = data[row * rowBytes + (bit >> 3)] ?? 0;
      const shift = 8 - bpc - (bit & 7);
      const value = (byte >> shift) & max;
      out[dest++] = Math.round((value / max) * 255);
    }
  }
  return out;
}

function fontInfo(resources: PDFDict, key: string | null, session: Session): FontInfo {
  const fallback: FontInfo = { bytesPerGlyph: 1, widthOf: () => 500, vertical: false };
  if (!key) return fallback;
  const cached = session.fonts.get(key);
  if (cached) return cached;
  const fonts = resources.lookup(PDFName.of("Font"));
  const value = fonts instanceof PDFDict ? fonts.get(PDFName.of(key)) : undefined;
  const dict = value instanceof PDFRef ? session.doc.context.lookup(value) : value;
  const info = dict instanceof PDFDict ? readFont(dict, session) : fallback;
  session.fonts.set(key, info);
  return info;
}

function readFont(dict: PDFDict, session: Session): FontInfo {
  const subtype = dict.lookup(PDFName.of("Subtype"));
  const kind = subtype instanceof PDFName ? subtype.asString() : "";
  if (kind === "/Type0") return readType0(dict, session);
  const widths = dict.lookup(PDFName.of("Widths"));
  const first = intOf(dict, "FirstChar") ?? 0;
  const missing = missingWidth(dict);
  if (widths instanceof PDFArray) {
    return {
      bytesPerGlyph: 1,
      vertical: false,
      widthOf: (code) => {
        const index = code - first;
        if (index < 0 || index >= widths.size()) return missing;
        const value = widths.lookup(index);
        return value instanceof PDFNumber ? value.asNumber() : missing;
      },
    };
  }
  const base = dict.lookup(PDFName.of("BaseFont"));
  const table = base instanceof PDFName ? standardWidthTable(base.decodeText()) : null;
  if (table)
    return { bytesPerGlyph: 1, vertical: false, widthOf: (code) => table[code] ?? missing };
  return { bytesPerGlyph: 1, vertical: false, widthOf: () => missing || 500 };
}

function readType0(dict: PDFDict, session: Session): FontInfo {
  const encoding = dict.lookup(PDFName.of("Encoding"));
  const encodingName = encoding instanceof PDFName ? encoding.asString() : "";
  const vertical = encodingName === "/Identity-V";
  const kids = dict.lookup(PDFName.of("DescendantFonts"));
  const kidRef = kids instanceof PDFArray ? kids.get(0) : undefined;
  const kid = kidRef instanceof PDFRef ? session.doc.context.lookup(kidRef) : kidRef;
  const descendant = kid instanceof PDFDict ? kid : undefined;
  const widths = descendant ? cidWidths(descendant) : new Map<number, number>();
  const missing = descendant ? (intOf(descendant, "DW") ?? 1000) : 1000;
  return {
    bytesPerGlyph: 2,
    vertical,
    widthOf: (code) => widths.get(code) ?? missing,
  };
}

function cidWidths(dict: PDFDict) {
  const map = new Map<number, number>();
  const array = dict.lookup(PDFName.of("W"));
  if (!(array instanceof PDFArray)) return map;
  let index = 0;
  while (index < array.size()) {
    const start = array.lookup(index);
    if (!(start instanceof PDFNumber)) break;
    const next = array.lookup(index + 1);
    if (next instanceof PDFArray) {
      for (let offset = 0; offset < next.size(); offset++) {
        const width = next.lookup(offset);
        if (width instanceof PDFNumber) map.set(start.asNumber() + offset, width.asNumber());
      }
      index += 2;
    } else if (next instanceof PDFNumber) {
      const width = array.lookup(index + 2);
      if (width instanceof PDFNumber) {
        for (let code = start.asNumber(); code <= next.asNumber(); code++)
          map.set(code, width.asNumber());
      }
      index += 3;
    } else break;
  }
  return map;
}

function missingWidth(dict: PDFDict) {
  const descriptor = dict.lookup(PDFName.of("FontDescriptor"));
  if (descriptor instanceof PDFDict) return intOf(descriptor, "MissingWidth") ?? 0;
  return 0;
}

function standardWidthTable(base: string) {
  const bare = base.includes("+") ? base.slice(base.indexOf("+") + 1) : base;
  const cached = standardWidths.get(bare);
  if (cached) return cached;
  const fontName = STANDARD[bare];
  if (!fontName) return null;
  const font = Font.load(fontName);
  const encoding =
    bare === "Symbol"
      ? Encodings.Symbol
      : bare === "ZapfDingbats"
        ? Encodings.ZapfDingbats
        : Encodings.WinAnsi;
  const table = Array.from({ length: 256 }, () => 0);
  for (const codePoint of encoding.supportedCodePoints) {
    const glyph = encoding.encodeUnicodeCodePoint(codePoint);
    table[glyph.code] = font.getWidthOfGlyph(glyph.name) || 0;
  }
  standardWidths.set(bare, table);
  return table;
}

function trimAnnotations(page: PDFPage, box: CropBox, drop: PDFRef[]) {
  const annots = page.node.Annots();
  if (!annots) return;
  const kept = PDFArray.withContext(page.node.context);
  for (let index = 0; index < annots.size(); index++) {
    const value = annots.get(index);
    const dict = value instanceof PDFRef ? page.node.context.lookup(value) : value;
    if (!(dict instanceof PDFDict)) {
      kept.push(value!);
      continue;
    }
    const rect = readRect(dict, "Rect");
    if (
      rect &&
      !boxesIntersectLoose(rect.x, rect.y, rect.x + rect.width, rect.y + rect.height, box)
    ) {
      if (value instanceof PDFRef) drop.push(value);
      collectRefs(dict, drop);
      continue;
    }
    kept.push(value!);
  }
  page.node.set(PDFName.of("Annots"), kept);
}

function collectRefs(obj: PDFDict | PDFArray | PDFStream, drop: PDFRef[]) {
  if (obj instanceof PDFStream) {
    collectRefs(obj.dict, drop);
    return;
  }
  if (obj instanceof PDFArray) {
    for (let index = 0; index < obj.size(); index++) {
      const value = obj.get(index);
      if (value instanceof PDFRef) drop.push(value);
    }
    return;
  }
  for (const [, value] of obj.entries()) {
    if (value instanceof PDFRef) drop.push(value);
    else if (value instanceof PDFDict || value instanceof PDFArray || value instanceof PDFStream)
      collectRefs(value, drop);
  }
}

function sweepUnused(resources: PDFDict, used: Set<string>, drop: PDFRef[]) {
  const xobjects = resources.lookup(PDFName.of("XObject"));
  if (!(xobjects instanceof PDFDict)) return;
  for (const [key, value] of [...xobjects.entries()]) {
    if (used.has(key.decodeText())) continue;
    if (value instanceof PDFRef) drop.push(value);
    xobjects.delete(key);
  }
}

function reachableRefs(doc: PDFDocument) {
  const seen = new Set<PDFRef>();
  const visit = (obj: unknown) => {
    if (!obj || typeof obj !== "object") return;
    if (obj instanceof PDFRef) {
      if (seen.has(obj)) return;
      seen.add(obj);
      visit(doc.context.lookup(obj));
      return;
    }
    if (obj instanceof PDFStream) {
      visit(obj.dict);
      return;
    }
    if (obj instanceof PDFArray) {
      for (let index = 0; index < obj.size(); index++) visit(obj.get(index));
      return;
    }
    if (obj instanceof PDFDict) {
      for (const [, value] of obj.entries()) visit(value);
    }
  };
  visit(doc.catalog);
  visit(doc.context.trailerInfo.Info);
  return seen;
}

function readMatrix(dict: PDFDict, key: string): Matrix | null {
  const array = dict.lookup(PDFName.of(key));
  if (!(array instanceof PDFArray) || array.size() < 6) return null;
  const values: number[] = [];
  for (let index = 0; index < 6; index++) {
    const value = array.lookup(index);
    if (!(value instanceof PDFNumber)) return null;
    values.push(value.asNumber());
  }
  return values as Matrix;
}

function readRect(dict: PDFDict, key: string): CropBox | null {
  const array = dict.lookup(PDFName.of(key));
  if (!(array instanceof PDFArray) || array.size() < 4) return null;
  const values: number[] = [];
  for (let index = 0; index < 4; index++) {
    const value = array.lookup(index);
    if (!(value instanceof PDFNumber)) return null;
    values.push(value.asNumber());
  }
  const x1 = values[0] ?? 0;
  const y1 = values[1] ?? 0;
  const x2 = values[2] ?? 0;
  const y2 = values[3] ?? 0;
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  };
}

function intOf(dict: PDFDict, key: string) {
  const value = dict.lookup(PDFName.of(key));
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function multiply(left: Matrix, right: Matrix): Matrix {
  const [a1, b1, c1, d1, e1, f1] = left;
  const [a2, b2, c2, d2, e2, f2] = right;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function inverse(m: Matrix): Matrix | null {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-12) return null;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

function translateText(matrix: Matrix, tx: number, ty: number): Matrix {
  return multiply(matrix, [1, 0, 0, 1, tx, ty]);
}

function cloneState(state: GState): GState {
  return { ...state, ctm: [...state.ctm] };
}

function copyState(target: GState, source: GState) {
  target.ctm = [...source.ctm];
  target.charSpacing = source.charSpacing;
  target.wordSpacing = source.wordSpacing;
  target.horizontalScaling = source.horizontalScaling;
  target.leading = source.leading;
  target.fontKey = source.fontKey;
  target.fontSize = source.fontSize;
  target.rise = source.rise;
}

function matrixText(m: Matrix) {
  return `${m.map(num).join(" ")}`;
}

function num(value: number) {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 10000) / 10000;
  if (Object.is(rounded, -0)) return "0";
  return String(rounded);
}

function hexBytes(bytes: Uint8Array) {
  let out = "<";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return `${out}>`;
}

function encodeLatin1(text: string) {
  const out = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) out[index] = text.charCodeAt(index) & 255;
  return out;
}

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

function clampInt(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

class Parser {
  private i = 0;
  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  parse(): Tok[] {
    const tokens: Tok[] = [];
    while (this.i < this.bytes.length) {
      this.skip();
      if (this.i >= this.bytes.length) break;
      const start = this.i;
      const token = this.token(true);
      if (!token) break;
      if (this.i === start) this.i += 1;
      tokens.push(token);
    }
    return tokens;
  }

  private token(top: boolean): Tok | null {
    this.skip();
    if (this.i >= this.bytes.length) return null;
    const c = this.bytes[this.i] ?? 0;
    if (this.isNumberStart(c)) return this.number();
    if (c === 47) return this.name();
    if (c === 40) return this.literal();
    if (c === 60) return (this.bytes[this.i + 1] ?? 0) === 60 ? this.dict() : this.hex();
    if (c === 91) return this.array();
    if (c === 93 || c === 62) {
      this.i += 1;
      return null;
    }
    const word = this.word();
    if (!word) return null;
    if (word.name === "true" || word.name === "false") return { k: "bool", raw: word.raw };
    if (word.name === "null") return { k: "null", raw: word.raw };
    if (top && word.name === "BI") return this.inlineImage();
    if (!top) return { k: "name", name: word.name, raw: `/${word.raw}` };
    return { k: "op", name: word.name, raw: word.raw };
  }

  private skip() {
    const bytes = this.bytes;
    while (this.i < bytes.length) {
      const c = bytes[this.i] ?? 0;
      if (c === 37) {
        while (this.i < bytes.length && bytes[this.i] !== 10 && bytes[this.i] !== 13) this.i += 1;
        continue;
      }
      if (!isWs(c)) break;
      this.i += 1;
    }
  }

  private isNumberStart(c: number) {
    if (c >= 48 && c <= 57) return true;
    if (c === 46) return (this.bytes[this.i + 1] ?? 0) >= 48 && (this.bytes[this.i + 1] ?? 0) <= 57;
    if (c === 43 || c === 45) {
      const next = this.bytes[this.i + 1] ?? 0;
      if (next >= 48 && next <= 57) return true;
      return (
        next === 46 && (this.bytes[this.i + 2] ?? 0) >= 48 && (this.bytes[this.i + 2] ?? 0) <= 57
      );
    }
    return false;
  }

  private number(): Tok {
    const start = this.i;
    if ((this.bytes[this.i] ?? 0) === 43 || (this.bytes[this.i] ?? 0) === 45) this.i += 1;
    while ((this.bytes[this.i] ?? 0) >= 48 && (this.bytes[this.i] ?? 0) <= 57) this.i += 1;
    if ((this.bytes[this.i] ?? 0) === 46) {
      this.i += 1;
      while ((this.bytes[this.i] ?? 0) >= 48 && (this.bytes[this.i] ?? 0) <= 57) this.i += 1;
    }
    const raw = latin1(this.bytes.subarray(start, this.i));
    return { k: "num", n: Number(raw), raw };
  }

  private name(): Tok {
    const start = this.i;
    this.i += 1;
    let name = "";
    while (
      this.i < this.bytes.length &&
      !isWs(this.bytes[this.i] ?? 0) &&
      !isDelim(this.bytes[this.i] ?? 0)
    ) {
      if (
        (this.bytes[this.i] ?? 0) === 35 &&
        isHex(this.bytes[this.i + 1] ?? 0) &&
        isHex(this.bytes[this.i + 2] ?? 0)
      ) {
        name += String.fromCharCode(
          parseInt(latin1(this.bytes.subarray(this.i + 1, this.i + 3)), 16),
        );
        this.i += 3;
      } else {
        name += String.fromCharCode(this.bytes[this.i] ?? 0);
        this.i += 1;
      }
    }
    return { k: "name", name, raw: latin1(this.bytes.subarray(start, this.i)) };
  }

  private literal(): Tok {
    const start = this.i;
    this.i += 1;
    const out: number[] = [];
    let depth = 1;
    while (this.i < this.bytes.length && depth > 0) {
      const c = this.bytes[this.i++] ?? 0;
      if (c === 92) {
        const escaped = this.bytes[this.i++] ?? 0;
        if (escaped === 110) out.push(10);
        else if (escaped === 114) out.push(13);
        else if (escaped === 116) out.push(9);
        else if (escaped === 98) out.push(8);
        else if (escaped === 102) out.push(12);
        else if (escaped === 40 || escaped === 41 || escaped === 92) out.push(escaped);
        else if (escaped === 10) {
          /* line continuation */
        } else if (escaped === 13) {
          if ((this.bytes[this.i] ?? 0) === 10) this.i += 1;
        } else if (escaped >= 48 && escaped <= 55) {
          let octal = String.fromCharCode(escaped);
          for (
            let extra = 0;
            extra < 2 && (this.bytes[this.i] ?? 0) >= 48 && (this.bytes[this.i] ?? 0) <= 55;
            extra++
          ) {
            octal += String.fromCharCode(this.bytes[this.i++] ?? 0);
          }
          out.push(parseInt(octal, 8) & 255);
        } else out.push(escaped);
      } else if (c === 40) {
        depth += 1;
        out.push(c);
      } else if (c === 41) {
        depth -= 1;
        if (depth > 0) out.push(c);
      } else out.push(c);
    }
    return {
      k: "str",
      bytes: Uint8Array.from(out),
      raw: latin1(this.bytes.subarray(start, this.i)),
    };
  }

  private hex(): Tok {
    const start = this.i;
    this.i += 1;
    let hex = "";
    while (this.i < this.bytes.length && (this.bytes[this.i] ?? 0) !== 62) {
      const c = this.bytes[this.i++] ?? 0;
      if (!isWs(c)) hex += String.fromCharCode(c);
    }
    if ((this.bytes[this.i] ?? 0) === 62) this.i += 1;
    if (hex.length % 2 === 1) hex += "0";
    const bytes = new Uint8Array(hex.length / 2);
    for (let index = 0; index < bytes.length; index++)
      bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    return { k: "str", bytes, raw: latin1(this.bytes.subarray(start, this.i)) };
  }

  private array(): Tok {
    const start = this.i;
    this.i += 1;
    const items: Tok[] = [];
    while (this.i < this.bytes.length) {
      this.skip();
      if ((this.bytes[this.i] ?? 0) === 93) {
        this.i += 1;
        break;
      }
      const mark = this.i;
      const item = this.token(false);
      if (!item) break;
      if (this.i === mark) this.i += 1;
      else items.push(item);
    }
    return { k: "arr", items, raw: latin1(this.bytes.subarray(start, this.i)) };
  }

  private dict(): Tok {
    const start = this.i;
    this.i += 2;
    while (
      this.i < this.bytes.length &&
      !((this.bytes[this.i] ?? 0) === 62 && (this.bytes[this.i + 1] ?? 0) === 62)
    ) {
      this.skip();
      if ((this.bytes[this.i] ?? 0) === 62 && (this.bytes[this.i + 1] ?? 0) === 62) break;
      const mark = this.i;
      this.token(false);
      this.token(false);
      if (this.i === mark) this.i += 1;
    }
    if ((this.bytes[this.i] ?? 0) === 62) this.i += 2;
    return { k: "dict", raw: latin1(this.bytes.subarray(start, this.i)) };
  }

  private word() {
    const start = this.i;
    const c = this.bytes[this.i] ?? 0;
    if (c === 39 || c === 34) {
      this.i += 1;
      const raw = latin1(this.bytes.subarray(start, this.i));
      return { name: raw, raw };
    }
    if (!isAlpha(c)) return null;
    this.i += 1;
    while (isAlphaNum(this.bytes[this.i] ?? 0) || (this.bytes[this.i] ?? 0) === 42) this.i += 1;
    const raw = latin1(this.bytes.subarray(start, this.i));
    return { name: raw, raw };
  }

  private inlineImage(): Tok {
    const start = this.i - 2;
    const dict = new Map<string, Tok>();
    while (this.i < this.bytes.length) {
      this.skip();
      const word = this.peekWord();
      if (word === "ID") {
        this.word();
        if (isWs(this.bytes[this.i] ?? 0)) this.i += 1;
        break;
      }
      const key = this.token(false);
      const value = this.token(false);
      if (key?.k === "name" && value) dict.set(key.name, value);
      else if (this.i < this.bytes.length) this.i += 1;
    }
    const widthTok = dict.get("W");
    const heightTok = dict.get("H");
    const bpcTok = dict.get("BPC");
    const width = widthTok?.k === "num" ? widthTok.n : 0;
    const height = heightTok?.k === "num" ? heightTok.n : 0;
    const bpc = bpcTok?.k === "num" ? bpcTok.n : 8;
    const cs = dict.get("CS");
    const colorName = cs?.k === "name" ? cs.name : "RGB";
    const colors = colorName === "G" || colorName === "Gray" ? 1 : colorName === "CMYK" ? 4 : 3;
    const filtered = dict.has("F");
    if (!filtered && width > 0 && height > 0) {
      const row = Math.ceil((width * colors * bpc) / 8);
      const length = row * height;
      this.i = Math.min(this.bytes.length, this.i + length);
      this.skip();
      if (latin1(this.bytes.subarray(this.i, this.i + 2)) === "EI") this.i += 2;
    } else {
      while (this.i + 1 < this.bytes.length) {
        if (
          isWs(this.bytes[this.i - 1] ?? 0) &&
          (this.bytes[this.i] ?? 0) === 69 &&
          (this.bytes[this.i + 1] ?? 0) === 73
        ) {
          const after = this.bytes[this.i + 2] ?? 0;
          if (this.i + 2 >= this.bytes.length || isWs(after) || isDelim(after)) {
            this.i += 2;
            break;
          }
        }
        this.i += 1;
      }
    }
    return {
      k: "inline",
      raw: latin1(this.bytes.subarray(Math.max(0, start), this.i)),
      width,
      height,
    };
  }

  private peekWord() {
    const saved = this.i;
    this.skip();
    const word = this.word();
    this.i = saved;
    return word?.name ?? "";
  }
}

function isWs(c: number) {
  return c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
}

function isDelim(c: number) {
  return (
    c === 40 ||
    c === 41 ||
    c === 60 ||
    c === 62 ||
    c === 91 ||
    c === 93 ||
    c === 123 ||
    c === 125 ||
    c === 47 ||
    c === 37
  );
}

function isAlpha(c: number) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAlphaNum(c: number) {
  return isAlpha(c) || (c >= 48 && c <= 57);
}

function isHex(c: number) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function latin1(bytes: Uint8Array) {
  let out = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return out;
}
