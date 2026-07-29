import type { DiffLine } from "./types";
import { HUNK_CONTEXT } from "./diffBudget";

export type HunkGroup =
  | { type: "context"; lines: DiffLine[] }
  | { type: "hunk"; lines: DiffLine[] };

/**
 * Collapse a full diff into context + change hunks with surrounding context lines.
 */
export function collapseToHunks(
  diffLines: DiffLine[],
  context = HUNK_CONTEXT
): HunkGroup[] {
  if (diffLines.length === 0) return [];

  const changeIdx: number[] = [];
  for (let i = 0; i < diffLines.length; i++) {
    if (diffLines[i].type !== "normal") changeIdx.push(i);
  }
  if (changeIdx.length === 0) {
    return [{ type: "context", lines: diffLines.slice(0, Math.min(8, diffLines.length)) }];
  }

  const ranges: { start: number; end: number }[] = [];
  for (const idx of changeIdx) {
    const start = Math.max(0, idx - context);
    const end = Math.min(diffLines.length - 1, idx + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const groups: HunkGroup[] = [];
  for (const r of ranges) {
    groups.push({
      type: "hunk",
      lines: diffLines.slice(r.start, r.end + 1),
    });
  }
  return groups;
}

export function flattenHunkLines(groups: HunkGroup[]): DiffLine[] {
  const out: DiffLine[] = [];
  for (let i = 0; i < groups.length; i++) {
    if (i > 0) {
      out.push({
        type: "normal",
        content: "···",
      });
    }
    out.push(...groups[i].lines);
  }
  return out;
}

/** Group consecutive change lines for DiffEditor-style UI. */
export function groupDiffHunks(diffLines: DiffLine[]): {
  type: "normal" | "hunk";
  lines: DiffLine[];
  startIndex: number;
}[] {
  const result: { type: "normal" | "hunk"; lines: DiffLine[]; startIndex: number }[] = [];
  let currentHunk: DiffLine[] = [];
  let currentNormal: DiffLine[] = [];
  let startIndex = 0;

  for (const line of diffLines) {
    if (line.type !== "normal") {
      if (currentNormal.length > 0) {
        result.push({ type: "normal", lines: currentNormal, startIndex });
        startIndex += currentNormal.length;
        currentNormal = [];
      }
      currentHunk.push(line);
    } else {
      if (currentHunk.length > 0) {
        result.push({ type: "hunk", lines: currentHunk, startIndex });
        startIndex += currentHunk.length;
        currentHunk = [];
      }
      currentNormal.push(line);
    }
  }
  if (currentNormal.length > 0) result.push({ type: "normal", lines: currentNormal, startIndex });
  if (currentHunk.length > 0) result.push({ type: "hunk", lines: currentHunk, startIndex });
  return result;
}
