/**
 * Run Continuity Engine — single source of truth for agent abort / recovery
 * decisions during implement/edit runs.
 *
 * Goal: never terminal-abort on a recoverable policy/tool mismatch (especially
 * greenfield entry wiring: missing App.tsx). Abort only when the model has
 * ignored a prescribed action repeatedly, or quality repairs are exhausted.
 */

import { extractToolErrorCode } from "../stream/sanitizeVisibleText";
import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { ProjectManager } from "../project/projectManager";
import type { FileNode } from "../filesystem/fileSystemService";
import type { ExecutionPlan, TaskItem } from "./planner";
import { isEntryPath, normPath } from "./implementPhase";
import { isWireTask } from "./fileManifest";

export type ContinuityClass =
  | "transient" // network / empty — never terminal from this alone
  | "guidance" // PLAN_PATH / ACTIVE_TASK — nudge, soft budget
  | "actionable" // FILE_MISSING / READ_GATE / WIRE_REQUIRED — must switch tool
  | "quality" // CANDIDATE_REJECTED — per-task repair budget
  | "fatal"; // true unrecoverable

export interface ContinuityDecision {
  code: string;
  classification: ContinuityClass;
  /** Exact next action the model must take (injected into repair/tool_response). */
  prescribedAction: string;
  /** Human/LLM nudge appended to tool_response / TASK_REPAIR. */
  nudge: string;
  /** Schedule repairActiveTask + abort serial batch (give model a fresh turn). */
  requestRepair: boolean;
  /** Terminal-stop the whole agent run. */
  terminal: boolean;
  /** Terminal reason (when terminal=true). */
  terminalReason?: string;
  /** Fingerprint keys (tool:path=...) to clear so the prescribed tool can run. */
  clearFingerprintPrefixes: string[];
  /** Soft: do not count toward "same error recovery repeated" terminal. */
  suppressRepeatTerminal: boolean;
}

export interface ContinuityFailureInput {
  toolName: string;
  path: string;
  executionError: string;
  loopCount: number;
  intent: string;
  phase: string;
  maxRepairsPerTask: number;
  /** True when repairActiveTask still has budget. */
  canRepairTask: boolean;
  activeTaskPath?: string;
}

/** Per-run mutable continuity ledger (one instance per agent.run). */
export class RunContinuityLedger {
  /** path(lower) → set of tools that were attempted (success or fail). */
  private attemptedTools = new Map<string, Set<string>>();
  /** path(lower) → set of tools that succeeded. */
  private succeededTools = new Map<string, Set<string>>();
  /** continuityKey → recovery request loop index. */
  private recoveryAt = new Map<string, number>();
  /** continuityKey → how many times we scheduled a recovery for this class+path. */
  private recoveryCount = new Map<string, number>();
  /** path(lower) → last prescribed action string. */
  private lastPrescription = new Map<string, string>();

  noteAttempt(toolName: string, path: string): void {
    const key = canonPath(path);
    if (!key) return;
    if (!this.attemptedTools.has(key)) this.attemptedTools.set(key, new Set());
    this.attemptedTools.get(key)!.add(toolName);
  }

  noteSuccess(toolName: string, path: string): void {
    const key = canonPath(path);
    if (!key) return;
    this.noteAttempt(toolName, path);
    if (!this.succeededTools.has(key)) this.succeededTools.set(key, new Set());
    this.succeededTools.get(key)!.add(toolName);
    // Progress on this path — clear recovery counters tied to it
    for (const rk of [...this.recoveryAt.keys()]) {
      if (rk.includes(`|${key}|`)) {
        this.recoveryAt.delete(rk);
        this.recoveryCount.delete(rk);
      }
    }
    this.lastPrescription.delete(key);
  }

  hasAttempted(toolName: string, path: string): boolean {
    return this.attemptedTools.get(canonPath(path))?.has(toolName) === true;
  }

  hasSucceeded(toolName: string, path: string): boolean {
    return this.succeededTools.get(canonPath(path))?.has(toolName) === true;
  }

