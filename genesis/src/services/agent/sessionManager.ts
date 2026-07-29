import { computeLineDiff } from "../filesystem/diff";

export interface SessionAction {
  toolName: string;
  arguments: Record<string, string>;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface SessionFileChange {
  path: string;
  originalExists: boolean;
  originalContent: string;
  currentContent: string;
  addedLines: number;
  removedLines: number;
  _addedLines?: number;
  _removedLines?: number;
}

export type SessionChangeObserver = (changes: SessionFileChange[]) => void;

export interface RecordFileChangeOptions {
  /**
   * Preferred UI path (usually project-relative with LLM/original casing).
   * Map keys stay case-insensitive; this only affects `change.path`.
   */
  displayPath?: string;
  originalExists?: boolean;
}

function toForward(p: string): string {
  return (p || "").replace(/\\/g, "/");
}

function isAbsoluteDisplay(p: string): boolean {
  const n = toForward(p);
  return /^[a-zA-Z]:/.test(n) || n.startsWith("//") || n.startsWith("/");
}

function basenameUpperCount(p: string): number {
  const base = toForward(p).split("/").pop() || p;
  return (base.match(/[A-Z]/g) || []).length;
}

/**
 * Prefer relative paths and richer filename casing for review UI.
 */
function pickDisplayPath(
  existing: string | undefined,
  candidate: string
): string {
  const c = toForward(candidate).replace(/^\.\//, "");
  if (!c) return existing ? toForward(existing) : c;
  if (!existing) return c;

  const e = toForward(existing).replace(/^\.\//, "");
  const eAbs = isAbsoluteDisplay(e);
  const cAbs = isAbsoluteDisplay(c);
  if (!cAbs && eAbs) return c;
  if (!eAbs && cAbs) return e;

  const eUp = basenameUpperCount(e);
  const cUp = basenameUpperCount(c);
  if (cUp > eUp) return c;
  if (eUp > cUp) return e;

  // Same casing quality: prefer the candidate when it introduces new PascalCase segments
  if (c !== c.toLowerCase() && e === e.toLowerCase()) return c;

  return e;
}

/**
 * Merge resolved relative path with raw path segment casing (LLM intent).
 */
export function mergePathCasing(rawPath: string, relativeResolved: string): string {
  const raw = toForward(rawPath).replace(/^\.\//, "");
  let rel = toForward(relativeResolved).replace(/^\.\//, "");
  if (!rel) return raw || rel;
  if (!raw) return rel;

  const rawSegs = raw.split("/").filter(Boolean);
  const relSegs = rel.split("/").filter(Boolean);
  if (rawSegs.length === 0) return rel;
  if (relSegs.length === 0) return raw;

  // Align from the end (basename first) — raw may be absolute or shorter
  const out = [...relSegs];
  const n = Math.min(rawSegs.length, relSegs.length);
  for (let i = 0; i < n; i++) {
    const ri = rawSegs[rawSegs.length - 1 - i];
    const oi = out.length - 1 - i;
    if (ri.toLowerCase() === out[oi].toLowerCase()) {
      const ru = (ri.match(/[A-Z]/g) || []).length;
      const ou = (out[oi].match(/[A-Z]/g) || []).length;
      if (ru >= ou) out[oi] = ri;
    }
  }
  return out.join("/");
}

export class SessionManager {
  private static userPrompt: string = "";
  private static actions: SessionAction[] = [];
  private static failureCount: Map<string, number> = new Map();
  private static fileChanges: Map<string, SessionFileChange> = new Map();
  private static observers: Set<SessionChangeObserver> = new Set();

  // [AD-01] Global Constraints (Extract constraints from user prompts)
  private static globalConstraints: string[] = [];

  /**
   * Start a new agent turn. Does NOT clear fileChanges — continue/resume must
   * keep the review list until Keep All / Undo All. Call `clearFileChanges`
   * explicitly on goal-shift when appropriate.
   */
  static initializeSession(prompt: string): void {
    this.userPrompt = prompt;
    this.actions = [];
    this.failureCount.clear();
    this.globalConstraints = [];
    this.extractAndMergeConstraints(prompt);

    (globalThis as any).getSessionConstraints = () => this.getGlobalConstraints();

    this.notifyObservers();
  }

  private static extractAndMergeConstraints(prompt: string): void {
    const constraintKeywords = /절대|반드시|규칙|제약|조건/g;
    if (constraintKeywords.test(prompt)) {
      if (!this.globalConstraints.includes(prompt)) {
        this.globalConstraints.push(prompt);
      }
    }
  }

  static getGlobalConstraints(): string {
    if (this.globalConstraints.length === 0) return "No active constraints.";
    return this.globalConstraints.map((c, i) => `${i + 1}. ${c}`).join("\n");
  }

  static getUserPrompt(): string {
    return this.userPrompt;
  }

  static getActions(): SessionAction[] {
    return this.actions;
  }

  static logAction(
    toolName: string,
    args: Record<string, string>,
    success: boolean,
    error?: string
  ): void {
    this.actions.push({
      toolName,
      arguments: args,
      success,
      error,
      timestamp: Date.now(),
    });


    if (this.actions.length > 50) {
      this.actions.shift();
    }

    if (!success) {
      const errorSub = (error || "").substring(0, 30);
      const key = `${toolName}:${errorSub}`;
      const current = this.failureCount.get(key) || 0;
      this.failureCount.set(key, current + 1);
    }
  }

  static getFailureRate(toolName: string, error?: string): number {
    const errorSub = (error || "").substring(0, 30);
    const key = `${toolName}:${errorSub}`;
    return this.failureCount.get(key) || 0;
  }

  static generateSessionSummaryPrompt(): string {
    if (this.actions.length === 0) return "";

    let prompt = "### Session Actions History (Self-Correction context)\n";
    prompt += "You have executed the following actions in this session so far:\n";

    for (const act of this.actions.slice(-8)) {
      if (act.success) {
        const pathArg =
          act.arguments.path || act.arguments.old_path || act.arguments.command || "";
        const detail = pathArg ? ` → ${pathArg}` : "";
        prompt += `- Tool \`${act.toolName}\`${detail}: ✅ Success\n`;
      } else {
        prompt += `- Tool \`${act.toolName}\`: ❌ FAILED: ${act.error}\n`;
      }
    }

    return prompt;
  }

  static addObserver(observer: SessionChangeObserver): () => void {
    this.observers.add(observer);
    observer(Array.from(this.fileChanges.values()));
    return () => this.observers.delete(observer);
  }

  private static notifyObservers(): void {
    const changes = Array.from(this.fileChanges.values());
    this.observers.forEach((obs) => obs(changes));
  }

  static getFileChanges(): SessionFileChange[] {
    return Array.from(this.fileChanges.values());
  }

  static getFileChange(path: string): SessionFileChange | undefined {
    const normPath = toForward(path).toLowerCase();
    return this.fileChanges.get(normPath);
  }

  /**
   * Track a file mutation for the review panel.
   * @param path Resolved absolute or relative path (used for case-insensitive key)
   * @param opts.displayPath Preferred UI path (project-relative + original casing)
   */
  static recordFileChange(
    path: string,
    originalContent: string,
    currentContent: string,
    opts?: RecordFileChangeOptions
  ): void {
    const cleanPath = toForward(path);
    const normPath = cleanPath.toLowerCase();
    const hint = opts?.displayPath ? toForward(opts.displayPath).replace(/^\.\//, "") : "";

    const existing = this.fileChanges.get(normPath);
    const baseContent = existing ? existing.originalContent : originalContent;
    const originalExists = existing
      ? existing.originalExists
      : opts?.originalExists ?? true;

    let candidate = hint || cleanPath;
    // If hint is absolute-looking and cleanPath is relative (or vice versa), prefer relative hint
    if (hint && isAbsoluteDisplay(hint) && !isAbsoluteDisplay(cleanPath)) {
      candidate = cleanPath;
    }
    if (hint && !isAbsoluteDisplay(hint)) {
      candidate = hint;
    }

    const displayPath = pickDisplayPath(existing?.path, candidate);

    const changeObj = {
      path: displayPath,
      originalExists,
      originalContent: baseContent,
      currentContent,
      _addedLines: undefined as number | undefined,
      _removedLines: undefined as number | undefined,
      get addedLines() {
        if (this._addedLines === undefined) {
          const diffs = computeLineDiff(this.originalContent, this.currentContent);
          this._addedLines = diffs.filter((d) => d.type === "added").length;
          this._removedLines = diffs.filter((d) => d.type === "removed").length;
        }
        return this._addedLines;
      },
      get removedLines() {
        if (this._removedLines === undefined) {
          const diffs = computeLineDiff(this.originalContent, this.currentContent);
          this._addedLines = diffs.filter((d) => d.type === "added").length;
          this._removedLines = diffs.filter((d) => d.type === "removed").length;
        }
        return this._removedLines;
      },
    };

    this.fileChanges.set(normPath, changeObj as SessionFileChange);
    this.notifyObservers();
  }

  static clearFileChanges(): void {
    this.fileChanges.clear();
    this.notifyObservers();
  }

  static removeFileChange(path: string): void {
    const normPath = toForward(path).toLowerCase();
    this.fileChanges.delete(normPath);
    this.notifyObservers();
  }
}
