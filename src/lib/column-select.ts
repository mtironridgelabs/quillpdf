/**
 * Group character boxes into clipboard text.
 * One column is one value per line. Several columns are tab-separated, so a paste
 * lands in Excel or Sheets. Coordinates are the page view: origin at the top left,
 * y downward, measured in PDF points.
 */

export type Glyph = {
  text: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
};

export type Box = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};

/** One PDFium character. `bottom` and `top` use PDF space, origin at the bottom left. */
export type PageChar = {
  text: string;
  left: number;
  bottom: number;
  right: number;
  top: number;
};

export type PageChars = {
  width: number;
  height: number;
  chars: PageChar[];
};

export type ColumnCopy = {
  text: string;
  rows: number;
  columns: number;
};

type Bounds = { left: number; right: number; top: number; bottom: number };

/** A gap this many median glyph widths wide is a space between words, not a new column. */
const WORD_GAP = 0.28;
/** An empty vertical band this many median glyph widths wide separates columns. */
const COLUMN_GAP = 1.15;

export function columnCopyMessage(rows: number, columns: number): string {
  const rowLabel = rows === 1 ? "1 row" : `${rows} rows`;
  const columnLabel = columns === 1 ? "1 column" : `${columns} columns`;
  return `Copied ${rowLabel} × ${columnLabel}`;
}

/**
 * Map a page of PDFium character boxes into the view and keep the ones inside `box`.
 * Returns null when the box holds no text.
 */
export function columnTextFromPage(page: PageChars, box: Box): ColumnCopy | null {
  if (!(page.height > 0) || !Number.isFinite(page.height)) return null;
  const glyphs: Glyph[] = [];
  for (const char of page.chars) {
    if (!Number.isFinite(char.left) || !Number.isFinite(char.right)) continue;
    if (!Number.isFinite(char.top) || !Number.isFinite(char.bottom)) continue;
    glyphs.push({
      text: char.text,
      left: char.left,
      right: char.right,
      top: page.height - char.top,
      bottom: page.height - char.bottom,
    });
  }
  return columnCopy(glyphs, box);
}

/** Keep glyph centers inside the box, then group them into rows and columns. */
export function columnCopy(glyphs: Glyph[], box: Box): ColumnCopy | null {
  const bounds = normalizeBox(box);
  if (bounds.right - bounds.left < 0.5 || bounds.bottom - bounds.top < 0.5) return null;

  const inside = glyphs.filter((glyph) => {
    if (!glyph.text.trim()) return false;
    const rect = boxOf(glyph);
    if (!Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return false;
    return centerInside(rect, bounds);
  });
  if (inside.length === 0) return null;

  const widths = inside.map((glyph) => {
    const rect = boxOf(glyph);
    return Math.max(0.1, rect.right - rect.left);
  });
  const width = median(widths);
  const rows = groupRows(inside);
  const gutters = columnGutters(inside, width * COLUMN_GAP);
  const spaceGap = width * WORD_GAP;
  const columnCount = gutters.length + 1;
  const lines = rows.map((row) => {
    const cells: Glyph[][] = Array.from({ length: columnCount }, () => []);
    for (const glyph of row) {
      const rect = boxOf(glyph);
      const index = columnIndex((rect.left + rect.right) / 2, gutters, columnCount);
      cells[index]?.push(glyph);
    }
    return cells.map((cell) => joinGlyphs(cell, spaceGap)).join("\t");
  });

  return {
    text: lines.join("\n"),
    rows: lines.length,
    columns: columnCount,
  };
}

function normalizeBox(box: Box): Bounds {
  return {
    left: Math.min(box.left, box.right),
    right: Math.max(box.left, box.right),
    top: Math.min(box.top, box.bottom),
    bottom: Math.max(box.top, box.bottom),
  };
}

function boxOf(glyph: Glyph): Bounds {
  return {
    left: Math.min(glyph.left, glyph.right),
    right: Math.max(glyph.left, glyph.right),
    top: Math.min(glyph.top, glyph.bottom),
    bottom: Math.max(glyph.top, glyph.bottom),
  };
}

function centerInside(rect: Bounds, box: Bounds): boolean {
  const x = (rect.left + rect.right) / 2;
  const y = (rect.top + rect.bottom) / 2;
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 1;
  if (sorted.length % 2 === 1) return upper;
  const lower = sorted[mid - 1] ?? upper;
  return (lower + upper) / 2;
}

function groupRows(glyphs: Glyph[]): Glyph[][] {
  const items = glyphs
    .map((glyph) => {
      const rect = boxOf(glyph);
      return {
        glyph,
        cy: (rect.top + rect.bottom) / 2,
        h: Math.max(0.1, rect.bottom - rect.top),
      };
    })
    .sort((a, b) => a.cy - b.cy || boxOf(a.glyph).left - boxOf(b.glyph).left);

  const rows: { glyphs: Glyph[]; cy: number; h: number }[] = [];
  for (const item of items) {
    let best: (typeof rows)[number] | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      const limit = Math.max(row.h, item.h) * 0.5;
      const dist = Math.abs(item.cy - row.cy);
      if (dist <= limit && dist < bestDist) {
        best = row;
        bestDist = dist;
      }
    }
    if (!best) {
      rows.push({ glyphs: [item.glyph], cy: item.cy, h: item.h });
      continue;
    }
    best.glyphs.push(item.glyph);
    const count = best.glyphs.length;
    best.cy = (best.cy * (count - 1) + item.cy) / count;
  }

  rows.sort((a, b) => a.cy - b.cy);
  return rows.map((row) => row.glyphs);
}

function columnGutters(glyphs: Glyph[], minWidth: number): Bounds[] {
  const edges: { x: number; delta: number }[] = [];
  for (const glyph of glyphs) {
    const rect = boxOf(glyph);
    edges.push({ x: rect.left, delta: 1 });
    edges.push({ x: rect.right, delta: -1 });
  }
  // A glyph that ends where the next one starts is continuous, not a gap.
  edges.sort((a, b) => a.x - b.x || b.delta - a.delta);

  const gutters: Bounds[] = [];
  let coverage = 0;
  let gapStart: number | null = null;
  for (const edge of edges) {
    if (gapStart !== null && edge.delta > 0 && coverage === 0) {
      if (edge.x - gapStart >= minWidth) {
        gutters.push({ left: gapStart, right: edge.x, top: 0, bottom: 0 });
      }
      gapStart = null;
    }
    coverage += edge.delta;
    if (coverage < 0) coverage = 0;
    if (coverage === 0) gapStart = edge.x;
  }
  return gutters;
}

function columnIndex(x: number, gutters: Bounds[], columnCount: number): number {
  let index = 0;
  for (const gutter of gutters) {
    if (x >= gutter.right) index += 1;
    else break;
  }
  return Math.min(index, columnCount - 1);
}

function joinGlyphs(glyphs: Glyph[], spaceGap: number): string {
  const sorted = [...glyphs].sort(
    (a, b) => boxOf(a).left - boxOf(b).left || boxOf(a).top - boxOf(b).top,
  );
  let text = "";
  let previous: number | null = null;
  for (const glyph of sorted) {
    const rect = boxOf(glyph);
    if (previous !== null && rect.left - previous > spaceGap) text += " ";
    text += glyph.text;
    previous = rect.right;
  }
  return text.trim();
}