  decide(input: ContinuityFailureInput): ContinuityDecision {
    const code = extractToolErrorCode(input.executionError);
    const path = normPath(input.path || "");
    const pathKey = canonPath(path);
    const classification = classifyError(code, input.executionError);
    const prescription = prescribeAction({
      code,
      toolName: input.toolName,
      path,
      phase: input.phase,
      error: input.executionError,
    });

    const continuityKey = buildContinuityKey(
      classification,
      code,
      pathKey,
      prescription.actionId
    );

    // Always record the failed attempt
    this.noteAttempt(input.toolName, path);

    const base: ContinuityDecision = {
      code,
      classification,
      prescribedAction: prescription.action,
      nudge: prescription.nudge,
      requestRepair: false,
      terminal: false,
      clearFingerprintPrefixes: prescription.clearFingerprints,
      suppressRepeatTerminal: false,
    };

    if (input.intent !== "implement" && input.intent !== "edit" && input.intent !== "debug" && input.intent !== "refactor") {
      return { ...base, requestRepair: false };
    }

    // ── fatal ──────────────────────────────────────────────────────────
    if (classification === "fatal") {
      return {
        ...base,
        terminal: true,
        terminalReason: `${code}: ${input.executionError.slice(0, 180)}`,
      };
    }

    // ── quality (CANDIDATE_REJECTED) ────────────────────────────────────
    if (classification === "quality") {
      if (!input.canRepairTask) {
        return {
          ...base,
          terminal: true,
          requestRepair: false,
          terminalReason:
            `활성 작업 "${input.activeTaskPath || path || "unknown"}"이 ` +
            `${input.maxRepairsPerTask}회의 품질 복구 후에도 합격 조건을 충족하지 못했습니다.`,
        };
      }
      return {
        ...base,
        requestRepair: true,
        suppressRepeatTerminal: true,
      };
    }

    // ── actionable: FILE_MISSING / READ_GATE / WIRE_REQUIRED / MUTATE_POLICY
    if (classification === "actionable") {
      // Critical: missing entry/file — NEVER terminal until write_file/create_file
      // has actually been attempted on that path. This is the App.tsx death loop.
      if (code === "[FILE_MISSING]" || /FILE_MISSING/i.test(code)) {
        const wrote =
          this.hasAttempted("write_file", path) ||
          this.hasAttempted("create_file", path);
        if (!wrote) {
          this.markRecovery(continuityKey, input.loopCount);
          this.lastPrescription.set(pathKey, prescription.action);
          return {
            ...base,
            requestRepair: true,
            suppressRepeatTerminal: true,
            nudge:
              prescription.nudge +
              `\n[CONTINUITY] write_file/create_file has NOT been attempted for "${path}" yet. ` +
              `Terminal abort is suppressed until a create attempt runs.`,
          };
        }
      }

      // READ_GATE: never terminal until a successful read happened for the path
      if (code === "[READ_GATE]") {
        const readOk = this.hasSucceeded("read_file", path);
        if (!readOk) {
          this.markRecovery(continuityKey, input.loopCount);
          return {
            ...base,
            requestRepair: true,
            suppressRepeatTerminal: true,
          };
        }
      }

      // WIRE_REQUIRED / MUTATE_POLICY on write of existing entry: need edit, not write
      if (code === "[WIRE_REQUIRED]" || code === "[MUTATE_POLICY]") {
        const edited =
          this.hasAttempted("edit_file", path) ||
          this.hasAttempted("replace_lines", path) ||
          this.hasAttempted("patch_file", path);
        if (!edited) {
          this.markRecovery(continuityKey, input.loopCount);
          return {
            ...base,
            requestRepair: true,
            suppressRepeatTerminal: true,
            clearFingerprintPrefixes: [
              ...prescription.clearFingerprints,
              `edit_file:path=${path}`,
              `replace_lines:path=${path}`,
              `read_file:path=${path}`,
            ],
          };
        }
      }

      // Prescribed action ignored: model kept using the wrong tool after recovery
      const prevAt = this.recoveryAt.get(continuityKey);
      const prevCount = this.recoveryCount.get(continuityKey) || 0;
      const maxActionable = Math.max(3, input.maxRepairsPerTask + 1);

      if (prevAt == null) {
        this.markRecovery(continuityKey, input.loopCount);
        return { ...base, requestRepair: true };
      }

      // Still in the same loop that requested recovery — don't terminal
      if (input.loopCount <= prevAt) {
        return { ...base, requestRepair: false, suppressRepeatTerminal: true };
      }

      // Model got a full turn after recovery but still failed the same way
      if (prevCount >= maxActionable) {
        return {
          ...base,
          terminal: true,
          terminalReason:
            `동일한 오류 복구가 반복되었습니다: ${code} (${path || "unknown"}). ` +
            `Required action was: ${prescription.action}`,
        };
      }

      // Give another recovery round with stronger nudge
      this.markRecovery(continuityKey, input.loopCount);
      return {
        ...base,
        requestRepair: true,
        nudge:
          prescription.nudge +
          `\n[CONTINUITY RETRY ${prevCount + 1}/${maxActionable}] You ignored the prescribed action. Do ONLY: ${prescription.action}`,
      };
    }

    // ── guidance (PLAN_PATH / ACTIVE_TASK / PATH_REQUIRED) ──────────────
    if (classification === "guidance") {
      const prevAt = this.recoveryAt.get(continuityKey);
      const prevCount = this.recoveryCount.get(continuityKey) || 0;
      if (prevAt == null || input.loopCount > prevAt) {
        if (prevCount >= 6) {
          return {
            ...base,
            terminal: true,
            terminalReason:
              `계획 경로 지시(${code})를 ${prevCount}회 무시하여 중단했습니다 (${path || "unknown"}).`,
          };
        }
        this.markRecovery(continuityKey, input.loopCount);
        return { ...base, requestRepair: true, suppressRepeatTerminal: true };
      }
      return { ...base, suppressRepeatTerminal: true };
    }

    // transient — never terminal from continuity alone
    return { ...base, suppressRepeatTerminal: true };
  }

