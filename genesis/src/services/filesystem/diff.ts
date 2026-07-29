import { myersLineDiff } from "../stream/diff/myersDiff";
import {
  DONE_MAIN_CELL_BUDGET,
  STREAM_WINDOW_LINES,
  exceedsBudget,
} from "../stream/diff/diffBudget";
import type { DiffLine } from "../stream/diff/types";

export type { DiffLine };

/**
 * Review-panel / Accept-Reject safe diff.
 * Never inserts ellipsis markers (`···`) that could be written back to disk.
 * Oversized inputs: end-anchored window of raw Myers lines only.
 */
export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");

  if (!exceedsBudget(oldLines.length, newLines.length, DONE_MAIN_CELL_BUDGET)) {
    return myersLineDiff(oldLines, newLines);
  }

  const take = Math.max(64, Math.floor(STREAM_WINDOW_LINES / 2));
  let a = oldLines.slice(Math.max(0, oldLines.length - take));
  let b = newLines.slice(Math.max(0, newLines.length - take));
  while (
    exceedsBudget(a.length, b.length, DONE_MAIN_CELL_BUDGET) &&
    (a.length > 40 || b.length > 40)
  ) {
    a = a.slice(Math.floor(a.length / 4));
    b = b.slice(Math.floor(b.length / 4));
  }
  return myersLineDiff(a, b);
}
