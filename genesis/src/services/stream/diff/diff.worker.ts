/// <reference lib="webworker" />
import { myersLineDiff } from "./myersDiff";
import { collapseToHunks, flattenHunkLines } from "./hunkCollapse";
import { HUNK_CONTEXT } from "./diffBudget";

export type DiffWorkerRequest = {
  type: "diff";
  jobId: string;
  oldLines: string[];
  newLines: string[];
  context?: number;
};

export type DiffWorkerResponse = {
  type: "result";
  jobId: string;
  lines: ReturnType<typeof myersLineDiff>;
  added: number;
  removed: number;
};

self.onmessage = (ev: MessageEvent<DiffWorkerRequest>) => {
  const msg = ev.data;
  if (!msg || msg.type !== "diff") return;
  try {
    const raw = myersLineDiff(msg.oldLines, msg.newLines);
    let added = 0;
    let removed = 0;
    for (const l of raw) {
      if (l.type === "added") added++;
      else if (l.type === "removed") removed++;
    }
    const hunks = collapseToHunks(raw, msg.context ?? HUNK_CONTEXT);
    const lines = flattenHunkLines(hunks);
    const res: DiffWorkerResponse = {
      type: "result",
      jobId: msg.jobId,
      lines,
      added,
      removed,
    };
    (self as DedicatedWorkerGlobalScope).postMessage(res);
  } catch (e: any) {
    (self as DedicatedWorkerGlobalScope).postMessage({
      type: "result",
      jobId: msg.jobId,
      lines: [],
      added: 0,
      removed: 0,
      error: String(e?.message || e),
    });
  }
};
