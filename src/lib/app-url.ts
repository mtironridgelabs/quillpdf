/** Public asset path. pdf.js cmaps, standard fonts, and the logo live in `public/`. */
export function appUrl(path: string) {
  const clean = path.replace(/^\/+/, "");
  return `/${clean}`;
}
