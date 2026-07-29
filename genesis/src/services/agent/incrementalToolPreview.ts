import { ResponseParser, type ParsedToolCall } from "./parser";

const TAIL_CHARS = 512;

function findToolStart(text: string): number {
  const xml = text.lastIndexOf("<tool_call");
  const jsonMatches = [
    ...text.matchAll(/\{\s*"(?:name|tool)"\s*:\s*"/g),
  ];
  const json =
    jsonMatches.length > 0
      ? jsonMatches[jsonMatches.length - 1].index ?? -1
      : -1;
  return Math.max(xml, json);
}

export class IncrementalToolPreview {
  private tail = "";
  private active = "";

  push(chunk: string): void {
    if (!chunk) return;
    if (this.active) {
      this.active += chunk;
      return;
    }
    const candidate = this.tail + chunk;
    const start = findToolStart(candidate);
    if (start >= 0) {
      this.active = candidate.slice(start);
      this.tail = "";
      return;
    }
    this.tail = candidate.slice(-TAIL_CHARS);
  }

  parse(): ParsedToolCall | null {
    if (!this.active) return null;
    return ResponseParser.parseStreamingToolCall(this.active);
  }

  recommendedIntervalMs(): number {
    if (this.active.length > 64_000) return 160;
    if (this.active.length > 16_000) return 80;
    return 32;
  }

  get activeLength(): number {
    return this.active.length;
  }
}
