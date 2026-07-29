import { ContextSnapshot } from "./contextBuilder";
import { IntentTriageResult } from "./intentRouter";
import { LLMProviderService } from "../llmProviderService";
import { ProjectManager } from "../project/projectManager";
import { FileNode } from "../filesystem/fileSystemService";
import { normalizeImplementPlan } from "./implementPhase";
import {
  buildManifest,
  mergeManifestAsContract,
  mergeManifestIntoPlan,
} from "./fileManifest";
import { QualityTier, isElite } from "./qualityTier";
import { resolveExecutionPolicy } from "./executionPolicy";
import { extractFeatureName, normalizeFeatureName } from "./featureNaming";
import type { ModelCallObserver } from "./observability";

export interface TaskItem {
  id: string;
  title: string;
  status: "pending" | "in-progress" | "done" | "failed" | "blocked";
  filePath?: string;
  /** Manifest SSOT role — preferred over title heuristics for gates/phases. */
  role?: "create" | "wire" | "verify";
  /** Elite quality focus dimension for Pass B targeting. */
  qualityFocus?: "correctness" | "perf" | "a11y" | "types";
}

export interface ExecutionPlan {
  rationale: string;
  core_objectives?: string;
  edge_cases?: string;
  risk_analysis?: string;
  files_to_modify?: string[];
  performance_bottlenecks?: string;
  architecture_pattern?: string;
  domain_modules?: ("engine" | "api" | "data" | "workers")[];
  feature_name?: string;
  tasks: TaskItem[];
}

export type ProjectStack = "react" | "python" | "rust" | "generic";

export class Planner {
  /** Detect stack from the open project tree (sync). */
  static detectStack(
    request: string = "",
    plannedPaths: string[] = []
  ): ProjectStack {
    const tree = ProjectManager.getFileTree();
    const names: string[] = [];
    if (tree) {
      const walk = (n: FileNode) => {
        const base = (n.path || "").replace(/\\/g, "/").split("/").pop() || "";
        names.push(base.toLowerCase());
        if (n.is_dir && n.children) n.children.forEach(walk);
      };
      walk(tree);
    }
    if (
      names.includes("package.json") ||
      names.some((n) => n.endsWith(".tsx") || n.endsWith(".jsx"))
    ) {
      return "react";
    }
    if (names.includes("cargo.toml") || names.some((n) => n.endsWith(".rs"))) {
      return "rust";
    }
    if (
      names.includes("pyproject.toml") ||
      names.includes("requirements.txt") ||
      names.some((n) => n.endsWith(".py"))
    ) {
      return "python";
    }
    const normalizedPlans = plannedPaths.map((path) =>
      path.replace(/\\/g, "/").toLowerCase()
    );
    if (
      normalizedPlans.some((path) => /\.(tsx|jsx)$/.test(path)) ||
      normalizedPlans.some((path) => /(^|\/)(app|main)\.(tsx|jsx)$/.test(path))
    ) {
      return "react";
    }
    if (normalizedPlans.some((path) => path.endsWith(".py"))) return "python";
    if (normalizedPlans.some((path) => path.endsWith(".rs"))) return "rust";
    return this.guessStackFromRequest(request);
  }

  private static guessStackFromRequest(request: string): ProjectStack {
    if (/react|tsx|vite|next\.?js|컴포넌트/i.test(request)) return "react";
    if (/python|django|flask|fastapi|\.py\b/i.test(request)) return "python";
    if (/rust|cargo|\.rs\b/i.test(request)) return "rust";
    return "generic";
  }

