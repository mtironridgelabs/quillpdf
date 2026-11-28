/**
 * What Quill ships, and how a third-party notices file is assembled.
 *
 * The Windows app embeds the desktop JavaScript bundle, the Rust shell,
 * pdfium.dll, PDF.js cmap and standard-font files, and the UI fonts.
 * Dev tools and the Vercel server are not part of that app. Tailwind is
 * compiled into Quill's stylesheet, so the Tailwind compiler is not shipped.
 *
 * `node scripts/collect-notices.mjs` writes the notices. This module is the
 * part tests can run without downloading PDFium or crates.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The Start client entry lives outside src/. The desktop and browser shells both bundle it. */
export const SHELL_ENTRY_SPECIFIERS = ["@tanstack/react-start/client"];

/**
 * Compiled into the stylesheet. Their packages are build tools, not files in the app.
 * @type {Set<string>}
 */
export const BUILD_TIME_PACKAGES = new Set(["tailwindcss", "@tailwindcss/vite"]);

export const MANIFEST_BEGIN = "<!-- quill-notices-manifest";
export const MANIFEST_END = "-->";

const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css"]);
const PARSE_EXT = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".css"]);
const PARSE_LIMIT = 2_000_000;

const COPYLEFT =
  /(?:^|[^A-Za-z0-9-])(AGPL|GPL|LGPL|SSPL|EUPL|OSL|CPAL|RPL)(?:-|\d|[^A-Za-z0-9-]|$)/i;
const WEAK_COPYLEFT = /(?:^|[^A-Za-z0-9-])MPL-/i;
const LICENSE_FILE = /^(license|licence|copying|notice|copyright|unlicense|ofl)([-_.].*)?$/i;

export function packageNameFromSpecifier(specifier) {
  const bare = String(specifier).split("?")[0].split("#")[0];
  if (
    !bare ||
    bare.startsWith(".") ||
    bare.startsWith("/") ||
    bare.startsWith("node:") ||
    bare.startsWith("data:")
  ) {
    return null;
  }
  if (bare.startsWith("@")) {
    const [scope, name] = bare.split("/");
    if (!scope || !name) return null;
    return `${scope}/${name}`;
  }
  const name = bare.split("/")[0];
  return name || null;
}

export function specifiersInSource(text, { css = false } = {}) {
  const code = css ? stripBlockComments(text) : stripJsComments(text);
  /** @type {string[]} */
  const specs = [];
  if (css) {
    const atImport = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]/g;
    for (const match of code.matchAll(atImport)) specs.push(match[1]);
    return specs;
  }
  const fromRe = /(?:^|[;\n])\s*(import|export)\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  for (const match of code.matchAll(fromRe)) {
    if (isTypeOnly(match[1], match[2])) continue;
    specs.push(match[3]);
  }
  const sideRe = /(?:^|[;\n])\s*import\s+['"]([^'"]+)['"]/g;
  for (const match of code.matchAll(sideRe)) specs.push(match[1]);
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of code.matchAll(dynamicRe)) specs.push(match[1]);
  const requireRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of code.matchAll(requireRe)) specs.push(match[1]);
  return specs;
}

function isTypeOnly(keyword, clause) {
  return /^\s*type\b/.test(clause) && (keyword === "import" || keyword === "export");
}

export function listAppSourceFiles(root) {
  /** @type {string[]} */
  const files = [];
  walk(join(root, "src"));
  return files.sort();

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!SOURCE_EXT.has(extname(entry.name))) continue;
      if (/\.test\.(tsx?|mjs|jsx?)$/.test(entry.name)) continue;
      files.push(path);
    }
  }
}

/**
 * Packages whose code the desktop bundle can include.
 * Follows static and dynamic imports from src/ and from the Start client entry.
 * @param {string} root
 */
