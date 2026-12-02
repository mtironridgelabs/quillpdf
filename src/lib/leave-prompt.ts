export type SaveLeave = "saved" | "partial" | "no";
export type LeaveFollow = "close" | "partial" | "stay" | "ignore";

/**
 * What to do when a leave-prompt save finishes.
 * A newer epoch means the user already chose Keep editing or dismissed the prompt.
 */
export function leaveAfterSave(
  startedEpoch: number,
  currentEpoch: number,
  saved: SaveLeave,
): LeaveFollow {
  if (startedEpoch !== currentEpoch) return "ignore";
  if (saved === "saved") return "close";
  if (saved === "partial") return "partial";
  return "stay";
}