  /**
   * Infer multi-file scaffold when triage gave no concrete paths.
   * Elite / architectural React → feature-slice seeds (not thin components/).
   */
  private static inferScaffoldTargets(
    request: string,
    stack?: ProjectStack,
    opts?: { rich?: boolean; featureName?: string }
  ): string[] {
    const s = stack || this.detectStack(request) || this.guessStackFromRequest(request);
    const stem = extractFeatureName(request, opts?.featureName);
    const lower = stem.toLowerCase();
    const rich = opts?.rich !== false;

    if (s === "python") {
      if (rich) {
        return [
          `src/${lower}/__init__.py`,
          `src/${lower}/service.py`,
          `src/${lower}/types.py`,
          "main.py",
        ];
      }
      return [`src/${lower}.py`, "src/__init__.py", "main.py"];
    }
    if (s === "rust") {
      if (rich) {
        return [`src/${lower}/mod.rs`, `src/${lower}/service.rs`, "src/main.rs"];
      }
      return [`src/${lower}.rs`, "src/lib.rs", "src/main.rs"];
    }
    if (s === "generic") {
      if (rich) {
        return [
          `src/${lower}/index.ts`,
          `src/${lower}/types.ts`,
          `src/${lower}/service.ts`,
          "src/index.ts",
        ];
      }
      return [`src/${stem}.ts`, `src/${lower}.css`, "src/index.ts"];
    }
    // react
    if (rich) {
      return [
        `src/features/${lower}/index.ts`,
        `src/features/${lower}/types.ts`,
        `src/features/${lower}/store.ts`,
        `src/features/${lower}/components/${stem}View.tsx`,
        `src/features/${lower}/components/${stem}View.css`,
        "src/App.tsx",
      ];
    }
    return [
      `src/components/${stem}.tsx`,
      `src/components/${stem}.css`,
      "src/App.tsx",
    ];
  }

  static entryPathForStack(stack: ProjectStack): string {
    if (stack === "python") return "main.py";
    if (stack === "rust") return "src/main.rs";
    if (stack === "generic") return "src/index.ts";
    return "src/App.tsx";
  }

  /** Lightweight plan without an extra LLM call (trivial / single_file, or planner fallback). */
  static buildLightweightPlan(
    request: string,
    triage: IntentTriageResult
  ): ExecutionPlan {
    const shortReq = request.slice(0, 80);
    const isThinScope =
      triage.complexity === "trivial" || triage.complexity === "single_file";
    const stack = this.detectStack(request);
    const entry = this.entryPathForStack(stack);

    if (triage.intent === "implement") {
      const richSeed =
        isElite(triage.quality_tier ?? "elite") ||
        triage.complexity === "architectural";
      let targets = triage.target_files.filter(Boolean).slice(0, 8);
      if (targets.length === 0) {
        targets = isThinScope
          ? [entry]
          : this.inferScaffoldTargets(request, stack, { rich: richSeed });
      } else if (!isThinScope && targets.length === 1) {
        const only = targets[0];
        const base = only.replace(/\.[^.]+$/, "");
        const stem =
          base.split("/").pop()?.replace(/[^a-zA-Z0-9]/g, "") || "Feature";
        if (!/App\.(tsx|jsx|ts|js)$|main\.(py|rs|ts|js)$/i.test(only)) {
          if (stack === "react" && richSeed) {
            targets = this.inferScaffoldTargets(request, stack, {
              rich: true,
              featureName: stem,
            });
          } else if (stack === "react") {
            const dir = base.includes("/")
              ? base.slice(0, base.lastIndexOf("/"))
              : "src/components";
            targets = [only, `${dir}/${stem}.css`, entry];
          } else if (stack === "python") {
            targets = [only, entry];
          } else if (stack === "rust") {
            targets = [only, "src/lib.rs", entry];
          } else {
            targets = [only, entry];
          }
        } else {
          targets = this.inferScaffoldTargets(request, stack, {
            rich: richSeed,
          });
        }
      }

      const tasks: TaskItem[] = [];
      let n = 1;
      for (const filePath of targets) {
        tasks.push({
          id: `task_${n++}`,
          title: `Create complete implementation: ${filePath}`,
          status: "pending",
          filePath,
        });
      }
      if (!isThinScope) {
        tasks.push({
          id: `task_${n++}`,
          title: `Wire imports/exports so the feature is reachable from ${entry}`,
          status: "pending",
          filePath: entry,
        });
      }
      // Verify binds to last module path so markTaskProgress can close it
      const verifyPath =
        targets.filter((t) => t !== entry).pop() || targets[0] || entry;
      tasks.push({
        id: `task_${n++}`,
        title: "Verify end-to-end — no stubs or placeholder TODOs left",
        status: "pending",
        filePath: verifyPath,
      });

      return {
        rationale:
          triage.rationale ||
          "구현 작업 — 필요 파일을 모두 생성하고 연결까지 완료",
        core_objectives: request.slice(0, 300),
        edge_cases: triage.constraints.join("; ") || undefined,
        tasks,
      };
    }

    const target = triage.target_files[0];

    if (
      (triage.intent === "edit" ||
        triage.intent === "refactor" ||
        triage.intent === "debug") &&
      target
    ) {
      return {
        rationale: triage.rationale || "수정 작업 — 읽기 후 정밀 편집",
        core_objectives: request.slice(0, 300),
        edge_cases: triage.constraints.join("; ") || undefined,
        tasks: [
          {
            id: "task_1",
            title: `파일 읽기(read_file): ${target}`,
            status: "pending",
            filePath: target,
          },
          {
            id: "task_2",
            title: `정밀 수정(replace_lines): ${shortReq}`,
            status: "pending",
            filePath: target,
          },
          {
            id: "task_3",
            title: "변경 검증",
            status: "pending",
            filePath: target,
          },
        ],
      };
    }

    return {
      rationale: triage.rationale || "단일/단순 작업 — Planner 생략",
      core_objectives: request.slice(0, 300),
      edge_cases: triage.constraints.join("; ") || undefined,
      tasks: [
        {
          id: "task_1",
          title: target ? `관련 파일 확인: ${target}` : "관련 파일 탐색 및 읽기",
          status: "pending",
          filePath: target,
        },
        {
          id: "task_2",
          title: `요청 구현: ${shortReq}`,
          status: "pending",
          filePath: target,
        },
        {
          id: "task_3",
          title: "변경 검증",
          status: "pending",
          filePath: target || entry,
        },
      ],
    };
  }

