import { DeltaQueue, type MetaEvent } from "./deltaQueue";
import { FrameScheduler } from "./frameScheduler";
import { StreamingParser } from "./streamingParser";
import {
  type StreamBlock,
  type StreamBlockPatch,
  type DiffLineView,
  diffBlockId,
  languageFromPath,
  normStreamPath,
} from "./streamProtocol";
import { createFilePreview } from "./diff/createFilePreview";
import { windowedDiff } from "./diff/windowDiff";
import { computeDoneDiffAsync, cancelDiffJobs } from "./diff/diffWorkerClient";
import {
  MAX_CONCURRENT_EXPANDED_DIFFS,
  MAX_DIFF_BLOCKS_PER_MESSAGE,
  STREAM_DIFF_MS_BUDGET,
} from "./diff/diffBudget";
import { sanitizeVisibleAgentText } from "./sanitizeVisibleText";
import { recordFlushSample } from "./streamPerf";

export type PatchSink = (msgId: string, patch: StreamBlockPatch) => void;

/** missing = new file; content = existing (may be empty string). */
type OriginalRecord =
  | { state: "pending"; promise: Promise<void> }
  | { state: "missing" }
  | { state: "ready"; text: string };

export class StreamComposer {
  readonly queue = new DeltaQueue();
  private readonly parser = new StreamingParser();
  private readonly scheduler: FrameScheduler;
  private blocks: StreamBlock[] = [];
  private revCounter = 0;
  private msgId = "";
  private sink: PatchSink | null = null;
  private originals = new Map<string, OriginalRecord>();
  /** Last streamed body per path — used to re-expand collapsed cards. */
  private lastContent = new Map<string, string>();
  /** Whether the last buffered content for a path was a done event. */
  private pendingDone = new Map<string, boolean>();
  private lastDisplayPath = new Map<string, string>();
  private lastTextVisible = "";
  private lastThink = "";
  private fileEpochApplied = new Map<string, number>();
  private thinkStartedAt: number | null = null;
  private lastParsedTextSrc = "";

  constructor() {
    this.scheduler = new FrameScheduler(() => this.flush());
  }

  start(msgId: string, sink: PatchSink): void {
    this.reset();
    this.msgId = msgId;
    this.sink = sink;
  }

  reset(): void {
    cancelDiffJobs();
    this.queue.clear();
    this.blocks = [];
    this.revCounter = 0;
    this.originals.clear();
    this.lastContent.clear();
    this.pendingDone.clear();
    this.lastDisplayPath.clear();
    this.lastTextVisible = "";
    this.lastThink = "";
    this.fileEpochApplied.clear();
    this.thinkStartedAt = null;
    this.lastParsedTextSrc = "";
    this.parser.resetAndConsume("");
  }

  dispose(): void {
    this.scheduler.dispose();
    this.reset();
    this.sink = null;
  }