  private markRecovery(key: string, loopCount: number): void {
    this.recoveryAt.set(key, loopCount);
    this.recoveryCount.set(key, (this.recoveryCount.get(key) || 0) + 1);
  }
}

function canonPath(path: string): string {
  return normPath(path).toLowerCase();
}

function buildContinuityKey(
  classification: ContinuityClass,
  code: string,
  pathKey: string,
  actionId: string
): string {
  // Key by class+path+prescribed action — NOT by the failing tool name —
  // so read_file and edit_file FILE_MISSING share one recovery budget, and
  // switching to write_file (different actionId) starts a fresh budget.
  return `${classification}|${code}|${pathKey}|${actionId}`;
}

function classifyError(code: string, raw: string): ContinuityClass {
  if (/\[CANDIDATE_REJECTED\]/.test(code) || /CANDIDATE_REJECTED/.test(raw)) {
    return "quality";
  }
  if (
    /\[FILE_MISSING\]|\[READ_GATE\]|\[WIRE_REQUIRED\]|\[MUTATE_POLICY\]|\[FRESH_READ_REQUIRED\]|\[FILE EDIT ERROR\]|\[CREATE_EXISTS\]/.test(
      code
    ) ||
    /FILE_MISSING|READ_GATE|WIRE_REQUIRED|MUTATE_POLICY|FRESH_READ_REQUIRED/.test(
      raw
    )
  ) {
    return "actionable";
  }
  if (
    /\[PLAN_PATH_REQUIRED\]|\[ACTIVE_TASK_REQUIRED\]|\[PATH_REQUIRED\]|\[PATH SANDBOX ERROR\]|\[CREATE_DONE\]/.test(
      code
    ) ||
    /PLAN_PATH_REQUIRED|ACTIVE_TASK_REQUIRED|PATH_REQUIRED|PATH SANDBOX/.test(
      raw
    )
  ) {
    return "guidance";
  }
  if (/연결 실패|ECONNRESET|timed out|failed to fetch|CORS/i.test(raw)) {
    return "transient";
  }
  // Default: treat unknown as guidance (recoverable) rather than fatal —
  // false fatal aborts are worse than an extra recovery round.
  return "guidance";
}

