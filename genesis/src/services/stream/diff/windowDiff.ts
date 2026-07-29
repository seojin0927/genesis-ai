import type { DiffLine } from "./types";
import {
  DIFF_DOM_HARD_CAP,
  HUNK_CONTEXT,
  STREAM_CELL_BUDGET,
  STREAM_WINDOW_LINES,
  exceedsBudget,
} from "./diffBudget";
import { myersLineDiff } from "./myersDiff";
import { collapseToHunks, flattenHunkLines } from "./hunkCollapse";

export interface WindowDiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
}

function countStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.type === "added") added++;
    else if (l.type === "removed") removed++;
  }
  return { added, removed };
}

/**
 * Stream-safe diff: windowed Myers + hunk collapse + hard display cap.
 */
export function windowedDiff(
  oldText: string,
  newText: string,
  opts?: { cellBudget?: number; windowLines?: number; context?: number }
): WindowDiffResult {
  const cellBudget = opts?.cellBudget ?? STREAM_CELL_BUDGET;
  const windowLines = opts?.windowLines ?? STREAM_WINDOW_LINES;
  const context = opts?.context ?? HUNK_CONTEXT;

  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");

  if (oldLines.length === 0 && newLines.length === 0) {
    return { lines: [], added: 0, removed: 0, truncated: false };
  }

  // End-anchored window when too large
  let a = oldLines;
  let b = newLines;
  let truncated = false;

  if (exceedsBudget(a.length, b.length, cellBudget) || a.length + b.length > windowLines * 2) {
    truncated = true;
    const take = Math.max(32, Math.floor(windowLines / 2));
    a = oldLines.slice(Math.max(0, oldLines.length - take));
    b = newLines.slice(Math.max(0, newLines.length - take));
    // If still over budget, shrink further
    while (exceedsBudget(a.length, b.length, cellBudget) && (a.length > 40 || b.length > 40)) {
      a = a.slice(Math.floor(a.length / 4));
      b = b.slice(Math.floor(b.length / 4));
    }
  }

  const raw = myersLineDiff(a, b);
  const hunks = collapseToHunks(raw, context);
  let lines = flattenHunkLines(hunks);

  if (lines.length > DIFF_DOM_HARD_CAP) {
    truncated = true;
    lines = lines.slice(0, DIFF_DOM_HARD_CAP);
  }

  const { added, removed } = countStats(raw);
  return { lines, added, removed, truncated };
}

/** Full Myers for done path when under budget (caller checks budget). */
export function fullMyersDiff(oldText: string, newText: string): WindowDiffResult {
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  const raw = myersLineDiff(oldLines, newLines);
  const hunks = collapseToHunks(raw, HUNK_CONTEXT);
  let lines = flattenHunkLines(hunks);
  let truncated = false;
  if (lines.length > DIFF_DOM_HARD_CAP * 2) {
    truncated = true;
    lines = lines.slice(0, DIFF_DOM_HARD_CAP * 2);
  }
  const { added, removed } = countStats(raw);
  return { lines, added, removed, truncated };
}