  /**
   * Task decomposition for multi-file / architectural work.
   */
  /**
   * Drop meta / process fluff the LLM often invents (commit, README, vite.config…).
   * Runtime evidence: implement "작은 UI" produced tasks on .gitignore / README / vite.config.
   */
  static sanitizeTasks(tasks: TaskItem[], request: string, max: number = 16): TaskItem[] {
    const req = request.toLowerCase();
    const allowMeta =
      /\breadme\b|\.gitignore|vite\.config|문서화|document|commit|커밋/i.test(
        request
      );
    const META_PATH =
      /(^|\/)(README(\.\w+)?|\.gitignore|vite\.config\.\w+|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;
    const META_TITLE =
      /commit|version control|documentation|document any issues|브라우저|browser|피드백|feedback|refine based/i;
    // Unrelated feature folders unless the user asked for them (H3 regression: 3d_simulator)
    const allowUnrelatedFeature =
      /3d|시뮬|simulator|게임|game/i.test(request);
    // Only block the legacy wrong top-level folder (H3). Do NOT strip
    // intentional src/features/simulator|game paths from the file manifest.
    const UNRELATED_FEATURE_PATH =
      /(^|\/)3d_simulator(\/|$)/i;

    const cleaned = tasks.filter((t) => {
      const fp = (t.filePath || "").replace(/\\/g, "/");
      if (!allowMeta && META_PATH.test(fp)) return false;
      if (!allowUnrelatedFeature && UNRELATED_FEATURE_PATH.test(fp)) return false;
      if (!allowMeta && META_TITLE.test(t.title) && !/verify|검증|test/i.test(t.title)) {
        // Keep real test file tasks
        if (/\.(test|spec)\.(t|j)sx?$/i.test(fp)) return true;
        if (/__tests__\//i.test(fp) && /test/i.test(req)) return true;
        return false;
      }
      return true;
    });

    // Dedupe consecutive same path+similar title
    const out: TaskItem[] = [];
    const seen = new Set<string>();
    for (const t of cleaned) {
      const key = `${(t.filePath || "").replace(/\\/g, "/")}::${t.title.slice(0, 40)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
    return out.slice(0, max);
  }

  static async generatePlan(
    model: string,
    request: string,
    context: ContextSnapshot,
    tier: QualityTier = "elite",
    observeModelCall?: ModelCallObserver
  ): Promise<ExecutionPlan> {
    const eliteSection = isElite(tier)
      ? `
- performance_bottlenecks: REQUIRED for elite tier — identify the top 2-3 hot paths (render loop, state updates, data transforms) and note their optimization strategy.
- architecture_pattern: REQUIRED for elite tier — describe the chosen pattern (e.g., "feature-slice + zustand", "engine/ObjectPool + rAF loop", "virtual scroll + memoized rows").`
      : "";

    const systemPrompt = `You are the Genesis Planner. Decompose the user request into a COMPLETE coding checklist (not a minimal demo).
Return ONLY valid JSON (no markdown fences) with this shape:
{
  "rationale": "1-2 sentences",
  "core_objectives": "optional",
  "edge_cases": "optional",
  "risk_analysis": "what could break (imports, types, callers) — 1-2 sentences",
  "files_to_modify": ["relative/path.tsx"],
  "performance_bottlenecks": "hot paths and optimization strategy (required for elite)",
  "architecture_pattern": "chosen architectural pattern (required for elite)",
  "domain_modules": ["engine"|"api"|"data"|"workers"],
  "feature_name": "PascalCaseFeatureName",
  "tasks": [
    { "id": "task_1", "title": "...", "status": "pending", "filePath": "required/relative/path", "qualityFocus": "correctness|perf|a11y|types" }
  ]
}
Rules:
- Every task MUST include filePath (relative). Never leave filePath empty.
- files_to_modify: code files only for THIS request (max ${isElite(tier) ? 16 : 14}).
- Max ${isElite(tier) ? 20 : 16} tasks. ALWAYS use feature-slice layout (features/{name}/view, types, store, styles, barrel index + entry wire + verify). Do NOT collapse to a single component.
- feature_name: REQUIRED PascalCase English stem for the feature folder (e.g. Counter, LoginForm). Infer from the user goal; do not use Korean characters.
- domain_modules: declare ONLY when workload needs them (not from keyword matching):
  - "engine" → realtime loop / canvas / WebGL / physics / simulation tick
  - "api" → remote HTTP/RPC fetch layer
  - "data" → selectors, caching, derived datasets
  - "workers" → Web Worker / background jobs for heavy transforms
  Default to [] when none apply. Never invent packs for simple UI without those workloads.
- FORBIDDEN unless the user explicitly asked: README, .gitignore, vite.config, commit/VCS, long documentation, "test in browser", unrelated configs.
- qualityFocus: tag each task — correctness (logic/types), perf (hot path/loop), a11y (aria/keyboard), types (interface completeness).${eliteSection}`;

    const userPrompt = `Project root: ${context.projectRoot}
Structure:
${context.projectStructure?.slice(0, 4000) || "(unknown)"}

User request:
${request}`;

      try {
        const startedAt = Date.now();
        let raw = "";
        try {
          raw = await LLMProviderService.chat(userPrompt, systemPrompt, model, { profile: "planner" });
        observeModelCall?.({
          stage: "planner",
          startedAt,
          prompt: `${systemPrompt}\n${userPrompt}`,
          completion: raw,
          success: true,
        });
      } catch (error) {
        observeModelCall?.({
          stage: "planner",
          startedAt,
          prompt: `${systemPrompt}\n${userPrompt}`,
          completion: raw,
          success: false,
          error,
        });
        throw error;
      }
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error("Planner returned no JSON");
      const parsed = JSON.parse(jsonMatch[0]) as ExecutionPlan;
      if (!Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
        throw new Error("Planner tasks empty");
      }
      parsed.tasks = this.sanitizeTasks(
        parsed.tasks.map((t, i) => ({
          id: t.id || `task_${i + 1}`,
          title: t.title || `Step ${i + 1}`,
          status: "pending" as const,
          filePath: t.filePath,
          qualityFocus: t.qualityFocus,
        })),
        request,
        isElite(tier) ? 20 : 16
      );
      if (parsed.tasks.length === 0) {
        throw new Error("Planner tasks empty after sanitize");
      }
      parsed.feature_name =
        normalizeFeatureName(parsed.feature_name) ||
        extractFeatureName(request);
      if (Array.isArray(parsed.domain_modules)) {
        const allowed = new Set(["engine", "api", "data", "workers"]);
        parsed.domain_modules = parsed.domain_modules.filter(
          (m): m is "engine" | "api" | "data" | "workers" =>
            typeof m === "string" && allowed.has(m)
        );
      } else {
        parsed.domain_modules = [];
      }
      if (Array.isArray(parsed.files_to_modify)) {
        const allowUnrelated =
          /3d|시뮬|simulator|게임|game/i.test(request);
        parsed.files_to_modify = parsed.files_to_modify
          .filter((p) => typeof p === "string" && p.trim())
          .map((p) => p.replace(/\\/g, "/"))
          .filter(
            (p) =>
              allowUnrelated ||
              !/(^|\/)3d_simulator(\/|$)/i.test(p)
          )
          .slice(0, isElite(tier) ? 16 : 14);
      } else {
        parsed.files_to_modify = [
          ...new Set(
            parsed.tasks.map((t) => t.filePath!).filter(Boolean)
          ),
        ].slice(0, isElite(tier) ? 16 : 14);
      }
      return parsed;
    } catch (err) {
      console.warn("Planner fallback:", err);
      throw err;
    }
  }

  /**
   * Merge LLM plan with lightweight scaffold so wiring/verify/file tasks are never dropped.
   * On generatePlan failure, callers should catch and use buildLightweightPlan directly.
   */
  static enrichPlan(
    plan: ExecutionPlan,
    request: string,
    triage: IntentTriageResult,
    taskLimit?: number
  ): ExecutionPlan {
    if (triage.intent !== "implement") return plan;

    const planPaths = [
      ...(plan.files_to_modify || []),
      ...plan.tasks.map((task) => task.filePath || ""),
    ].filter(Boolean);
    const stack = this.detectStack(request, planPaths);
    const entry = this.entryPathForStack(stack);
    const tier = triage.quality_tier ?? "elite";

    if (
      triage.complexity === "trivial" ||
      triage.complexity === "single_file"
    ) {
      return normalizeImplementPlan(
        {
          ...plan,
          tasks: this.sanitizeTasks(
            plan.tasks,
            request,
            taskLimit ?? (isElite(tier) ? 20 : 16)
          ),
          files_to_modify:
            plan.files_to_modify ||
            [
              ...new Set(plan.tasks.map((t) => t.filePath!).filter(Boolean)),
            ],
        },
        request,
        stack,
        triage.complexity
      );
    }

    const light = this.buildLightweightPlan(request, triage);
    const taskCap = taskLimit ?? (isElite(tier) ? 20 : 16);
    let tasks = this.sanitizeTasks([...plan.tasks], request, taskCap);
    const pathCount = tasks.filter((t) => t.filePath).length;

    if (pathCount < 2) {
      for (const t of light.tasks) {
        if (
          t.filePath &&
          !tasks.some(
            (x) =>
              x.filePath &&
              x.filePath.replace(/\\/g, "/") === t.filePath!.replace(/\\/g, "/")
          )
        ) {
          tasks.push({
            ...t,
            id: `task_${tasks.length + 1}`,
            status: "pending",
          });
        }
      }
    }

    // Ensure every task has a filePath
    for (const t of tasks) {
      if (!t.filePath) {
        if (/wire|import|entry|연결/i.test(t.title)) t.filePath = entry;
        else if (/verif|검증|test|확인/i.test(t.title)) {
          t.filePath =
            tasks.map((x) => x.filePath).filter(Boolean).pop() || entry;
        } else {
          t.filePath = entry;
        }
      }
    }

    const blob = tasks.map((t) => `${t.title} ${t.filePath || ""}`).join("\n");
    if (!/wire|import|entry|연결|App\.tsx|main\.(py|rs)/i.test(blob)) {
      const wire = light.tasks.find((t) =>
        /wire|import|entry|연결/i.test(t.title)
      );
      if (wire) {
        tasks.push({
          ...wire,
          id: `task_${tasks.length + 1}`,
          status: "pending",
          filePath: wire.filePath || entry,
        });
      }
    }
    if (!/verif|검증|test|확인/i.test(blob)) {
      const verifyPath =
        tasks.map((t) => t.filePath).filter(Boolean).pop() || entry;
      tasks.push({
        id: `task_${tasks.length + 1}`,
        title: "Verify end-to-end — no stubs or placeholder TODOs left",
        status: "pending",
        filePath: verifyPath,
      });
    }

    const resolvedFeature =
      normalizeFeatureName(plan.feature_name) || extractFeatureName(request);
    const manifest = buildManifest(
      request,
      triage.complexity,
      stack,
      tasks,
      tier,
      plan.domain_modules,
      resolvedFeature
    );
    const policy = resolveExecutionPolicy({
      tier: "full", // Fallback, not strictly needed for just caps here
      qualityTier: tier,
      intent: triage.intent,
      complexity: triage.complexity,
      taskCount: taskCap,
      contextWindowTokens: 128000
    });

    tasks = isElite(tier)
      ? mergeManifestAsContract(tasks, manifest, policy.roleTaskCaps)
      : mergeManifestIntoPlan(tasks, manifest);

    const sanitizedTasks = this.sanitizeTasks(tasks, request, taskCap);
    const allowUnrelated =
      /3d|시뮬|simulator|게임|game/i.test(request);
    const filesFromPlan = (plan.files_to_modify || [])
      .filter((p) => typeof p === "string" && p.trim())
      .map((p) => p.replace(/\\/g, "/"))
      .filter(
        (p) =>
          allowUnrelated ||
          !/(^|\/)3d_simulator(\/|$)/i.test(p)
      );
    let enriched: ExecutionPlan = {
      ...plan,
      feature_name: resolvedFeature,
      domain_modules: plan.domain_modules || [],
      risk_analysis:
        plan.risk_analysis ||
        `Wiring via ${entry} may affect existing imports; keep edits surgical.`,
      // Elite: populate performance_bottlenecks and architecture_pattern if missing
      performance_bottlenecks:
        plan.performance_bottlenecks ||
        (isElite(tier)
          ? this.inferPerformanceBottlenecks(request, stack)
          : undefined),
      architecture_pattern:
        plan.architecture_pattern ||
        (isElite(tier)
          ? this.inferArchitecturePattern(request, stack)
          : undefined),
      files_to_modify: (
        isElite(tier)
          ? [...new Set(sanitizedTasks.map((t) => t.filePath!).filter(Boolean))]
          : filesFromPlan.length
            ? filesFromPlan
            : [
                ...new Set(
                  sanitizedTasks.map((t) => t.filePath!).filter(Boolean)
                ),
              ]
      ).slice(0, isElite(tier) ? taskCap : 14),
      tasks: sanitizedTasks,
    };
    // Plan contract: lock create + wire paths for implement (UI and multi-file)
    enriched = normalizeImplementPlan(enriched, request, stack, triage.complexity);
    const normalizedTasks = this.sanitizeTasks(
      enriched.tasks,
      request,
      taskCap
    );
    enriched = {
      ...enriched,
      tasks: normalizedTasks,
      files_to_modify: [
        ...new Set(normalizedTasks.map((task) => task.filePath).filter(Boolean)),
      ].slice(0, isElite(tier) ? taskCap : 14) as string[],
    };
    return enriched;
  }

  /** Generic elite fallback when LLM omits bottlenecks — not keyword-gated packs. */
  private static inferPerformanceBottlenecks(
    _request: string,
    stack: ProjectStack
  ): string {
    if (stack === "react") {
      return "Hot path: component re-renders — React.memo for pure views; useMemo/useCallback for derived data and handlers; stable Zustand selectors; dispose timers/observers.";
    }
    return "Hot path: keep hot loops allocation-free; precompute where possible; dispose resources on teardown.";
  }

  private static inferArchitecturePattern(
    _request: string,
    stack: ProjectStack
  ): string {
    if (stack === "react") {
      return "Feature-slice: features/{name}/{store,types,components,hooks,utils/perf}. Optional domain_modules (engine/api/data/workers) only when workload requires them.";
    }
    if (stack === "python") {
      return "Package module: src/{name}/{service,types,utils} + entry wire; api/worker packs when declared in domain_modules.";
    }
    return "Modular package with clear public barrel, types, and entry wiring.";
  }
}
