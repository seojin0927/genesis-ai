/** DEV-only stream performance samples. */

export interface FlushSample {
  queueDrainMs: number;
  diffMs: number;
  patchMs: number;
  blockCount: number;
  totalMs: number;
  overBudget: boolean;
}

const samples: FlushSample[] = [];
const MAX = 120;

export function recordFlushSample(s: FlushSample): void {
  const isDev =
    typeof import.meta !== "undefined" &&
    !!(import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV;
  if (!isDev) return;
  samples.push(s);
  if (samples.length > MAX) samples.shift();
  if (s.overBudget && typeof console !== "undefined") {
    console.debug(
      `[streamPerf] diffMs=${s.diffMs.toFixed(2)} total=${s.totalMs.toFixed(2)} blocks=${s.blockCount}`
    );
  }
}
