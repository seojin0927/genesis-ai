/** Diff cell / time budgets for stream vs done paths. */

export const STREAM_CELL_BUDGET = 250_000;
export const DONE_MAIN_CELL_BUDGET = 1_000_000;
export const STREAM_DIFF_MS_BUDGET = 4;
export const STREAM_WINDOW_LINES = 400;
export const CREATE_TAIL_LINES = 80;
export const HUNK_CONTEXT = 3;
export const DIFF_DOM_HARD_CAP = 200;
export const CHAT_DIFF_COMPACT_ROWS = 5;
export const CHAT_DIFF_EXPANDED_ROWS = 20;
export const VIRTUAL_OVERSCAN = 3;
export const ROW_HEIGHT_PX = 20;
export const MAX_CONCURRENT_EXPANDED_DIFFS = 3;
export const MAX_DIFF_BLOCKS_PER_MESSAGE = 32;

function estimateCells(oldLen: number, newLen: number): number {
  return Math.max(0, oldLen) * Math.max(0, newLen);
}

export function exceedsBudget(oldLen: number, newLen: number, budget: number): boolean {
  return estimateCells(oldLen, newLen) > budget;
}
