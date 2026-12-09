import type { ImagePageChoice } from "./image-drop.ts";

const KEY = "quill.imagePageSize";

type PrefStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserStorage(): PrefStorage | null {
  if (typeof localStorage === "undefined") return null;
  return localStorage;
}

export function readImagePageChoice(storage: PrefStorage | null = browserStorage()): ImagePageChoice | null {
  if (!storage) return null;
  try {
    const value = storage.getItem(KEY);
    if (value === "letter" || value === "image" || value === "match") return value;
    return null;
  } catch {
    return null;
  }
}

export function writeImagePageChoice(
  choice: ImagePageChoice,
  storage: PrefStorage | null = browserStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(KEY, choice);
  } catch {
    // Private mode can reject storage. The next drop asks again.
  }
}

export function forgetImagePageChoice(storage: PrefStorage | null = browserStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(KEY);
  } catch {
    // The remembered choice may still be there next launch.
  }
}

export function imagePageChoiceLabel(choice: ImagePageChoice | null): string {
  if (choice === "letter") return "Quill uses a letter page and fits each image on it.";
  if (choice === "image") return "Quill makes each page the size of its image.";
  if (choice === "match") {
    return "Quill matches the pages you drop images onto. A new PDF still asks, because it has no pages to copy.";
  }
  return "Quill asks for a page size each time you drop images.";
}
