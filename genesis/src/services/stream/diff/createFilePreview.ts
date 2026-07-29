import type { DiffLine } from "./types";
import { CREATE_TAIL_LINES, DIFF_DOM_HARD_CAP } from "./diffBudget";

export interface CreatePreviewResult {
  lines: DiffLine[];
  added: number;
  removed: number;
  totalLines: number;
  truncated: boolean;
}

/** New file: no LCS — mark lines as added; keep only tail for display. */
export function createFilePreview(
  content: string,
  tailLines = CREATE_TAIL_LINES
): CreatePreviewResult {
  const all = content.length ? content.split("\n") : [];
  const totalLines = all.length;
  const added = totalLines;
  let truncated = false;
  let slice = all;
  const cap = Math.min(tailLines, DIFF_DOM_HARD_CAP);
  if (all.length > cap) {
    truncated = true;
    slice = all.slice(all.length - cap);
  }
  const offset = totalLines - slice.length;
  const lines: DiffLine[] = slice.map((contentLine, i) => ({
    type: "added" as const,
    content: contentLine,
    newLineNumber: offset + i + 1,
  }));
  return { lines, added, removed: 0, totalLines, truncated };
}
