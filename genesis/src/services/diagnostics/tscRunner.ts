/**
 * Run `npx tsc --noEmit` with timeout + single-flight coalesce.
 */

import { TerminalService } from "../terminal/terminal";

export interface TscRunResult {
  stdout: string;
  durationMs: number;
  timedOut: boolean;
  unavailable: boolean;
}

type Pending = {
  projectRoot: string;
  timeoutMs: number;
  resolve: (r: TscRunResult) => void;
  reject: (e: unknown) => void;
};

let inflight: Promise<TscRunResult> | null = null;
let waiting: Pending[] = [];

async function execOnce(
  projectRoot: string,
  timeoutMs: number
): Promise<TscRunResult> {
  const started = Date.now();
  let timedOut = false;
  let unavailable = false;
  let stdout = "";

  const run = TerminalService.runCommand(
    "npx tsc --noEmit --pretty false",
    projectRoot,
    "ai"
  );

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    stdout = await Promise.race([
      run,
      new Promise<string>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error("TSC_TIMEOUT"));
        }, timeoutMs);
      }),
    ]);
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (timedOut || msg.includes("TSC_TIMEOUT")) {
      timedOut = true;
      stdout = msg;
    } else if (/not found|ENOENT|tsc|Cannot find/i.test(msg) && !/error TS/i.test(msg)) {
      // Distinguishing real tsc errors (which throw with output) vs missing binary is fuzzy;
      // TerminalService usually returns stdout even on non-zero exit — prefer treating as output.
      stdout = msg;
      if (!/error TS\d+/i.test(msg) && /npx|ENOENT|not recognized/i.test(msg)) {
        unavailable = true;
      }
    } else {
      // tsc exits non-zero on errors — message often contains the diagnostics text
      stdout = msg;
    }
  } finally {
    if (timer) clearTimeout(timer);
  }

  return {
    stdout: stdout || "",
    durationMs: Date.now() - started,
    timedOut,
    unavailable,
  };
}

/**
 * Coalesce concurrent tsc requests for the same project into one run.
 * Waiters all receive the same result; if a newer call arrives with different
 * root while inflight, it queues after.
 */
export async function runTscNoEmit(
  projectRoot: string,
  timeoutMs: number
): Promise<TscRunResult> {
  if (inflight) {
    return new Promise<TscRunResult>((resolve, reject) => {
      waiting.push({ projectRoot, timeoutMs, resolve, reject });
    });
  }

  inflight = execOnce(projectRoot, timeoutMs);
  try {
    const result = await inflight;
    // Drain waiters — if same root, share result; else re-run (rare)
    const queue = waiting;
    waiting = [];
    for (const w of queue) {
      if (w.projectRoot === projectRoot) {
        w.resolve(result);
      } else {
        runTscNoEmit(w.projectRoot, w.timeoutMs).then(w.resolve, w.reject);
      }
    }
    return result;
  } finally {
    inflight = null;
  }
}
