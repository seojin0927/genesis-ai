import type { DiffLine } from "./types";
import {
  DONE_MAIN_CELL_BUDGET,
  exceedsBudget,
} from "./diffBudget";
import { fullMyersDiff, windowedDiff } from "./windowDiff";
import type { DiffWorkerRequest, DiffWorkerResponse } from "./diff.worker";

type JobCb = (result: {
  lines: DiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
}) => void;

let worker: Worker | null = null;
let jobSeq = 0;
const pending = new Map<string, { epoch: number; cb: JobCb }>();

function getWorker(): Worker | null {
  if (typeof Worker === "undefined") return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./diff.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (ev: MessageEvent<DiffWorkerResponse & { error?: string }>) => {
      const data = ev.data;
      if (!data || data.type !== "result") return;
      const entry = pending.get(data.jobId);
      pending.delete(data.jobId);
      if (!entry) return;
      entry.cb({
        lines: data.lines || [],
        added: data.added || 0,
        removed: data.removed || 0,
        truncated: !!(data as any).error,
      });
    };
    worker.onerror = () => {
      worker = null;
    };
  } catch {
    worker = null;
  }
  return worker;
}

/**
 * Done-path diff: main Myers under budget, else Worker; stale epochs discarded by caller.
 */
export function computeDoneDiffAsync(
  oldText: string,
  newText: string,
  epoch: number,
  cb: JobCb
): void {
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");

  if (!exceedsBudget(oldLines.length, newLines.length, DONE_MAIN_CELL_BUDGET)) {
    const r = fullMyersDiff(oldText, newText);
    cb(r);
    return;
  }

  const w = getWorker();
  if (!w) {
    cb(windowedDiff(oldText, newText));
    return;
  }

  const jobId = `j${++jobSeq}`;
  pending.set(jobId, { epoch, cb });
  const req: DiffWorkerRequest = {
    type: "diff",
    jobId,
    oldLines,
    newLines,
  };
  w.postMessage(req);
}

export function cancelDiffJobs(): void {
  pending.clear();
}