function prescribeAction(opts: {
  code: string;
  toolName: string;
  path: string;
  phase: string;
  error: string;
}): { action: string; actionId: string; nudge: string; clearFingerprints: string[] } {
  const { code, path, phase, error } = opts;
  const entry = path && isEntryPath(path);

  if (/FILE_MISSING/i.test(code) || /FILE_MISSING/i.test(error)) {
    const action = entry
      ? `write_file path="${path}" with COMPLETE entry contents (imports + render)`
      : `write_file path="${path}" with COMPLETE file contents`;
    return {
      action,
      actionId: `write:${canonPath(path)}`,
      nudge:
        `[ACTION REQUIRED] Path does not exist. Do NOT read_file/edit_file/list_directory. ` +
        `Call ${action}.`,
      clearFingerprints: [
        `write_file:path=${path}`,
        `create_file:path=${path}`,
      ],
    };
  }

  if (/READ_GATE|FRESH_READ_REQUIRED/i.test(code) || /READ_GATE|FRESH_READ/i.test(error)) {
    return {
      action: `read_file path="${path}"`,
      actionId: `read:${canonPath(path)}`,
      nudge: `[ACTION REQUIRED] Call read_file path="${path}" once, then edit_file/replace_lines.`,
      clearFingerprints: [`read_file:path=${path}`],
    };
  }

  if (/WIRE_REQUIRED|MUTATE_POLICY/i.test(code) || /WIRE_REQUIRED|MUTATE_POLICY/i.test(error)) {
    if (/write_file on existing entry|never be fully rewritten|forbidden/i.test(error)) {
      return {
        action: `read_file path="${path}" then edit_file/replace_lines (surgical wire)`,
        actionId: `edit:${canonPath(path)}`,
        nudge:
          `[ACTION REQUIRED] Entry already exists — do NOT write_file. ` +
          `read_file path="${path}", then edit_file or replace_lines to import/render.`,
        clearFingerprints: [
          `read_file:path=${path}`,
          `edit_file:path=${path}`,
          `replace_lines:path=${path}`,
        ],
      };
    }
    // Component polish blocked during wire — go to entry
    const wireHint =
      error.match(/path="([^"]+)"/)?.[1] ||
      (phase === "wire" ? path : "");
    return {
      action: wireHint
        ? `edit_file path="${wireHint}" (import + render)`
        : `edit_file the WIRE_PATH entry`,
      actionId: `wire-edit:${canonPath(wireHint || path)}`,
      nudge: `[ACTION REQUIRED] Stop editing components. Wire the entry: ${wireHint || "WIRE_PATH"}.`,
      clearFingerprints: wireHint
        ? [
            `edit_file:path=${wireHint}`,
            `replace_lines:path=${wireHint}`,
            `read_file:path=${wireHint}`,
          ]
        : [],
    };
  }

  if (/PLAN_PATH_REQUIRED|ACTIVE_TASK_REQUIRED|PATH_REQUIRED/i.test(code)) {
    const hinted =
      error.match(/write_file path="([^"]+)"/)?.[1] ||
      error.match(/edit_file path="([^"]+)"/)?.[1] ||
      error.match(/Complete "([^"]+)"/)?.[1] ||
      path;
    return {
      action: `Use the locked/active path "${hinted}" exactly`,
      actionId: `plan:${canonPath(hinted)}`,
      nudge: `[ACTION REQUIRED] Stay on locked plan path: "${hinted}".`,
      clearFingerprints: hinted
        ? [`write_file:path=${hinted}`, `edit_file:path=${hinted}`]
        : [],
    };
  }

  return {
    action: "Retry with the corrected tool/path from the error message",
    actionId: `other:${code}:${canonPath(path)}`,
    nudge: `[ACTION REQUIRED] Fix the error and continue. Do not repeat the identical failing call.`,
    clearFingerprints: path ? [`${opts.toolName}:path=${path}`] : [],
  };
}

// ─── Entry path resolution (prefer files that actually exist) ───────────────

const ENTRY_CANDIDATES = [
  "src/App.tsx",
  "src/App.jsx",
  "src/main.tsx",
  "src/main.jsx",
  "src/index.tsx",
  "src/index.jsx",
  "App.tsx",
  "main.tsx",
  "main.py",
  "src/main.rs",
  "src/index.ts",
  "src/lib.rs",
];

function walkTreeRel(node: FileNode): string[] {
  const out: string[] = [];
  const collect = (n: FileNode) => {
    if (!n.is_dir && n.path) {
      out.push(n.path.replace(/\\/g, "/"));
    }
    for (const c of n.children || []) collect(c);
  };
  collect(node);
  return out;
}

/**
 * Pick the best entry path: an existing candidate on disk, else the stack default.
 */
