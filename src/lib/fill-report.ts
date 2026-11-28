export type FillStatus = "written" | "skipped" | "changed";

export type FillFieldReport = {
  name: string;
  status: FillStatus;
  /** Why a field was skipped, or how the saved answer differs. */
  detail?: string;
};

export type FillReport = {
  fields: FillFieldReport[];
};

export type FillResult = {
  bytes: Uint8Array;
  report: FillReport;
};

export function hasPartialFill(report?: FillReport): boolean {
  return report?.fields.some((field) => field.status !== "written") ?? false;
}

export type SaveFollowThrough = {
  /** Load the written bytes back into the open document. */
  reload: boolean;
  /** The open document has no answers left that were not saved. */
  markClean: boolean;
  /** Save-on-leave may close the window. A warning stays on screen instead. */
  allowClose: boolean;
};

/** After a copy is written, skipped answers stay in the open document and a warning does not close the window. */
export function saveFollowThrough(input: { notice: string; report?: FillReport }): SaveFollowThrough {
  const skipped = input.report?.fields.some((field) => field.status === "skipped") ?? false;
  const warn = hasPartialFill(input.report) || input.notice === "picture-failed";
  return {
    reload: !skipped,
    markClean: !skipped,
    allowClose: !warn,
  };
}

function describe(fields: FillFieldReport[]) {
  return fields.map((field) => (field.detail ? `${field.name} (${field.detail})` : field.name)).join(", ");
}

/** Plain sentence naming fields that were skipped or changed. Empty when every field was written. */
export function partialFillClause(report?: FillReport): string | undefined {
  if (!report) return undefined;
  const skipped = report.fields.filter((field) => field.status === "skipped");
  const changed = report.fields.filter((field) => field.status === "changed");
  const parts: string[] = [];
  if (skipped.length > 0) parts.push(`Some answers were not written: ${describe(skipped)}.`);
  if (changed.length > 0) parts.push(`Some answers were changed: ${describe(changed)}.`);
  return parts.length > 0 ? parts.join(" ") : undefined;
}