export function shippedNpmPackages(root) {
  /** @type {{ spec: string, parent: string, required: boolean }[]} */
  const queue = [];
  for (const file of listAppSourceFiles(root)) {
    const css = file.endsWith(".css");
    for (const spec of specifiersInSource(readFileSync(file, "utf8"), { css })) {
      const name = packageNameFromSpecifier(spec);
      if (name && BUILD_TIME_PACKAGES.has(name)) continue;
      queue.push({ spec, parent: file, required: false });
    }
  }
  const anchor = join(root, "src", "router.tsx");
  for (const spec of SHELL_ENTRY_SPECIFIERS) {
    queue.push({ spec, parent: anchor, required: true });
  }
  // TanStack Start's client entry is not under src/. It imports react-dom/client.
  const frameworkEntry = join(
    root,
    "node_modules",
    "@tanstack",
    "react-start",
    "dist",
    "plugin",
    "default-entry",
    "client.tsx",
  );
  let frameworkText;
  try {
    frameworkText = readFileSync(frameworkEntry, "utf8");
  } catch (error) {
    throw new Error(
      `Could not read the TanStack Start client entry, so the shipped JavaScript set is incomplete: ${error instanceof Error ? error.message : error}`,
    );
  }
  for (const spec of specifiersInSource(frameworkText)) {
    const name = packageNameFromSpecifier(spec);
    if (name && BUILD_TIME_PACKAGES.has(name)) continue;
    queue.push({ spec, parent: frameworkEntry, required: true });
  }

  /** @type {Map<string, { name: string, version: string, license: string, dir: string }>} */
  const packages = new Map();
  const seen = new Set();
  while (queue.length) {
    const item = queue.shift();
    if (!item) break;
    const mark = `${item.parent}\0${item.spec}`;
    if (seen.has(mark)) continue;
    seen.add(mark);
    if (isOptionalDependency(item.parent, item.spec, root)) continue;
    let resolved;
    try {
      resolved = resolveSpecifier(item.spec, item.parent);
    } catch (error) {
      if (item.required) {
        throw new Error(
          `Could not resolve ${item.spec}, so the shipped JavaScript set is incomplete: ${error instanceof Error ? error.message : error}`,
        );
      }
      continue;
    }
    resolved = resolved.split("?")[0];
    if (seen.has(`file:${resolved}`)) continue;
    seen.add(`file:${resolved}`);
    const owned = owningPackage(resolved, root);
    if (!owned) continue;
    if (BUILD_TIME_PACKAGES.has(owned.name)) continue;
    packages.set(owned.dir, owned);
    if (!shouldParse(resolved)) continue;
    const css = resolved.endsWith(".css");
    let text;
    try {
      text = readFileSync(resolved, "utf8");
    } catch {
      continue;
    }
    for (const spec of specifiersInSource(text, { css })) {
      const name = packageNameFromSpecifier(spec);
      if (name && BUILD_TIME_PACKAGES.has(name)) continue;
      queue.push({ spec, parent: resolved, required: false });
    }
  }

  return [...packages.values()].sort(
    (a, b) =>
      a.name.localeCompare(b.name) ||
      a.version.localeCompare(b.version, undefined, { numeric: true }) ||
      a.dir.localeCompare(b.dir),
  );
}

/**
 * CJS packages omit file extensions. Bundler resolution follows that.
 * ESM export maps still resolve through import.meta.resolve when require cannot.
 */
function resolveSpecifier(spec, parent) {
  try {
    return createRequire(parent).resolve(spec);
  } catch {
    return fileURLToPath(import.meta.resolve(spec, pathToFileURL(parent).href));
  }
}

/**
 * PDF.js optionally requires @napi-rs/canvas from its Node canvas factory.
 * The webview bundle does not include that native addon.
 */
function isOptionalDependency(parentFile, spec, projectRoot) {
  const name = packageNameFromSpecifier(spec);
  if (!name) return false;
  const owned = owningPackage(parentFile, projectRoot);
  if (!owned) return false;
  try {
    const pkg = JSON.parse(readFileSync(join(owned.dir, "package.json"), "utf8"));
    return Boolean(
      pkg.optionalDependencies &&
      Object.prototype.hasOwnProperty.call(pkg.optionalDependencies, name),
    );
  } catch {
    return false;
  }
}

function shouldParse(file) {
  if (file.endsWith(".d.ts")) return false;
  if (/\.min\.(mjs|cjs|js)$/.test(file)) return false;
  if (!PARSE_EXT.has(extname(file))) return false;
  try {
    return statSync(file).isFile() && statSync(file).size <= PARSE_LIMIT;
  } catch {
    return false;
  }
}

