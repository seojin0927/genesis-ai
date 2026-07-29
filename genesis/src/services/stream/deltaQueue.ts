/** Coalescing ingest queue — agent callbacks never setState. */

import { normStreamPath } from "./streamProtocol";

export type MetaVariant = "thought" | "explored" | "tool" | "info";

export interface MetaEvent {
  variant: MetaVariant;
  label: string;
  detail?: string;
}

export interface FileStreamSlot {
  /** Project-relative path with original casing for UI. */
  displayPath: string;
  content: string;
  done: boolean;
  epoch: number;
}

export class DeltaQueue {
  textLatest: string | null = null;
  thinkLatest: string | null = null;
  /** Keyed by normStreamPath (case-insensitive). */
  readonly fileStreams = new Map<string, FileStreamSlot>();
  private metaPending: MetaEvent[] = [];
  private fileEpoch = 0;
  dirty = false;

  setText(text: string): void {
    this.textLatest = text;
    this.dirty = true;
  }

  setThink(text: string): void {
    this.thinkLatest = text;
    this.dirty = true;
  }

  setFile(path: string, content: string, done: boolean): void {
    if (!path) {
      if (done) {
        for (const [p, slot] of this.fileStreams) {
          if (!slot.done) {
            this.fileStreams.set(p, {
              ...slot,
              done: true,
              epoch: ++this.fileEpoch,
            });
          }
        }
        this.dirty = true;
      }
      return;
    }
    const key = normStreamPath(path);
    const displayPath = path.replace(/\\/g, "/").replace(/^\.\//, "");
    const prev = this.fileStreams.get(key);
    this.fileStreams.set(key, {
      displayPath: pickBetterCasing(prev?.displayPath, displayPath),
      content,
      done,
      epoch: ++this.fileEpoch,
    });
    this.dirty = true;
  }

  deleteFile(path: string): void {
    const key = normStreamPath(path);
    if (this.fileStreams.delete(key)) {
      this.dirty = true;
    }
  }

  pushMeta(ev: MetaEvent): void {
    // Dedupe consecutive identical explored/tool labels
    const last = this.metaPending[this.metaPending.length - 1];
    if (
      last &&
      last.variant === ev.variant &&
      last.label === ev.label &&
      last.detail === ev.detail
    ) {
      return;
    }
    this.metaPending.push(ev);
    this.dirty = true;
  }

  /**
   * Drain coalesced snapshot. Done file slots are removed after drain
   * so they are not re-diffed on every subsequent text flush.
   */
  drainCoalesced(): {
    text: string | null;
    think: string | null;
    files: Map<string, FileStreamSlot>;
    meta: MetaEvent[];
  } {
    const text = this.textLatest;
    const think = this.thinkLatest;
    const files = new Map(this.fileStreams);
    const meta = this.metaPending;
    this.textLatest = null;
    this.thinkLatest = null;
    this.metaPending = [];
    for (const [p, slot] of files) {
      if (slot.done) this.fileStreams.delete(p);
    }
    this.dirty = false;
    return { text, think, files, meta };
  }

  clear(): void {
    this.textLatest = null;
    this.thinkLatest = null;
    this.fileStreams.clear();
    this.metaPending = [];
    this.dirty = false;
  }
}

function pickBetterCasing(existing: string | undefined, candidate: string): string {
  if (!existing) return candidate;
  if (existing.toLowerCase() !== candidate.toLowerCase()) return candidate;
  const eUp = (existing.match(/[A-Z]/g) || []).length;
  const cUp = (candidate.match(/[A-Z]/g) || []).length;
  return cUp >= eUp ? candidate : existing;
}
