import { ProjectStack, TaskItem } from "./planner";
import { QualityTier } from "./qualityTier";
import { extractFeatureName } from "./featureNaming";

export type ManifestRole = "create" | "wire" | "verify";

export type DomainModule = "engine" | "api" | "data" | "workers";

export interface ManifestEntry {
  path: string;
  role: ManifestRole;
  hint: string;
}

export interface BuildManifestOptions {
  domain_modules?: DomainModule[] | string[];
  feature_name?: string;
}

function getEntryPathForStack(stack: ProjectStack): string {
  if (stack === "python") return "main.py";
  if (stack === "rust") return "src/main.rs";
  if (stack === "generic") return "src/index.ts";
  return "src/App.tsx";
}

function pushCreate(
  manifest: ManifestEntry[],
  path: string,
  hint: string
): void {
  manifest.push({ path, role: "create", hint });
}

function hasDomain(
  domain_modules: string[] | undefined,
  key: DomainModule
): boolean {
  return !!domain_modules?.includes(key);
}

/**
 * Elite / architectural React feature-slice (always used for elite implement).
 * Optional packs come only from planner `domain_modules` — never from request keywords.
 */
function buildReactArchitecturalManifest(
  request: string,
  entryPath: string,
  tier: QualityTier = "elite",
  domain_modules?: string[],
  feature_name?: string
): ManifestEntry[] {
  const featureName = extractFeatureName(request, feature_name);
  const lowerFeature = featureName.toLowerCase();
  const base = `src/features/${lowerFeature}`;
  const manifest: ManifestEntry[] = [];

  pushCreate(
    manifest,
    `${base}/types.ts`,
    `Type definitions / domain models for ${featureName}`
  );
  pushCreate(
    manifest,
    `${base}/store.ts`,
    `State store (zustand or equivalent) for ${featureName}`
  );
  pushCreate(
    manifest,
    `${base}/components/${featureName}View.tsx`,
    `Main view component for ${featureName}`
  );
  pushCreate(
    manifest,
    `${base}/components/${featureName}View.css`,
    `Styles for ${featureName}View (include design tokens section)`
  );

  if (tier === "elite") {
    pushCreate(
      manifest,
      `${base}/hooks/use${featureName}.ts`,
      `Custom hook encapsulating ${featureName} data-fetching and state`
    );
    pushCreate(
      manifest,
      `${base}/constants.ts`,
      `Domain constants and configuration for ${featureName}`
    );
    pushCreate(
      manifest,
      `${base}/utils/perf.ts`,
      `Performance utilities (throttle, rAF helpers) for ${featureName}`
    );
    pushCreate(
      manifest,
      `${base}/__tests__/${featureName}View.test.tsx`,
      `Unit tests for ${featureName}View`
    );
  }

  if (hasDomain(domain_modules, "api") || hasDomain(domain_modules, "data")) {
    pushCreate(
      manifest,
      `${base}/api/index.ts`,
      `API / data-access layer for ${featureName}`
    );
  }
  if (hasDomain(domain_modules, "data")) {
    pushCreate(
      manifest,
      `${base}/data/selectors.ts`,
      `Memoized selectors / derived data for ${featureName}`
    );
  }
  if (hasDomain(domain_modules, "workers")) {
    pushCreate(
      manifest,
      `${base}/workers/${featureName}Worker.ts`,
      `Web Worker entry for heavy transforms (${featureName})`
    );
  }

  if (hasDomain(domain_modules, "engine")) {
    pushCreate(
      manifest,
      `${base}/engine/Scene.ts`,
      `Scene graph / world setup for ${featureName}`
    );
    pushCreate(
      manifest,
      `${base}/engine/Renderer.ts`,
      `Render pipeline (canvas/WebGL/Three) for ${featureName}`
    );
    pushCreate(
      manifest,
      `${base}/engine/SimulationLoop.ts`,
      `rAF / fixed-timestep simulation loop`
    );
    pushCreate(
      manifest,
      `${base}/engine/input.ts`,
      `Pointer/keyboard input mapping`
    );
    if (tier === "elite") {
      pushCreate(
        manifest,
        `${base}/engine/ObjectPool.ts`,
        `Generic object pool to prevent GC pressure in hot loop`
      );
      pushCreate(
        manifest,
        `${base}/engine/Clock.ts`,
        `High-resolution clock / delta-time tracker`
      );
      pushCreate(
        manifest,
        `${base}/perf/Stats.ts`,
        `FPS / frame budget stats tracker for development`
      );
    }
  }

  // Barrel depends on every public module, so create it after its dependencies.
  pushCreate(
    manifest,
    `${base}/index.ts`,
    `Barrel: export public API for ${featureName}`
  );

  manifest.push({
    path: entryPath,
    role: "wire",
    hint: `Wire ${featureName} into the application entry`,
  });
  manifest.push({
    path: entryPath,
    role: "verify",
    hint: "Verify end-to-end — no stubs; all create paths complete",
  });

  return manifest;
}