function owningPackage(file, projectRoot) {
  const marker = `${join("node_modules")}`;
  let dir = dirname(file);
  while (dir.startsWith(projectRoot) && dir.includes(marker)) {
    const pkgPath = join(dir, "package.json");
    try {
      if (statSync(pkgPath).isFile()) {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (typeof pkg.name === "string" && pkg.name.length > 0) {
          return {
            name: pkg.name,
            version: typeof pkg.version === "string" ? pkg.version : "",
            license: licenseId(pkg.license ?? pkg.licenses),
            dir,
          };
        }
      }
    } catch {
      // Keep walking up to the package that owns this file.
    }
    const parent = join(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function licenseId(license) {
  if (!license) return "";
  if (typeof license === "string") return license;
  if (Array.isArray(license)) {
    return license
      .map((item) => (typeof item === "string" ? item : item?.type || ""))
      .filter(Boolean)
      .join(" OR ");
  }
  if (typeof license === "object" && typeof license.type === "string") return license.type;
  return "";
}

/**
 * Crates linked into the Windows shell.
 * Build scripts and proc-macros are compiled on the build machine and are not in the binary.
 * Pass cargo metadata from `cargo metadata --filter-platform x86_64-pc-windows-msvc`.
 * @param {any} metadata
 */
export function shippedCargoPackages(metadata) {
  const rootId = metadata?.resolve?.root;
  const nodes = new Map((metadata?.resolve?.nodes ?? []).map((node) => [node.id, node]));
  const packages = new Map((metadata?.packages ?? []).map((pkg) => [pkg.id, pkg]));
  if (!rootId || !nodes.has(rootId) || !packages.has(rootId)) {
    throw new Error("cargo metadata is missing the quill resolve root.");
  }
  /** @type {any[]} */
  const shipped = [];
  /** @type {any[]} */
  const compileOnly = [];
  const seen = new Set();
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const node = nodes.get(id);
    const pkg = packages.get(id);
    if (!node || !pkg) continue;
    if (id !== rootId) {
      if (isProcMacroOnly(pkg)) {
        compileOnly.push(pkg);
        // Dependencies of a proc-macro are compile-time only unless a normal edge reaches them.
        continue;
      }
      shipped.push(summarizeCrate(pkg));
    }
    for (const dep of node.deps ?? []) {
      if (!isRuntimeEdge(dep)) continue;
      queue.push(dep.pkg);
    }
  }
  shipped.sort(byCrate);
  compileOnly.sort(
    (a, b) => a.name.localeCompare(b.name) || String(a.version).localeCompare(String(b.version)),
  );
  return {
    shipped,
    compileOnly: compileOnly.map(summarizeCrate),
  };
}

function summarizeCrate(pkg) {
  return {
    name: pkg.name,
    version: pkg.version,
    license: typeof pkg.license === "string" ? pkg.license : "",
    authors: Array.isArray(pkg.authors)
      ? pkg.authors.filter((author) => typeof author === "string")
      : [],
    repository: typeof pkg.repository === "string" ? pkg.repository : "",
    manifestPath: typeof pkg.manifest_path === "string" ? pkg.manifest_path : "",
    id: pkg.id,
  };
}

function byCrate(a, b) {
  return (
    a.name.localeCompare(b.name) ||
    String(a.version).localeCompare(String(b.version), undefined, { numeric: true })
  );
}

function isRuntimeEdge(dep) {
  return (dep.dep_kinds ?? []).some((kind) => kind.kind == null || kind.kind === "normal");
}

function isProcMacroOnly(pkg) {
  // Test, bench, and example targets are not linked. A derive crate is still a proc-macro
  // when it also ships those targets.
  const linked = (pkg.targets ?? []).filter((target) =>
    (target.kind ?? []).some((kind) => !["custom-build", "test", "bench", "example"].includes(kind)),
  );
  if (linked.length === 0) return false;
  return linked.every((target) => (target.kind ?? []).includes("proc-macro"));
}

export function cargoDirectDependencies(cargoToml) {
  /** @type {string[]} */
  const names = [];
  let section = "";
  for (const line of cargoToml.split("\n")) {
    const header = line.match(/^\[([^\]]+)\]/);
    if (header) {
      section = header[1];
      continue;
    }
    if (section !== "dependencies") continue;
    const match = line.match(/^([A-Za-z0-9_-]+)\s*=/);
    if (match) names.push(match[1]);
  }
  return names;
}

/** @returns {"copyleft" | "weak-copyleft" | "permissive"} */
export function licenseClass(license) {
  const text = String(license ?? "");
  if (COPYLEFT.test(text)) return "copyleft";
  if (WEAK_COPYLEFT.test(text)) return "weak-copyleft";
  return "permissive";
}

/**
 * Names the OFL says are reserved: the ones written after the copyright notice.
 * A font whose copyright notice names none has no reserved font names.
 * @param {string} text
 */
export function reservedFontNames(text) {
  /** @type {{ name: string, start: number }[]} */
  const found = [];
  const patterns = [
    /Reserved Font Names?\s+"([^"]+)"/gi,
    /with Reserved Font Names?\s+([^.\n]+)\./gi,
    /with Reserved Font(?!\s+Name)\s+([^.\n]+)\./gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (/refers to any names/i.test(match[1])) continue;
      const start = match.index ?? 0;
      for (const part of match[1].split(/,|\band\b/i)) {
        const name = part.replace(/^["'\s]+|["'\s]+$/g, "").trim();
        if (name) found.push({ name, start });
      }
    }
  }
  found.sort((a, b) => a.start - b.start);
  return [...new Set(found.map((item) => item.name))];
}

