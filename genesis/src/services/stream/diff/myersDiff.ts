/**
 * Line-based Myers diff — O(ND) time, O(N) memory (no m×n table).
 * Strips common prefix/suffix first.
 */

import type { DiffLine } from "./types";

function stripCommon(
  a: string[],
  b: string[]
): { a: string[]; b: string[]; prefix: number; suffix: number } {
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  return {
    a: a.slice(prefix, a.length - suffix),
    b: b.slice(prefix, b.length - suffix),
    prefix,
    suffix,
  };
}

/**
 * Myers middle-snake style short edit script for lines.
 * Falls back to naive delete-all/insert-all if N is tiny.
 */
export function myersLineDiff(oldLines: string[], newLines: string[]): DiffLine[] {
  const { a, b, prefix, suffix } = stripCommon(oldLines, newLines);
  const out: DiffLine[] = [];

  for (let i = 0; i < prefix; i++) {
    out.push({
      type: "normal",
      content: oldLines[i],
      oldLineNumber: i + 1,
      newLineNumber: i + 1,
    });
  }

  const n = a.length;
  const m = b.length;

  if (n === 0 && m === 0) {
    // only prefix/suffix
  } else if (n === 0) {
    for (let j = 0; j < m; j++) {
      out.push({
        type: "added",
        content: b[j],
        newLineNumber: prefix + j + 1,
      });
    }
  } else if (m === 0) {
    for (let i = 0; i < n; i++) {
      out.push({
        type: "removed",
        content: a[i],
        oldLineNumber: prefix + i + 1,
      });
    }
  } else {
    const script = myersScript(a, b);
    let oi = prefix;
    let ni = prefix;
    for (const op of script) {
      if (op === "=") {
        out.push({
          type: "normal",
          content: oldLines[oi],
          oldLineNumber: oi + 1,
          newLineNumber: ni + 1,
        });
        oi++;
        ni++;
      } else if (op === "-") {
        out.push({
          type: "removed",
          content: oldLines[oi],
          oldLineNumber: oi + 1,
        });
        oi++;
      } else {
        out.push({
          type: "added",
          content: newLines[ni],
          newLineNumber: ni + 1,
        });
        ni++;
      }
    }
  }

  const oldStart = oldLines.length - suffix;
  const newStart = newLines.length - suffix;
  for (let i = 0; i < suffix; i++) {
    out.push({
      type: "normal",
      content: oldLines[oldStart + i],
      oldLineNumber: oldStart + i + 1,
      newLineNumber: newStart + i + 1,
    });
  }

  return out;
}

type Op = "=" | "-" | "+";

function myersScript(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  v.fill(-1);
  v[offset + 1] = 0;

  const trace: Int32Array[] = [];

  for (let d = 0; d <= max; d++) {
    const vSnap = new Int32Array(v);
    trace.push(vSnap);

    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        return backtrack(trace, a, b, d, offset);
      }
    }
  }

  // Should not reach; degrade
  const ops: Op[] = [];
  for (let i = 0; i < n; i++) ops.push("-");
  for (let j = 0; j < m; j++) ops.push("+");
  return ops;
}

function backtrack(
  trace: Int32Array[],
  a: string[],
  b: string[],
  dFinal: number,
  offset: number
): Op[] {
  const ops: Op[] = [];
  let x = a.length;
  let y = b.length;

  for (let d = dFinal; d > 0; d--) {
    const v = trace[d];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = v[offset + prevK];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      ops.push("=");
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) {
        ops.push("+");
        y--;
      } else {
        ops.push("-");
        x--;
      }
    }
  }

  while (x > 0 && y > 0) {
    ops.push("=");
    x--;
    y--;
  }
  while (x > 0) {
    ops.push("-");
    x--;
  }
  while (y > 0) {
    ops.push("+");
    y--;
  }

  ops.reverse();
  return ops;
}
