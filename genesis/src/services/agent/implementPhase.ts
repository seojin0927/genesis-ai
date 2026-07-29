import type { ExecutionPlan, TaskItem } from "./planner";
import { Planner, type ProjectStack } from "./planner";
import { isCreateTask, isWireTask, isVerifyTask } from "./fileManifest";
import { getPathQualityContract } from "./qualityContract";
import type { QualityTier } from "./qualityTier";
import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";

/** Runtime phase for implement intent — replaces stacked H12–H16 guards. */
export type ImplementPhase = "create" | "wire" | "verify" | "done";

const ENTRY_RE =
  /^(?:(?:src|app)\/)?(?:main|index|App)\.(?:tsx?|jsx?|py|rs)$/i;
const COMPONENT_SRC_RE =
  /(?:^|\/)(?:components|pages|views|features|screens)\//i;

export function normPath(p: string): string {
  return (p || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

export function canonicalPlanPath(p: string): string {
  return normPath(p).toLowerCase();
}

export function isEntryPath(p: string): boolean {
  return ENTRY_RE.test(normPath(p));
}

function isComponentSourcePath(p: string): boolean {
  const n = normPath(p);
  return (
    COMPONENT_SRC_RE.test(n) &&
    /\.(tsx?|jsx?)$/i.test(n) &&
    !isEntryPath(n)
  );
}

function findPendingCreatePaths(plan: ExecutionPlan): string[] {
  const pending = plan.tasks.filter(
    (t) =>
      (t.status === "pending" || t.status === "in-progress") &&
      t.filePath &&
      !isEntryPath(t.filePath) &&
      isCreateTask(t)
  );
  return [
    ...new Set(
      pending
        .map((t) => normPath(t.filePath!))
        .filter(
          (p) =>
            isComponentSourcePath(p) ||
            /\.(tsx?|jsx?|css|module\.css|py|rs)$/i.test(p)
        )
    ),
  ];
}

export function findPendingCreatePath(plan: ExecutionPlan): string {
  const paths = findPendingCreatePaths(plan);
  if (paths.length === 0) return "";
  if (paths.length === 1) return paths[0];
  // Prefer first source file over css companion for empty-path inject
  const code = paths.find((p) => !/\.css$/i.test(p));
  return code || paths[0];
}

function isAllowedCreatePath(
  plan: ExecutionPlan,
  path: string
): boolean {
  const n = normPath(path);

  // Allow ANY pending create-role path (+ CSS companion).
  // Single-file-only focus caused false infinite-loop aborts when SLMs
  // batch-write elite feature-slice files in one turn (PLAN_PATH_REQUIRED × N).
  const pending = findPendingCreatePaths(plan);
  if (pending.length === 0) {
    // No pending create left: allow overwrite/tweak of already-done create paths only
    return plan.tasks.some(
      (t) =>
        t.filePath &&
        normPath(t.filePath) === n &&
        !isEntryPath(n) &&
        isCreateTask(t) &&
        t.status === "done"
    );
  }

  if (pending.includes(n)) return true;

  // CSS companion of any pending create target (same basename)
  if (/\.css$/i.test(n)) {
    const base = n.replace(/\.[^.]+$/, "");
    if (
      pending.some(
        (p) => !/\.css$/i.test(p) && p.replace(/\.[^.]+$/, "") === base
      )
    ) {
      return true;
    }
  }

  return false;
}

export function findWirePath(plan: ExecutionPlan): string {
  const wire = plan.tasks.find(
    (t) =>
      t.filePath &&
      isWireTask(t) &&
      (t.status === "pending" ||
        t.status === "in-progress" ||
        t.status === "done")
  );
  if (wire?.filePath) return normPath(wire.filePath);
  const anyEntry = plan.tasks.find((t) => t.filePath && isEntryPath(t.filePath));
  if (anyEntry?.filePath) return normPath(anyEntry.filePath);
  return normPath(Planner.entryPathForStack(Planner.detectStack()));
}

export function lockedPaths(plan: ExecutionPlan): string[] {
  const set = new Set<string>();
  for (const p of plan.files_to_modify || []) {
    if (p) set.add(normPath(p));
  }
  for (const t of plan.tasks) {
    if (t.filePath) set.add(normPath(t.filePath));
  }
  return [...set];
}

export function derivePhase(
  plan: ExecutionPlan,
  changedFiles: string[],
  toRel: (p: string) => string
): ImplementPhase {
  const wirePath = findWirePath(plan);
  const changed = new Set(changedFiles.map((p) => normPath(toRel(p))));

  // All create-role tasks must be done before wire
  const createTasks = plan.tasks.filter(
    (t) => t.filePath && !isEntryPath(t.filePath) && isCreateTask(t)
  );
  const createDone =
    createTasks.length === 0 ||
    createTasks.every((t) => {
      const fp = normPath(t.filePath!);
      return t.status === "done" || changed.has(fp);
    });

  if (!createDone) return "create";

  const wireDone =
    plan.tasks.some((t) => isWireTask(t) && t.status === "done") ||
    changed.has(wirePath);

  if (!wireDone) return "wire";
  return "verify";
}

export function findActiveTask(
  plan: ExecutionPlan,
  phase: ImplementPhase
): TaskItem | undefined {
  const pending = (task: TaskItem) =>
    task.status === "pending" || task.status === "in-progress";
  if (phase === "create") {
    return plan.tasks.find((task) => pending(task) && isCreateTask(task));
  }
  if (phase === "wire") {
    return plan.tasks.find((task) => pending(task) && isWireTask(task));
  }
  if (phase === "verify") {
    return plan.tasks.find((task) => pending(task) && isVerifyTask(task));
  }
  return undefined;
}

export function activeTaskInstruction(
  plan: ExecutionPlan,
  phase: ImplementPhase,
  tier: QualityTier = "elite"
): string {
  const task = findActiveTask(plan, phase);
  if (!task?.filePath) return "ACTIVE_TASK: none";
  const operation =
    phase === "create"
      ? "write the complete file"
      : phase === "wire"
        ? "If ACTIVE_PATH does not exist yet: write_file the COMPLETE entry (imports + render the new feature). If it exists: read_file once, then edit_file/replace_lines only (never rewrite the whole existing entry)."
        : "run validation and fix only proven failures";
  const qualityContract = getPathQualityContract(task.filePath, tier);
  return [
    `ACTIVE_TASK_ID: ${task.id}`,
    `ACTIVE_PHASE: ${phase}`,
    `ACTIVE_PATH: ${normPath(task.filePath)}`,
    `ACTIVE_ROLE: ${task.role || phase}`,
    `ACTIVE_REQUIREMENT: ${task.title}`,
    `ACTIVE_ACCEPTANCE: ${qualityContract.summary}`,
    `MINIMUM_NON_COMMENT_LINES: ${qualityContract.minimumCodeLines}`,
    `ACTIVE_OPERATION: ${operation}`,
    "If the path exists, read and preserve its complete implementation. Rewrite only when the existing file is a validator-confirmed stub.",
    "Do not mutate another path until this task passes its quality contract.",
  ].join("\n");
}

export interface PhaseGateResult {
  ok: boolean;
  error?: string;
}

/**
 * Enforce plan contract + phase whitelist for mutating / path tools.
 */
export function gateToolCall(opts: {
  phase: ImplementPhase;
  intent: string;
  toolName: string;
  path: string;
  plan: ExecutionPlan;
  changedFiles: string[];
  toRel: (p: string) => string;
  allowOverwritePaths: Set<string>;
  fileExists: boolean;
}): PhaseGateResult {
  const {
    phase,
    intent,
    toolName,
    path: rawPath,
    plan,
    changedFiles,
    toRel,
    allowOverwritePaths,
    fileExists,
  } = opts;

  if (intent !== "implement") return { ok: true };

  const path = normPath(rawPath);
  const createPath = findPendingCreatePath(plan) ||
    (() => {
      const done = plan.tasks.find(
        (t) =>
          t.status === "done" &&
          t.filePath &&
          !isEntryPath(t.filePath) &&
          isCreateTask(t)
      );
      return done?.filePath ? normPath(done.filePath) : "";
    })();
  const wirePath = findWirePath(plan);
  const locked = new Set(lockedPaths(plan));
  const isCreateTool = toolName === "write_file" || toolName === "create_file";
  const isMutate =
    isCreateTool ||
    toolName === "edit_file" ||
    toolName === "replace_lines" ||
    toolName === "patch_file" ||
    toolName === "insert_lines";
  const emptyPath = !path || path === "." || path === "./";

  // A mutation path is an integrity boundary. Never guess or inject one from
  // plan state because partial model output may contain another file's body.
  if (emptyPath && isMutate) {
    return {
      ok: false,
      error:
        `[PATH_REQUIRED] Empty mutation path. Re-emit the complete tool call with an explicit path. ` +
        `Expected create="${createPath || "(plan)"}", wire="${wirePath || "(plan)"}".`,
    };
  }

  if (!isMutate) return { ok: true };

  // Plan path contract: mutating paths must be in locked set (or exact create/wire)
  if (path && locked.size > 0 && !locked.has(path)) {
    const allowCss =
      createPath &&
      path.replace(/\.[^.]+$/, "") === createPath.replace(/\.[^.]+$/, "") &&
      /\.css$/i.test(path);
    if (!allowCss) {
      return {
        ok: false,
        error:
          `[PLAN_PATH_REQUIRED] Path "${path}" is not in the locked plan. ` +
          `Allowed: ${[...locked].join(", ")}. ` +
          (phase === "create"
            ? `Use write_file path="${createPath}".`
            : `Use edit_file path="${wirePath}".`),
      };
    }
  }

  if (phase === "create") {
    if (isCreateTool) {
      const allowed = isAllowedCreatePath(plan, path);
      if (path && !allowed) {
        const pending = findPendingCreatePaths(plan);
        return {
          ok: false,
          error:
            `[PLAN_PATH_REQUIRED] Create phase only allows locked create paths: ` +
            `${pending.join(", ") || createPath || "(plan)"}. Got "${path}".`,
        };
      }
      if (createPath && path !== createPath) {
        return {
          ok: false,
          error:
            `[ACTIVE_TASK_REQUIRED] Complete "${createPath}" before mutating "${path}". ` +
            "Emit one complete file per turn.",
        };
      }
      return { ok: true };
    }
    // edit tools on create path ok for tweaks; entry edits wait for wire
    if (isEntryPath(path)) {
      return {
        ok: false,
        error:
          `[PLAN_PATH_REQUIRED] Still in create phase. First write_file locked create paths ` +
          `(${findPendingCreatePaths(plan).join(", ") || createPath}). ` +
          `Wire ${wirePath} only after create succeeds.`,
      };
    }
    if (createPath && path !== createPath) {
      return {
        ok: false,
        error:
          `[ACTIVE_TASK_REQUIRED] Current create target is "${createPath}", not "${path}".`,
      };
    }
  }

  if (phase === "wire" || phase === "verify") {
    // Block further component source mutation — unless quality overwrite allowlisted
    if (isComponentSourcePath(path) && path !== wirePath) {
      if (allowOverwritePaths.has(path)) {
        // Quality/stub rewrite of component while wiring — allowed
      } else {
        const already =
          changedFiles.some((p) => isComponentSourcePath(toRel(p))) ||
          (createPath &&
            plan.tasks.some(
              (t) =>
                t.filePath &&
                normPath(t.filePath) === createPath &&
                t.status === "done"
            ));
        if (already || phase === "wire") {
          return {
            ok: false,
            error:
              `[WIRE_REQUIRED] Component already created. Do NOT modify "${path}". ` +
              `Next REQUIRED: edit_file or replace_lines path="${wirePath}" ` +
              `(search/replace import + render). Do NOT write_file the whole entry file.`,
          };
        }
      }
    }

    // CSS companion polish during wire: allow if locked create companion
    if (/\.css$/i.test(path) && allowOverwritePaths.has(path)) {
      /* allowed */
    }

    // Entry: forbid full write_file ONLY when the entry already exists
    // (surgical edit preserves user code). If the entry is missing — common
    // on greenfield / empty projects — write_file/create_file MUST be allowed,
    // otherwise the agent is trapped: edit_file → FILE_MISSING, write_file →
    // WIRE_REQUIRED, recovery loops, then terminal abort on App.tsx.
    if (isEntryPath(path) && isCreateTool) {
      if (fileExists) {
        return {
          ok: false,
          error:
            `[WIRE_REQUIRED] write_file on existing entry "${path}" is forbidden. ` +
            `Use edit_file or replace_lines path="${path}" for surgical wiring.`,
        };
      }
      return { ok: true };
    }
  }

  // Existing files: block write_file unless allowlisted overwrite
  if (isCreateTool && fileExists) {
    const allow =
      allowOverwritePaths.has(path) ||
      (phase === "create" && isAllowedCreatePath(plan, path));
    if (!allow) {
      return {
        ok: false,
        error:
          `[MUTATE_POLICY] File "${path}" already exists. ` +
          `Use edit_file / replace_lines (not write_file). ` +
          (isEntryPath(path)
            ? `Entry files must never be fully rewritten.`
            : `Set overwrite only when stub-rewrite was requested.`),
      };
    }
  }

  return { ok: true };
}



export function normalizeImplementPlan(
  plan: ExecutionPlan,
  _request: string,
  stack: ProjectStack,
  complexity: string = "single_file"
): ExecutionPlan {
  const entry = Planner.entryPathForStack(stack);
  const isArchitectural = complexity === "architectural";

  let tasks = [...plan.tasks];
  let createPath = "";

  // Ensure entry wire task exists for multi-file / architectural implement
  const hasWire = tasks.some((t) => isWireTask(t));
  if (!hasWire) {
    tasks.push({
      id: `task_${tasks.length + 1}`,
      title: "Wire into application entry",
      status: "pending",
      filePath: entry,
      role: "wire",
    });
  }
  for (const t of tasks) {
    if (!t.filePath) {
      t.filePath = entry;
    }
    if (!t.role) {
      if (isVerifyTask(t) || /verif|검증/i.test(t.title)) t.role = "verify";
      else if (isWireTask(t) || /wire|import|entry|연결/i.test(t.title))
        t.role = "wire";
      else if (!isEntryPath(t.filePath)) t.role = "create";
    }
  }
  createPath =
    findPendingCreatePath({ ...plan, tasks }) ||
    tasks.find((t) => t.filePath && isCreateTask(t) && !isEntryPath(t.filePath))
      ?.filePath ||
    "";

  const limit =
    isArchitectural || complexity === "multi_file" ? 16 : 6;
  const files = [
    ...new Set(
      tasks.map((t) => normPath(t.filePath || "")).filter(Boolean)
    ),
  ].slice(0, limit);

  return {
    ...plan,
    files_to_modify: files,
    tasks,
    risk_analysis:
      plan.risk_analysis ||
      `Keep edits surgical on ${entry}; create only ${createPath || files[0] || "(feature)"}.`,
  };
}

export async function findUnwiredModules(changedFiles: string[], projectRoot: string): Promise<string[]> {
  const unwired: string[] = [];
  
  // Basic reachability check: if a file is a source component, it must be imported by at least one other file.
  // In a real robust system, we would parse AST. Here, we'll do a fast string-match against changed files.
  // Because searching the *entire* project could be slow without a pre-computed index, 
  // we will check if the new modules are referenced in the changed files (e.g. entry path).
  
  const componentPaths = changedFiles.filter(p => isComponentSourcePath(p) || /\.(tsx?|jsx?|py|rs)$/i.test(p));
  const escapeRegExp = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  
  for (const rel of componentPaths) {
    if (isEntryPath(rel) || rel.includes("__tests__") || /\.(css|json)$/i.test(rel)) continue;
    const baseName = rel.split(/[/\\]/).pop()?.replace(/\.(tsx?|jsx?|py|rs)$/i, "");
    if (!baseName || ["index", "types", "constants", "store", "utils"].includes(baseName)) continue;
    
    let isWired = false;
    for (const otherRel of changedFiles) {
      if (otherRel === rel) continue;
      if (/\.(css|json)$/i.test(otherRel)) continue;
      try {
        const abs = PathResolver.resolvePath(otherRel, projectRoot);
        const content = await FileSystemService.readFile(abs);
        // Look for exact match of the base name with safe boundaries (handles non-word characters like [id])
        const regex = new RegExp(`(?:^|[^a-zA-Z0-9_])${escapeRegExp(baseName)}(?:[^a-zA-Z0-9_]|$)`);
        if (regex.test(content)) {
          isWired = true;
          break;
        }
      } catch (e) {
        // ignore missing files
      }
    }
    
    if (!isWired) {
      unwired.push(rel);
    }
  }
  
  return unwired;
}