  /**
   * Resolve original once per path. Concurrent callers share the same promise.
   * loader returns null when file does not exist (create mode).
   * After resolve, replays any buffered file content that was skipped while pending.
   */
  ensureOriginal(
    path: string,
    loader: () => Promise<string | null>
  ): Promise<void> {
    const norm = normStreamPath(path);
    const existing = this.originals.get(norm);
    if (existing?.state === "ready" || existing?.state === "missing") {
      return Promise.resolve();
    }
    if (existing?.state === "pending") return existing.promise;

    const displayHint = path.replace(/\\/g, "/").replace(/^\.\//, "");
    const promise = (async () => {
      try {
        const text = await loader();
        if (text == null) {
          this.originals.set(norm, { state: "missing" });
        } else {
          this.originals.set(norm, { state: "ready", text });
        }
      } catch {
        this.originals.set(norm, { state: "missing" });
      }
      // Replay last buffered content that may have been skipped while pending
      const buffered = this.lastContent.get(norm);
      const pendingDone = this.pendingDone.get(norm);
      if (buffered != null) {
        this.queue.setFile(displayHint, buffered, pendingDone === true);
        this.scheduler.schedule();
      }
    })();

    this.originals.set(norm, { state: "pending", promise });
    return promise;
  }

  hasOriginalResolved(path: string): boolean {
    const rec = this.originals.get(normStreamPath(path));
    return rec?.state === "ready" || rec?.state === "missing";
  }

  pushText(text: string): void {
    this.queue.setText(text);
    this.scheduler.schedule();
  }

  pushThink(text: string): void {
    if (this.thinkStartedAt == null && text) this.thinkStartedAt = performance.now();
    this.queue.setThink(text);
    this.scheduler.schedule();
  }

  pushFile(path: string, content: string, done: boolean): void {
    this.queue.setFile(path, content, done);
    this.scheduler.schedule();
  }

  discardFile(path: string): void {
    const norm = normStreamPath(path);
    const id = diffBlockId(path);
    const metaEditedId = `meta:edited:${norm}`;
    this.queue.deleteFile(path);
    this.lastContent.delete(norm);
    this.pendingDone.delete(norm);
    this.lastDisplayPath.delete(norm);
    this.fileEpochApplied.delete(norm);
    const nextBlocks = this.blocks.filter(
      (block) =>
        (block.kind !== "diff" || block.id !== id) && block.id !== metaEditedId
    );
    const removed = nextBlocks.length !== this.blocks.length;
    if (removed) {
      this.blocks = nextBlocks;
      this.emitPatch({ blocks: this.blocks });
    }
  }

  discardPendingFiles(): void {
    const pending = [...this.pendingDone.entries()]
      .filter(([, done]) => !done)
      .map(([norm]) => this.lastDisplayPath.get(norm) || norm);
    for (const path of pending) this.discardFile(path);
  }

  pushMeta(ev: MetaEvent): void {
    this.queue.pushMeta(ev);
    this.scheduler.schedule();
  }

  /** Re-expand a collapsed diff card using last known content. */
  expandDiff(path: string): void {
    const norm = normStreamPath(path);
    const content = this.lastContent.get(norm);
    if (content == null) return;
    const display = this.lastDisplayPath.get(norm) || path;
    const epoch = (this.fileEpochApplied.get(norm) ?? 0) + 1;
    const ok = this.applyFile(display, content, true, epoch, true);
    if (ok) {
      this.fileEpochApplied.set(norm, epoch);
      this.emitPatch({ blocks: this.blocks });
    }
  }

  end(): void {
    this.scheduler.flushSync();
    if (this.thinkStartedAt != null) {
      const ms = Math.round(performance.now() - this.thinkStartedAt);
      const label =
        ms < 800
          ? "Thought briefly"
          : `Thought for ${Math.max(1, Math.round(ms / 1000))}s`;
      this.upsertMeta("thought-done", "thought", label);
      this.thinkStartedAt = null;
    }
    // Finalize text/think partial flags
    if (this.lastTextVisible) this.upsertText(this.lastTextVisible, false);
    if (this.lastThink) this.upsertThink(this.lastThink, false);
    // Diff-only turns need a non-empty content for history/persist filters
    if (!this.lastTextVisible.trim()) {
      const files = this.blocks
        .filter((b): b is Extract<StreamBlock, { kind: "diff" }> => b.kind === "diff")
        .map((b) => b.file.split(/[/\\]/).pop() || b.file)
        .slice(0, 4);
      if (files.length) {
        this.lastTextVisible = `[Edited: ${files.join(", ")}]`;
        this.upsertText(this.lastTextVisible, false);
      }
    }
    this.emitPatch({
      blocks: this.blocks,
      content: this.lastTextVisible,
      reasoning: this.lastThink || undefined,
    });
  }

  private flush(): void {
    if (!this.sink || !this.msgId) return;
    const t0 = performance.now();
    const snap = this.queue.drainCoalesced();
    let diffMs = 0;

    if (snap.think != null) {
      this.lastThink = snap.think;
      this.upsertThink(snap.think, true);
    }

    if (snap.text != null && snap.text.length > this.lastParsedTextSrc.length) {
      const chunk = snap.text.slice(this.lastParsedTextSrc.length);
      this.lastParsedTextSrc = snap.text;
      const parsed = this.parser.push(chunk);
      if (parsed.think && !snap.think) {
        this.lastThink = parsed.think;
        this.upsertThink(parsed.think, parsed.thinkPartial);
      }
      this.lastTextVisible += parsed.text;
      this.upsertText(this.lastTextVisible.trimEnd(), true);
    }

    for (const ev of snap.meta) {
      this.appendMeta(ev);
    }

    for (const [, slot] of snap.files) {
      const key = normStreamPath(slot.displayPath);
      const applied = this.fileEpochApplied.get(key) ?? -1;
      // Skip unchanged epochs (including done) — prevents re-diff every text flush
      if (slot.epoch <= applied) continue;
      const d0 = performance.now();
      const ok = this.applyFile(
        slot.displayPath,
        slot.content,
        slot.done,
        slot.epoch,
        false
      );
      diffMs += performance.now() - d0;
      // Only mark applied when original was ready and diff was built
      if (ok) this.fileEpochApplied.set(key, slot.epoch);
    }

    this.collapseExtraDiffs();
    this.trimDiffBlocks();

    const patchMs = performance.now();
    this.emitPatch({
      blocks: this.blocks,
      content: this.lastTextVisible,
      reasoning: this.lastThink || undefined,
    });
    recordFlushSample({
      queueDrainMs: 0,
      diffMs,
      patchMs: performance.now() - patchMs,
      blockCount: this.blocks.length,
      totalMs: performance.now() - t0,
      overBudget: diffMs > STREAM_DIFF_MS_BUDGET,
    });
  }

  private emitPatch(patch: StreamBlockPatch): void {
    this.sink?.(this.msgId, patch);
  }

  private nextRev(): number {
    return ++this.revCounter;
  }

  private upsertText(text: string, partial: boolean): void {
    const cleaned = sanitizeVisibleAgentText(text);
    // While still streaming, keep the block if we only temporarily stripped a
    // trailing open fence — otherwise skip empty partials so junk cards never
    // flash. On final (partial=false) always upsert even if empty so the
    // composer can replace prior junk with a clean blank.
    if (partial && !cleaned) {
      const idx = this.blocks.findIndex((b) => b.kind === "text");
      if (idx !== -1) {
        const next = this.blocks.slice();
        next.splice(idx, 1);
        this.blocks = next;
      }
      this.lastTextVisible = "";
      return;
    }
    const idx = this.blocks.findIndex((b) => b.kind === "text");
    const block: StreamBlock = {
      id: "text:main",
      kind: "text",
      rev: this.nextRev(),
      text: cleaned,
      partial,
    };
    this.lastTextVisible = cleaned;
    if (idx === -1) this.blocks = [...this.blocks, block];
    else {
      const next = this.blocks.slice();
      next[idx] = block;
      this.blocks = next;
    }
  }

  private upsertThink(text: string, partial: boolean): void {
    const idx = this.blocks.findIndex((b) => b.kind === "think");
    const block: StreamBlock = {
      id: "think:main",
      kind: "think",
      rev: this.nextRev(),
      text,
      partial,
    };
    if (idx === -1) {
      this.blocks = [block, ...this.blocks.filter((b) => b.kind !== "think")];
    } else {
      const next = this.blocks.slice();
      next[idx] = block;
      this.blocks = next;
    }
  }

  private appendMeta(ev: MetaEvent): void {
    const rev = this.nextRev();
    const block: StreamBlock = {
      id: `meta:${ev.variant}:${rev}`,
      kind: "meta",
      rev,
      variant: ev.variant,
      label: ev.label,
      detail: ev.detail,
    };
    this.blocks = [...this.blocks, block];
  }

  private upsertMeta(
    id: string,
    variant: MetaEvent["variant"],
    label: string,
    detail?: string
  ): void {
    const block: StreamBlock = {
      id,
      kind: "meta",
      rev: this.nextRev(),
      variant,
      label,
      detail,
    };
    const idx = this.blocks.findIndex((b) => b.id === id);
    if (idx === -1) this.blocks = [...this.blocks, block];
    else {
      const next = this.blocks.slice();
      next[idx] = block;
      this.blocks = next;
    }
  }

  /** @returns false if skipped (original still pending). */
  private applyFile(
    path: string,
    content: string,
    done: boolean,
    epoch: number,
    forceExpand: boolean
  ): boolean {
    const displayPath = path.replace(/\\/g, "/").replace(/^\.\//, "");
    const norm = normStreamPath(displayPath);
    const id = diffBlockId(displayPath);
    this.lastContent.set(norm, content);
    this.pendingDone.set(norm, done);
    this.lastDisplayPath.set(norm, displayPath);

    const origRec = this.originals.get(norm);
    if (!origRec || origRec.state === "pending") {
      return false;
    }

    const isCreate = origRec.state === "missing";
    const originalText = origRec.state === "ready" ? origRec.text : "";

    let totalLines = content.length ? content.split("\n").length : 0;

    if (isCreate) {
      const prev = createFilePreview(content);
      totalLines = prev.totalLines;
      this.replaceDiffBlock(id, {
        file: displayPath,
        language: languageFromPath(displayPath),
        lines: prev.lines,
        added: prev.added,
        removed: 0,
        totalLines,
        status: done ? "done" : "streaming",
        contentEpoch: epoch,
        collapsed: false,
      });
    } else if (!done) {
      const r = windowedDiff(originalText, content);
      this.replaceDiffBlock(id, {
        file: displayPath,
        language: languageFromPath(displayPath),
        lines: r.lines,
        added: r.added,
        removed: r.removed,
        totalLines,
        status: "streaming",
        contentEpoch: epoch,
        collapsed: false,
      });
    } else {
      let upgraded = false;
      computeDoneDiffAsync(originalText, content, epoch, (result) => {
        upgraded = true;
        if ((this.fileEpochApplied.get(norm) ?? 0) > epoch) return;
        this.replaceDiffBlock(id, {
          file: displayPath,
          language: languageFromPath(displayPath),
          lines: result.lines,
          added: result.added,
          removed: result.removed,
          totalLines,
          status: "done",
          contentEpoch: epoch,
          collapsed: false,
        });
        this.emitPatch({ blocks: this.blocks });
      });
      if (!upgraded) {
        const r = windowedDiff(originalText, content);
        this.replaceDiffBlock(id, {
          file: displayPath,
          language: languageFromPath(displayPath),
          lines: r.lines,
          added: r.added,
          removed: r.removed,
          totalLines,
          status: "done",
          contentEpoch: epoch,
          collapsed: false,
        });
      }
    }

    if (done && !forceExpand) {
      this.upsertMeta(
        `meta:edited:${norm}`,
        "tool",
        `Edited ${displayPath.split("/").pop()}`,
        displayPath
      );
    }
    return true;
  }

  private replaceDiffBlock(
    id: string,
    data: {
      file: string;
      language: string;
      lines: readonly DiffLineView[];
      added: number;
      removed: number;
      totalLines: number;
      status: "streaming" | "done" | "error";
      contentEpoch: number;
      collapsed?: boolean;
    }
  ): void {
    const block: StreamBlock = {
      id,
      kind: "diff",
      rev: this.nextRev(),
      ...data,
    };
    const idx = this.blocks.findIndex((b) => b.id === id);
    if (idx === -1) {
      this.blocks = [...this.blocks, block];
    } else {
      const next = this.blocks.slice();
      next[idx] = block;
      this.blocks = next;
    }
  }

  private collapseExtraDiffs(): void {
    const diffs = this.blocks.filter((b) => b.kind === "diff") as Extract<
      StreamBlock,
      { kind: "diff" }
    >[];
    const expanded = diffs.filter((d) => !d.collapsed && d.status === "streaming");
    if (expanded.length <= MAX_CONCURRENT_EXPANDED_DIFFS) return;
    const toCollapse = expanded
      .sort((a, b) => a.contentEpoch - b.contentEpoch)
      .slice(0, expanded.length - MAX_CONCURRENT_EXPANDED_DIFFS);
    if (!toCollapse.length) return;
    const collapseIds = new Set(toCollapse.map((d) => d.id));
    this.blocks = this.blocks.map((b) => {
      if (b.kind !== "diff" || !collapseIds.has(b.id)) return b;
      return {
        ...b,
        rev: this.nextRev(),
        collapsed: true,
        lines: [],
      };
    });
  }

  private trimDiffBlocks(): void {
    const diffs = this.blocks.filter((b) => b.kind === "diff");
    if (diffs.length <= MAX_DIFF_BLOCKS_PER_MESSAGE) return;
    const sorted = [...diffs].sort((a, b) => {
      if (a.kind !== "diff" || b.kind !== "diff") return 0;
      return a.contentEpoch - b.contentEpoch;
    });
    const remove = new Set(
      sorted.slice(0, diffs.length - MAX_DIFF_BLOCKS_PER_MESSAGE).map((d) => d.id)
    );
    this.blocks = this.blocks.filter((b) => !remove.has(b.id));
  }
}