/** Non-React elite module tree. */
function buildEliteNonReactManifest(
  request: string,
  stack: ProjectStack,
  entryPath: string,
  domain_modules?: string[],
  feature_name?: string
): ManifestEntry[] {
  const featureName = extractFeatureName(request, feature_name);
  const stem = featureName.toLowerCase();
  const base = `src/${stem}`;
  const manifest: ManifestEntry[] = [];

  if (stack === "python") {
    pushCreate(manifest, `${base}/__init__.py`, `Package init for ${featureName}`);
    pushCreate(manifest, `${base}/service.py`, `Core service logic for ${featureName}`);
    pushCreate(manifest, `${base}/types.py`, `Types / models for ${featureName}`);
    pushCreate(manifest, `${base}/utils.py`, `Shared utils for ${featureName}`);
    if (hasDomain(domain_modules, "api") || hasDomain(domain_modules, "data")) {
      pushCreate(manifest, `${base}/api.py`, `API / router layer for ${featureName}`);
    }
    if (hasDomain(domain_modules, "workers")) {
      pushCreate(manifest, `${base}/worker.py`, `Background worker for ${featureName}`);
    }
    if (hasDomain(domain_modules, "engine")) {
      pushCreate(manifest, `${base}/loop.py`, `Simulation / event loop`);
      pushCreate(manifest, `${base}/render.py`, `Render / output module`);
    }
  } else if (stack === "rust") {
    pushCreate(manifest, `${base}/mod.rs`, `Module root for ${featureName}`);
    pushCreate(manifest, `${base}/service.rs`, `Core service for ${featureName}`);
    pushCreate(manifest, `${base}/types.rs`, `Types for ${featureName}`);
    if (hasDomain(domain_modules, "engine")) {
      pushCreate(manifest, `${base}/loop.rs`, `Simulation loop`);
    }
  } else {
    pushCreate(manifest, `${base}/index.ts`, `Barrel for ${featureName}`);
    pushCreate(manifest, `${base}/types.ts`, `Types for ${featureName}`);
    pushCreate(manifest, `${base}/service.ts`, `Service logic for ${featureName}`);
    pushCreate(manifest, `${base}/utils/perf.ts`, `Perf helpers for ${featureName}`);
    if (hasDomain(domain_modules, "api") || hasDomain(domain_modules, "data")) {
      pushCreate(manifest, `${base}/api/index.ts`, `API layer for ${featureName}`);
    }
    if (hasDomain(domain_modules, "workers")) {
      pushCreate(manifest, `${base}/workers/worker.ts`, `Worker for ${featureName}`);
    }
    if (hasDomain(domain_modules, "engine")) {
      pushCreate(manifest, `${base}/engine/loop.ts`, `Simulation loop`);
      pushCreate(manifest, `${base}/engine/render.ts`, `Render module`);
    }
  }

  manifest.push({
    path: entryPath,
    role: "wire",
    hint: `Wire into application`,
  });
  manifest.push({
    path: entryPath,
    role: "verify",
    hint: "Verify end-to-end",
  });
  return manifest;
}

/**
 * Spike / product thin multi-file (React) — only when NOT elite.
 */