function resolvePreferredEntryPath(
  projectRoot: string | null | undefined,
  fallback: string
): string {
  const fb = normPath(fallback || "src/App.tsx");
  if (!projectRoot) return fb;

  const tree = ProjectManager.getFileTree();
  const absPaths = tree ? walkTreeRel(tree) : [];
  const rootNorm = projectRoot.replace(/\\/g, "/").replace(/\/$/, "");

  const toRel = (abs: string): string => {
    const a = abs.replace(/\\/g, "/");
    if (a.toLowerCase().startsWith(rootNorm.toLowerCase() + "/")) {
      return a.slice(rootNorm.length + 1);
    }
    return a;
  };

  const existingRels = new Set(
    absPaths.map(toRel).map((p) => p.replace(/^\.\//, ""))
  );

  // Prefer existing candidates in order
  for (const cand of ENTRY_CANDIDATES) {
    if (existingRels.has(cand)) return cand;
    // Also match by basename ending
    for (const rel of existingRels) {
      if (rel === cand || rel.endsWith("/" + cand) || rel.toLowerCase() === cand.toLowerCase()) {
        return rel.includes("/") ? rel : cand;
      }
    }
  }

  // Basename match for App.tsx / main.tsx anywhere under src/
  for (const rel of existingRels) {
    if (/(?:^|\/)App\.(tsx|jsx)$/i.test(rel)) return rel;
  }
  for (const rel of existingRels) {
    if (/(?:^|\/)main\.(tsx|jsx|ts|js)$/i.test(rel) && !/node_modules/.test(rel)) {
      return rel;
    }
  }

  return fb;
}

/**
 * Async existence check — used when tree may be stale.
 */
async function resolveEntryPathAsync(
  projectRoot: string,
  fallback: string
): Promise<string> {
  const fromTree = resolvePreferredEntryPath(projectRoot, fallback);
  // If tree found a real file, trust it
  if (fromTree !== normPath(fallback)) {
    try {
      await FileSystemService.readFile(
        PathResolver.resolvePath(fromTree, projectRoot)
      );
      return fromTree;
    } catch {
      /* fall through */
    }
  }

  for (const cand of ENTRY_CANDIDATES) {
    try {
      await FileSystemService.readFile(
        PathResolver.resolvePath(cand, projectRoot)
      );
      return cand;
    } catch {
      /* try next */
    }
  }
  return normPath(fallback);
}

/**
 * Rewrite wire-role tasks to the resolved entry path when the planned
 * App.tsx does not exist but another entry does (or keep App.tsx for greenfield).
 */
export async function alignPlanWirePath(
  plan: ExecutionPlan,
  projectRoot: string,
  stackFallback: string
): Promise<ExecutionPlan> {
  const resolved = await resolveEntryPathAsync(projectRoot, stackFallback);
  let changed = false;
  const tasks: TaskItem[] = plan.tasks.map((t) => {
    if (!t.filePath) return t;
    if (!isWireTask(t) && !isEntryPath(t.filePath)) return t;
    if (isWireTask(t) || isEntryPath(t.filePath)) {
      // Only retarget if planned path missing AND resolved exists (or both missing → keep resolved default)
      const planned = normPath(t.filePath);
      if (planned === resolved) return t;
      // If planned exists on disk, keep it
      // (sync check via resolved preference already handled)
      if (isWireTask(t) && planned !== resolved) {
        // Prefer resolved when planned file is absent
        changed = true;
        return { ...t, filePath: resolved };
      }
    }
    return t;
  });

  // Verify planned wire path existence: if App.tsx missing but main.tsx exists, switch
  const wire = tasks.find((t) => isWireTask(t));
  if (wire?.filePath) {
    let plannedExists = false;
    try {
      await FileSystemService.readFile(
        PathResolver.resolvePath(wire.filePath, projectRoot)
      );
      plannedExists = true;
    } catch {
      plannedExists = false;
    }
    if (!plannedExists && resolved !== normPath(wire.filePath)) {
      let resolvedExists = false;
      try {
        await FileSystemService.readFile(
          PathResolver.resolvePath(resolved, projectRoot)
        );
        resolvedExists = true;
      } catch {
        resolvedExists = false;
      }
      // Switch only when another entry actually exists; greenfield keeps App.tsx
      if (resolvedExists) {
        wire.filePath = resolved;
        changed = true;
      }
    }
  }

  if (!changed && !wire) return plan;

  const files = [
    ...new Set(
      (plan.files_to_modify || [])
        .map(normPath)
        .map((p) => (isEntryPath(p) ? (wire?.filePath ? normPath(wire.filePath) : p) : p))
        .concat(tasks.map((t) => normPath(t.filePath || "")).filter(Boolean))
    ),
  ];

  return { ...plan, tasks, files_to_modify: files };
}