export function licenseFileEntries(dir) {
  /** @type {{ name: string, text: string }[]} */
  const entries = [];
  collect(dir, "");
  const nested = join(dir, "licenses");
  try {
    if (statSync(nested).isDirectory()) collect(nested, "licenses/");
  } catch {
    // No licenses directory.
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));

  function collect(directory, prefix) {
    let names;
    try {
      names = readdirSync(directory);
    } catch {
      return;
    }
    for (const name of names) {
      if (!LICENSE_FILE.test(name)) continue;
      const path = join(directory, name);
      try {
        if (!statSync(path).isFile()) continue;
      } catch {
        continue;
      }
      entries.push({ name: `${prefix}${name}`, text: readText(path) });
    }
  }
}

export function readText(path) {
  const bytes = readFileSync(path);
  if (bytes.includes(0)) return bytes.toString("latin1");
  return bytes
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n");
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function embedManifest(body, manifest) {
  return `${body.trimEnd()}\n\n${MANIFEST_BEGIN}\n${JSON.stringify(manifest, null, 2)}\n${MANIFEST_END}\n`;
}

/** The Licenses view hides the machine-readable manifest at the end of the file. */
export function noticesForDisplay(text) {
  const start = text.lastIndexOf(MANIFEST_BEGIN);
  if (start < 0) return text;
  return `${text.slice(0, start).trimEnd()}\n`;
}

export function readManifest(text) {
  const start = text.lastIndexOf(MANIFEST_BEGIN);
  const end = text.lastIndexOf(MANIFEST_END);
  if (start < 0 || end < start) throw new Error("THIRD_PARTY_NOTICES is missing its manifest.");
  return JSON.parse(text.slice(start + MANIFEST_BEGIN.length, end));
}

function stripJsComments(text) {
  let out = "";
  let state = "code";
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const n = text[i + 1];
    if (state === "code") {
      if (c === "/" && n === "/") {
        state = "line";
        i += 1;
        continue;
      }
      if (c === "/" && n === "*") {
        state = "block";
        i += 1;
        continue;
      }
      if (c === "'" || c === '"' || c === "`") {
        state = c;
        out += c;
        continue;
      }
      out += c;
      continue;
    }
    if (state === "line") {
      if (c === "\n") {
        state = "code";
        out += c;
      }
      continue;
    }
    if (state === "block") {
      if (c === "*" && n === "/") {
        state = "code";
        out += " ";
        i += 1;
        continue;
      }
      if (c === "\n") out += "\n";
      continue;
    }
    out += c;
    if (c === "\\") {
      const escaped = text[i + 1];
      if (escaped) {
        out += escaped;
        i += 1;
      }
      continue;
    }
    if (c === state) state = "code";
  }
  return out;
}

function stripBlockComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ");
}
