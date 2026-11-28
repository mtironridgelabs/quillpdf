/** Page snapshots kept when the PDFs are small. Matches the previous fixed depth. */
export const MAX_UNDO_STEPS = 8;

/**
 * Total PDF bytes on the undo stack. A large document keeps fewer snapshots
 * so Quill is not holding eight full copies. The newest snapshot always stays,
 * so the last page edit can still be undone.
 */
export const MAX_UNDO_BYTES = 64 * 1024 * 1024;

export type UndoSnapshot = {
  bytes: Uint8Array;
};

export function pushUndoSnapshot<T extends UndoSnapshot>(
  stack: readonly T[],
  snapshot: T,
  limits: { maxSteps?: number; maxBytes?: number } = {},
): T[] {
  const steps = Math.max(1, limits.maxSteps ?? MAX_UNDO_STEPS);
  const maxBytes = limits.maxBytes ?? MAX_UNDO_BYTES;
  const kept = steps === 1 ? [] : stack.slice(-(steps - 1));
  const next = [...kept, snapshot];
  let total = 0;
  for (const entry of next) total += entry.bytes.byteLength;
  while (next.length > 1 && total > maxBytes) {
    const removed = next.shift();
    total -= removed?.bytes.byteLength ?? 0;
  }
  return next;
}