function buildThinReactManifest(
  request: string,
  entryPath: string,
  tier: QualityTier,
  feature_name?: string
): ManifestEntry[] {
  const stem = extractFeatureName(request, feature_name);
  const multiFileEntries: ManifestEntry[] = [
    {
      path: `src/components/${stem}.tsx`,
      role: "create",
      hint: `Create component ${stem}`,
    },
    {
      path: `src/components/${stem}.css`,
      role: "create",
      hint: `Styles for ${stem}`,
    },
  ];
  if (tier === "product") {
    multiFileEntries.push({
      path: `src/components/${stem}.types.ts`,
      role: "create",
      hint: `Type definitions for ${stem}`,
    });
  }
  multiFileEntries.push(
    {
      path: entryPath,
      role: "wire",
      hint: `Wire ${stem} into application`,
    },
    {
      path: entryPath,
      role: "verify",
      hint: "Verify end-to-end",
    }
  );
  return multiFileEntries;
}

export function buildManifest(
  request: string,
  complexity: string,
  stack: ProjectStack,
  _existingTasks: TaskItem[] = [],
  tier: QualityTier = "elite",
  domain_modules?: string[],
  feature_name?: string
): ManifestEntry[] {
  const entryPath = getEntryPathForStack(stack);
  const isArchitectural = complexity === "architectural";
  const isMultiFile = complexity === "multi_file" || isArchitectural;

  // Elite implement SSOT: always feature-slice / elite module tree (ignore thin paths)
  if (tier === "elite") {
    if (stack === "react") {
      return buildReactArchitecturalManifest(
        request,
        entryPath,
        tier,
        domain_modules,
        feature_name
      );
    }
    return buildEliteNonReactManifest(
      request,
      stack,
      entryPath,
      domain_modules,
      feature_name
    );
  }

  if ((isArchitectural || isMultiFile) && stack === "react") {
    if (isArchitectural) {
      return buildReactArchitecturalManifest(
        request,
        entryPath,
        tier,
        domain_modules,
        feature_name
      );
    }
    return buildThinReactManifest(request, entryPath, tier, feature_name);
  }

  if (stack === "python" || stack === "rust" || stack === "generic") {
    const stem = extractFeatureName(request, feature_name).toLowerCase();
    const ext = stack === "python" ? "py" : stack === "rust" ? "rs" : "ts";
    const manifest: ManifestEntry[] = [
      {
        path: `src/${stem}.${ext}`,
        role: "create",
        hint: `Create module ${stem}`,
      },
    ];
    if (isMultiFile) {
      pushCreate(manifest, `src/utils.${ext}`, `Shared utils for ${stem}`);
    }
    if (hasDomain(domain_modules, "engine") && stack === "generic") {
      pushCreate(manifest, `src/${stem}/loop.${ext}`, `Simulation loop`);
      pushCreate(manifest, `src/${stem}/render.${ext}`, `Render module`);
    }
    manifest.push({
      path: entryPath,
      role: "wire",
      hint: `Wire into application`,
    });
    manifest.push({
      path: entryPath,
      role: "verify",
      hint: "Verify end-to-end",
    });
    return manifest;
  }

  const stem = extractFeatureName(request, feature_name);
  return [
    {
      path: `src/components/${stem}.tsx`,
      role: "create",
      hint: `Create component ${stem}`,
    },
    {
      path: entryPath,
      role: "wire",
      hint: `Wire into application`,
    },
    {
      path: entryPath,
      role: "verify",
      hint: "Verify end-to-end",
    },
  ];
}

/** Prefer explicit role; fall back to title heuristics for legacy tasks. */
export function taskRole(t: TaskItem): ManifestRole | undefined {
  if (t.role === "create" || t.role === "wire" || t.role === "verify") {
    return t.role;
  }
  if (/verif|검증/i.test(t.title)) return "verify";
  if (/wire|import|entry|연결/i.test(t.title)) return "wire";
  if (t.filePath) return "create";
  return undefined;
}

export function isCreateTask(t: TaskItem): boolean {
  return taskRole(t) === "create";
}

export function isWireTask(t: TaskItem): boolean {
  return taskRole(t) === "wire";
}

export function isVerifyTask(t: TaskItem): boolean {
  return taskRole(t) === "verify";
}

