/**
 * Incremental tag stripper — O(n) over new slices; holds partial tag tails.
 * Implemented as an explicit state machine for robustness (no generator dropping chunks).
 */

const HIDE_TAGS = new Set([
  "tool_call",
  "tool_response",
  "done",
  "redacted_thinking",
]);

export class StreamingParser {
  private buf = "";
  private mode: "text" | "think" | "hide" = "text";
  private hideDepth = 0;
  private thinkAcc = "";
  private isThinkPartial = false;

  constructor() {}

  resetAndConsume(full: string): { text: string; think: string; thinkPartial: boolean } {
    this.buf = "";
    this.mode = "text";
    this.hideDepth = 0;
    this.thinkAcc = "";
    this.isThinkPartial = false;
    return this.push(full);
  }

  push(chunk: string): { text: string; think: string; thinkPartial: boolean } {
    this.buf += chunk;
    let textOut = "";
    let i = 0;

    while (i < this.buf.length) {
      if (this.mode === "hide") {
        const close = this.buf.indexOf("</", i);
        if (close === -1) {
          this.buf = this.buf.slice(Math.max(i, this.buf.length - 24));
          i = 0;
          break;
        }
        const end = this.buf.indexOf(">", close);
        if (end === -1) {
          this.buf = this.buf.slice(close);
          i = 0;
          break;
        }
        const tagName = this.buf.slice(close + 2, end).trim().split(/\s/)[0].toLowerCase();
        i = end + 1;
        if (HIDE_TAGS.has(tagName) || tagName === "think" || tagName === "thought") {
          this.hideDepth = Math.max(0, this.hideDepth - 1);
          if (this.hideDepth === 0) {
            this.mode = "text";
          }
        }
        continue;
      }

      if (this.mode === "think") {
        const closeThink = this.findCloseThink(this.buf, i);
        if (!closeThink) {
          this.thinkAcc += this.buf.slice(i);
          this.buf = "";
          i = 0;
          break;
        }
        this.thinkAcc += this.buf.slice(i, closeThink.index);
        i = closeThink.end;
        this.mode = "text";
        continue;
      }

      // text mode
      const lt = this.buf.indexOf("<", i);
      if (lt === -1) {
        textOut += this.buf.slice(i);
        this.buf = "";
        i = 0;
        break;
      }
      if (lt > i) {
        textOut += this.buf.slice(i, lt);
      }
      const gt = this.buf.indexOf(">", lt);
      if (gt === -1) {
        this.buf = this.buf.slice(lt);
        i = 0;
        break;
      }
      const rawTag = this.buf.slice(lt + 1, gt);
      const isClose = rawTag.startsWith("/");
      const name = (isClose ? rawTag.slice(1) : rawTag).trim().split(/\s/)[0].toLowerCase();
      i = gt + 1;

      if (name === "think" || name === "thought") {
        if (!isClose) {
          this.mode = "think";
        }
        continue;
      }
      if (HIDE_TAGS.has(name)) {
        if (!isClose) {
          this.mode = "hide";
          this.hideDepth++;
        }
        continue;
      }
      // unknown tag — keep as text
      textOut += this.buf.slice(lt, gt + 1);
    }

    if (this.buf.length > 0 && i > 0) {
      this.buf = this.buf.slice(i);
    }

    this.isThinkPartial = this.mode === "think";

    return {
      text: textOut,
      think: this.thinkAcc,
      thinkPartial: this.isThinkPartial
    };
  }

  private findCloseThink(s: string, from: number): { index: number; end: number } | null {
    const a = s.indexOf("</think>", from);
    const b = s.indexOf("</thought>", from);
    if (a === -1 && b === -1) return null;
    if (a === -1) return { index: b, end: b + "</thought>".length };
    if (b === -1) return { index: a, end: a + "</think>".length };
    return a < b
      ? { index: a, end: a + "</think>".length }
      : { index: b, end: b + "</thought>".length };
  }
}
