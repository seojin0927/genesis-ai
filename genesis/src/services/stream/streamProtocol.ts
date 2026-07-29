/**
 * Stream block protocol — runtime objects are SSOT; XML is serialize-only.
 */

import type { DiffLine } from "./diff/types";

export type BlockRev = number;

export type DiffLineView = DiffLine & {
  /** Optional display key for tokenize cache */
  key?: string;
};

export type DiffBlockStatus = "streaming" | "done" | "error";

export type StreamBlock =
  | {
      id: string;
      kind: "text";
      rev: BlockRev;
      text: string;
      partial: boolean;
    }
  | {
      id: string;
      kind: "diff";
      rev: BlockRev;
      file: string;
      language: string;
      lines: readonly DiffLineView[];
      added: number;
      removed: number;
      totalLines: number;
      status: DiffBlockStatus;
      contentEpoch: number;
      collapsed?: boolean;
    }
  | {
      id: string;
      kind: "meta";
      rev: BlockRev;
      variant: "thought" | "explored" | "tool" | "info";
      label: string;
      detail?: string;
    }
  | {
      id: string;
      kind: "think";
      rev: BlockRev;
      text: string;
      partial: boolean;
    };

export type StreamBlockPatch = {
  content?: string;
  blocks?: StreamBlock[];
  reasoning?: string;
};

export function normStreamPath(path: string): string {
  return (path || "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

export function diffBlockId(path: string): string {
  return `diff:${normStreamPath(path)}`;
}

export function languageFromPath(path: string): string {
  const base = path.split(/[/\\]/).pop() || path;
  const ext = (base.split(".").pop() || "").toLowerCase();
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    js: "javascript",
    jsx: "jsx",
    json: "json",
    py: "python",
    rs: "rust",
    css: "css",
    html: "html",
    md: "markdown",
    toml: "toml",
    yml: "yaml",
    yaml: "yaml",
  };
  return map[ext] || ext || "text";
}

export function languageBadge(path: string): string {
  const base = path.split(/[/\\]/).pop() || path;
  const ext = (base.split(".").pop() || "").toUpperCase();
  if (ext === "TSX") return "TSX";
  if (ext === "TS") return "TS";
  if (ext === "JSX") return "JSX";
  if (ext === "JS") return "JS";
  if (ext.length <= 4) return ext || "FILE";
  return "FILE";
}