export function mergeManifestIntoPlan(
  planTasks: TaskItem[],
  manifest: ManifestEntry[]
): TaskItem[] {
  const tasks = planTasks.map((t) => ({ ...t }));
  const pathKey = (p?: string) => (p || "").replace(/\\/g, "/").toLowerCase();

  const byPath = new Map<string, TaskItem>();
  for (const t of tasks) {
    const k = pathKey(t.filePath);
    if (k) byPath.set(k, t);
  }

  let nextId = tasks.length + 1;
  for (const entry of manifest) {
    const norm = pathKey(entry.path);
    const existing = byPath.get(norm);
    if (existing) {
      if (!existing.role || existing.role !== entry.role) {
        if (entry.role === "wire" || entry.role === "verify" || !existing.role) {
          existing.role = entry.role;
        }
      }
      if (entry.role === "wire") {
        const hasWire = tasks.some(
          (t) => pathKey(t.filePath) === norm && isWireTask(t)
        );
        if (!hasWire) {
          const wireTask: TaskItem = {
            id: `task_${nextId++}`,
            title: entry.hint,
            status: "pending",
            filePath: entry.path,
            role: "wire",
          };
          tasks.push(wireTask);
          byPath.set(norm + "::wire", wireTask);
        }
      }
      if (entry.role === "verify") {
        const hasVerify = tasks.some((t) => isVerifyTask(t));
        if (!hasVerify) {
          tasks.push({
            id: `task_${nextId++}`,
            title: entry.hint,
            status: "pending",
            filePath: entry.path,
            role: "verify",
          });
        }
      }
      continue;
    }

    const created: TaskItem = {
      id: `task_${nextId++}`,
      title: entry.hint,
      status: "pending",
      filePath: entry.path,
      role: entry.role,
    };
    tasks.push(created);
    byPath.set(norm, created);
  }

  const verifyIdx = tasks.findIndex((t) => isVerifyTask(t));
  if (verifyIdx >= 0 && verifyIdx !== tasks.length - 1) {
    const [v] = tasks.splice(verifyIdx, 1);
    tasks.push(v);
  }

  return tasks;
}

/**
 * Build a deterministic manifest-first execution contract.
 * LLM tasks may enrich matching entries, but cannot append competing paths or
 * reorder create/wire/verify dependencies.
 */
export function mergeManifestAsContract(
  planTasks: TaskItem[],
  manifest: ManifestEntry[],
  roleCaps: { create: number; wire: number; verify: number }
): TaskItem[] {
  const key = (path: string | undefined, role: ManifestRole | undefined) =>
    `${(path || "").replace(/\\/g, "/").toLowerCase()}::${role || ""}`;
  const llmByExact = new Map<string, TaskItem>();
  const llmByPath = new Map<string, TaskItem>();
  for (const task of planTasks) {
    if (!task.filePath) continue;
    const role = taskRole(task);
    llmByExact.set(key(task.filePath, role), task);
    llmByPath.set(task.filePath.replace(/\\/g, "/").toLowerCase(), task);
  }

  const ordered: TaskItem[] = [];
  const seen = new Set<string>();
  for (const entry of manifest) {
    const entryKey = key(entry.path, entry.role);
    if (seen.has(entryKey)) continue;
    seen.add(entryKey);
    const matched =
      llmByExact.get(entryKey) ||
      llmByPath.get(entry.path.replace(/\\/g, "/").toLowerCase());
    ordered.push({
      id: `task_${ordered.length + 1}`,
      title: matched?.title || entry.hint,
      status: "pending",
      filePath: entry.path,
      role: entry.role,
      qualityFocus: matched?.qualityFocus,
    });
  }

  const wire = ordered.filter((task) => task.role === "wire").slice(0, roleCaps.wire);
  const verify = ordered.filter((task) => task.role === "verify").slice(0, roleCaps.verify);
  const creates = ordered.filter((task) => task.role === "create");
  
  if (creates.length > roleCaps.create) {
    throw new Error(`필수 manifest가 cap보다 큽니다. (Required creates: ${creates.length}, Cap: ${roleCaps.create})`);
  }
  
  return [...creates, ...wire, ...verify].map((task, index) => ({
    ...task,
    id: `task_${index + 1}`,
  }));
}
