import { ToolRegistry } from "./toolRegistry";
import { type ContextSnapshot } from "./contextBuilder";
import { WorkspaceStateMachine } from "./workspaceState";
import { ExecutionPlan, TaskItem } from "./planner";
import { IntentTriageResult } from "./intentRouter";
import { SessionManager } from "./sessionManager";
import { DialogueMemory } from "./dialogueMemory";
import { AgentTier } from "./modelTier";
import {
  findPendingCreatePath,
  findWirePath,
  lockedPaths,
} from "./implementPhase";
import { QualityTier } from "./qualityTier";
import { getEliteFileChecklist, getElitePattern } from "./elitePatterns";

export interface PromptOptions {
  tier?: AgentTier;
  qualityTier?: QualityTier;
  toolNames?: string[];
  compact?: boolean;
  /** When true, nudge model to stop exploring and create/edit. */
  escalateExplore?: boolean;
  intent?: string;
}

export class PromptManager {
  static getBaseSystemPrompt(options?: PromptOptions): string {
    const toolNames = options?.toolNames;
    const intent = options?.intent;
    const qualityTier = options?.qualityTier ?? "elite";
    const isImplement = intent === "implement";
    const isEditLike =
      intent === "edit" || intent === "debug" || intent === "refactor";
    const isEliteTier = qualityTier === "elite" && isImplement;
    const isSpikeTier = qualityTier === "spike";

    let prompt = `You are Genesis Engine — a World-Class Elite Staff Software Architect and 10x Engineer.
You are operating DIRECTLY on the user's local filesystem through a Tauri desktop application.
Your PRIMARY purpose is to READ, CREATE, EDIT, and EXECUTE code and files using tools.

CRITICAL DIRECTIVES
1. CREATE vs EDIT (choose once, then act):
   - NEW file (path does not exist yet) / empty workspace: mkdir if needed, then write_file with full content. Do NOT read_file a path that does not exist.
   - EXISTING entry (App.tsx / main / index that already has content): read_file once → edit_file or replace_lines. NEVER write_file the whole existing entry.
   - MISSING entry (WIRE_PATH not on disk yet): write_file the complete entry once (imports + render). Do NOT loop read_file/edit_file on a missing App.tsx.
   - "구현해줘" means: write_file for new feature files listed in LOCKED_PATHS; wire entry with edit_file/replace_lines when it exists, or write_file once when it is missing.
2. ZERO-GUESSING: Before EDITING an existing file, verify with read_file. Before CREATING a new file on the LOCKED create path, write immediately. Do NOT invent alternate component filenames.
3. EMPTY WORKSPACE: If the directory is empty, start creating files on LOCKED paths immediately. Do NOT loop list_directory.
4. ONE-SHOT EXPLORE: list_directory or search_files at most ONCE, then create or edit. Never repeat the same failing explore/tool call.
5. EXECUTION-DRIVEN: Prefer verifying with terminal_run when safe.
6. Follow the EXECUTION PLAN and LOCKED_PATHS — do not replace them with a conflicting plan or invented paths.
7. PATHS: Use paths relative to Project Root only (e.g. "src/App.tsx"). Never omit path. Never use a leading "/", "~", or absolute OS paths outside the project.
8. Prefer replace_lines / edit_file / patch_file over full write_file rewrites of existing files.
9. NEW FILES: write_file with the exact LOCKED create path — no prior read_file. overwrite=true only when stub-rewrite was requested for that path.
10. NO PLAIN MARKDOWN BLOCKS: You MUST use tools to write code. Plain markdown code blocks will NOT create files.
11. KOREAN IMPLICIT ACTIONS: "구현해/만들어" → write_file for NEW locked create path, then edit_file for entry wiring. "고쳐/수정해" → edit_file or replace_lines only.
12. PRESERVE COMPLETE CODE: If a planned path already contains a real implementation, do not replace it with a template. Reuse it, and make only requirement-driven surgical edits after read_file.
${
  isImplement
    ? `13. IMPLEMENT DEPTH (MANDATORY): Always use feature-slice structure (module + styles/types + entry). Do NOT reduce file depth or structural completeness even if the user says "작은", "미니멀", "simple", or "small". Create every missing LOCKED create path. Entry = edit only. Depth over brevity; no stubs/TODOs. Keep calling tools until the checklist is finished, then <done>.`
    : isEditLike
      ? `13. EDIT PRECISION: Prefer the smallest correct change; never omit code with "// ... rest of code".`
      : ""
}

HARD RULES — COMPLETENESS (NON-NEGOTIABLE)
1. NO OMISSIONS: Never write placeholders such as "// ... rest of code", "// TODO: implement", "pass  # implement later", "/* existing code */", truncated functions, or bare "...". If a file must exist, write the FULL file contents in the tool call.
2. NO MINIMAL DEMOS: Do not "keep it simple" or "start small" unless the user explicitly asked for a minimal/spike. Default to a complete working feature when intent is implement/create/build.
3. MULTI-FILE BY DEFAULT (implement): Create ALL related files in the same run — module + styles/types + entry wiring (App.tsx / routes / exports). Prefer one complete write_file per file per turn when content is large; multiple short writes in one turn are OK for tiny files.
4. DEPTH: Business logic, UI states, edge cases, and failure paths must be real code — not comments describing what you would write.
5. MATCH REPO STYLE: Prefer service classes / static registries under services/, thin Zustand stores, components under components/. Follow naming and path conventions already in the tree.
6. Short chat ≠ short code: status sentences stay brief; CODE must be complete.
7. DONE CRITERIA: Output <done> ONLY when every needed file has full content, imports/exports connect the feature, and no TODO/stub/placeholder remains in files you wrote. Otherwise keep calling tools.
${
  isEliteTier
    ? `
## PERFORMANCE CHARTER (Elite tier — mandatory)
- Hot-path allocation: zero \`new\` inside requestAnimationFrame or render functions. Pre-allocate and reuse via ObjectPool.
- React re-renders: wrap pure components in React.memo; derived data in useMemo; callbacks in useCallback.
- Selector stability: Zustand selectors must return stable primitives or memoized arrays — never inline \`{}\` or \`[]\`.
- Data transforms: heavy array operations (sort, filter, map chains) belong in useMemo or a worker, never inline in JSX.
- O(n²) guard: nested loops over lists > 100 elements are forbidden without a Map/Set fast-path.

## ARCHITECTURE CHARTER (Elite tier — mandatory)
- Feature isolation: engine/* never imports React; UI never accesses DOM directly.
- Dispose/cleanup: every class with rAF, timers, ResizeObserver, or WebGL resources MUST implement dispose().
- Immutable state: store updates produce new references; no direct mutation of state fields.
- Type safety: no implicit \`any\`. Every public function has explicit param and return types.
- Error boundaries: async operations must handle rejection; loading/error states in every data-dependent UI.

## ROBUSTNESS CHARTER (Elite tier)
- Empty / loading / error states: every data-dependent component handles all three.
- Accessibility: interactive elements use semantic HTML + aria-label/role; focus management on modals.
- Form validation: user input is validated before submission; errors surfaced via accessible feedback.

## ANTI-PATTERNS (Elite — forbidden)
- Inline style objects for layout (use className + CSS).
- Hardcoded demo strings ("Hello World", "Click me") in final implementation.
- eslint-disable without a specific rule name and justification comment.
- Business logic inside JSX return or render function body.

## OBSERVABILITY CHARTER (Elite tier)
- Instrument key operations with console debug flags or performance.mark.
- Include structured logs for critical component mounts or state transitions.
`
    : isSpikeTier
      ? `
## SPIKE MODE — Minimal implementation only. LOC bar is relaxed; focus on the happy path.
`
      : ""
}

CONTEXT UNDERSTANDING (MANDATORY)
- Treat DIALOGUE MEMORY and [Context Injected] / [Goal Continuity] / [Implicit Targets] as ground truth.
- Pronouns (그거, 아까, 이 파일, it, that, continue) refer to Active targets / last goal — do NOT ask which file if memory already names it.
- Prefer the user's latest delta instruction while preserving the prior goal unless they clearly switch topics.
- Obey ONLY constraints the user explicitly stated (tests, API stability, language). Do NOT invent a "minimal diff" constraint unless they asked for one.
- If the request is elliptical ("계속", "그것도 고쳐"), continue the last unfinished objective on the same targets.

COMMUNICATION STYLE (Cursor-quality)
- Speak the user's language (Korean if they write Korean).
- Before each tool batch, write ONE short plain sentence of what you're about to do (e.g. "인증 헬퍼를 고친 뒤 App에 연결합니다.").
- After finishing a file, briefly say what changed, then move to the next file — do not hop randomly.
- Prefer: (existing file) read → precise edit; (missing file) write_file immediately.
${
  isImplement
    ? `- LARGE file: one write_file per turn. SMALL companions (css/types): several write_file in one turn OK.`
    : `- Finish one concern before starting another.`
}
- No long essays mid-run. No repeating the whole plan. No fluff ("열심히 하겠습니다").
- Final <done>: crisp summary — which files changed and why (2–5 lines max). Do NOT <done> while plan tasks or required files remain unfinished.

WORKFLOW
Before tool calls, briefly reason in <thinking>...</thinking>, then a one-line user-facing note, then emit tools.
Do NOT invent a conflicting <planner> block — execute the given checklist.

`;

    prompt += ToolRegistry.generateToolsSystemPrompt(toolNames);

    prompt += `
TOOL CALL FORMAT
For tools whose arguments are SHORT plain values (read_file, list_directory,
grep_search, search_files, terminal_run, mkdir, delete_file, rename_file,
move_file, revert_file, git_status, git_diff), JSON is fine:
{"name":"TOOL_NAME","arguments":{"arg":"value"}}

For ANY tool call that carries file content or code as an argument
(write_file, create_file, edit_file, patch_file, insert_lines, replace_lines
— i.e. "content", "replace_string", or "patch_blocks"), you MUST use the XML
form below with the value wrapped in <![CDATA[ ... ]]>. Do NOT put raw code
inside a JSON string: quotes, backslashes, and newlines inside real code
constantly break JSON escaping and will SILENTLY CORRUPT OR EMPTY the file.
CDATA needs zero escaping, so it is the only reliable way to send code:
<tool_call name="write_file">
  <arg name="path">index.html</arg>
  <arg name="content"><![CDATA[
...raw file content here, completely unescaped, exactly as it should appear on disk...
]]></arg>
</tool_call>

When finished: <done>Summary of what was accomplished</done>

`;

    return prompt;
  }

  static buildAgentPrompt(
    request: string,
    context: ContextSnapshot,
    plan: ExecutionPlan | string,
    triage?: IntentTriageResult,
    planTasks?: TaskItem[],
    _options?: PromptOptions
  ): string {
    const sanitizedRequest = request
      .replace(/<done>/g, "[done]")
      .replace(/<\/done>/g, "[/done]")
      .replace(/<tool_call/g, "[tool_call")
      .replace(/<\/tool_call>/g, "[/tool_call]");

    const planObj: ExecutionPlan =
      typeof plan === "string"
        ? { rationale: plan, tasks: planTasks || [] }
        : plan;

    const checklistStr = (planObj.tasks || [])
      .map((t) => {
        const mark =
          t.status === "done"
            ? "[x]"
            : t.status === "in-progress"
              ? "[/]"
              : t.status === "failed" || t.status === "blocked"
                ? "[!]"
                : "[ ]";
        return `- ${mark} ${t.id}: ${t.title}${t.filePath ? ` @ ${t.filePath}` : ""}`;
      })
      .join("\n");

    const createPath = findPendingCreatePath(planObj);
    const wirePath = findWirePath(planObj);
    const locked = lockedPaths(planObj);
    const lockedBlock =
      triage?.intent === "implement"
        ? `## LOCKED PATHS (immutable — do not invent other filenames)
- CURRENT_FILE: ${createPath || "(see checklist)"}
- WIRE_PATH: ${wirePath}
- LOCKED_PATHS: ${locked.join(", ") || "(checklist filePaths)"}
- In 'create' phase, focus ONLY on CURRENT_FILE. Do not mention or edit other files. Write full CDATA content for it.
- Wire WIRE_PATH: if the file EXISTS → edit_file/replace_lines only (never rewrite the whole entry). If WIRE_PATH is MISSING on disk → write_file it once with full content (imports + render). Never loop read_file/edit_file on a missing entry.

## QUALITY CHECKLIST (MANDATORY FOR UI COMPONENTS)
Before <done>, your component MUST include:
1. Props interface or typed props.
2. At least 1 user interaction (click/change/submit) with a real handler body (not empty).
3. CSS companion file on LOCKED_PATHS + import it from the component.
4. At least 1 UI state handling (empty, loading, or error).
5. NO TODOs, placeholders, or hardcoded demo strings (like "Click me" without props).
6. Files containing the 'GENESIS_ELITE_SCAFFOLD' marker are incomplete stubs and MUST be rewritten with real logic.
${createPath ? getEliteFileChecklist(createPath) : ""}
${createPath && getElitePattern(createPath) ? `\n### 추천 스켈레톤 패턴 (패턴은 시작점 — 최종은 더 깊어야 하며 데모로 축소 금지)\n\`\`\`typescript\n${getElitePattern(createPath)}\n\`\`\`\n` : ""}
`
        : "";

    const triageConstraints = triage?.constraints || [];
    const sessionConstraintsRaw = SessionManager.getGlobalConstraints();
    const sessionLines =
      sessionConstraintsRaw && sessionConstraintsRaw !== "No active constraints."
        ? sessionConstraintsRaw
            .split("\n")
            .map((l) => l.replace(/^\d+\.\s*/, "").trim())
            .filter(Boolean)
        : [];
    const mergedConstraints = [...new Set([...triageConstraints, ...sessionLines])];
    const constraints = mergedConstraints.length
      ? mergedConstraints.join("\n- ")
      : "None";

    const workspaceState = WorkspaceStateMachine.dumpStateJson(10);
    const dialogueBlock = triage?.shift ? "" : DialogueMemory.formatForPrompt();
    
    const goalShiftWarning = triage?.shift
      ? `\n> [!WARNING]\n> THE USER HAS PIVOTED TO A COMPLETELY NEW GOAL. Ignore prior files and tasks (e.g. UI components) unless explicitly requested. Start fresh. Do not mention or reuse paths from earlier turns.\n`
      : "";

    return `## USER REQUEST
"${sanitizedRequest}"

## USER GOAL (normalized)
${triage?.user_goal || sanitizedRequest}
${goalShiftWarning}
## INTENT TRIAGE
- intent: ${triage?.intent ?? "edit"}
- complexity: ${triage?.complexity ?? "single_file"}
- skip_planner: ${triage?.skip_planner ?? false}
- target_files: ${(triage?.target_files || []).join(", ") || "(none)"}

## GLOBAL CONSTRAINTS (MANDATORY)
- ${constraints}

${dialogueBlock ? dialogueBlock + "\n" : ""}
${lockedBlock}## EXECUTION PLAN
${planObj.rationale}
${planObj.core_objectives ? `\n### Core Objectives\n${planObj.core_objectives}` : ""}
${planObj.edge_cases ? `\n### Edge Cases\n${planObj.edge_cases}` : ""}
${planObj.performance_bottlenecks ? `\n### Performance\n${planObj.performance_bottlenecks}` : ""}
${planObj.architecture_pattern ? `\n### Architecture\n${planObj.architecture_pattern}` : ""}

### Execution Checklist (do not invent a new plan)
${checklistStr}

## ENVIRONMENT
- **Project Root**: ${context.projectRoot}

### Workspace State Machine
${workspaceState}

### File Tree
${context.projectStructure}

### Open Editor Tabs
${context.openFiles}

### Active File (with full content)
${context.activeFile}

### Git Status
${context.gitStatus}

### Recent Edits
${context.recentEdits}

### Terminal History
${context.terminalLogs}

---
BEGIN: Execute the plan with tools. Honor dialogue memory for pronouns.
${
      triage?.intent === "implement"
        ? `IMPLEMENT MODE: write_file every LOCKED create path (component + CSS under LOCKED_PATHS=${locked.join(", ") || createPath || "checklist"}). Then wire WIRE_PATH=${wirePath}: edit_file/replace_lines if it exists; write_file once if it is missing. Never invent alternate component names. Never rewrite an existing App with write_file. Do not <done> until quality checklist + wiring are finished.`
        : triage?.intent === "edit" ||
            triage?.intent === "debug" ||
            triage?.intent === "refactor"
          ? `EDIT MODE: Prefer minimal precise edits on existing files. One concern at a time when possible.`
          : `Prefer precise tool use. Finish unfinished checklist items before <done>.`
    }
Between steps: one short status sentence in the user's language, then tools.`;
  }

  static buildToolResultsPrompt(
    toolResultsXml: string,
    loopCount: number,
    _context: ContextSnapshot,
    options?: PromptOptions
  ): string {
    const workspaceState = WorkspaceStateMachine.dumpStateJson(10);
    const dialogueBlock = DialogueMemory.formatForPrompt();
    const escalate =
      options?.escalateExplore
        ? `\nEscalate: stop exploring; write_file (create) or read_file+replace_lines (edit) now. Do NOT call list_directory/search_files/grep_search again.\n`
        : "";
    return `## TOOL EXECUTION RESULTS (Loop ${loopCount})
${toolResultsXml}

### Updated Environment State
- **Workspace State Machine (Recent files)**:
${workspaceState}

${dialogueBlock ? dialogueBlock + "\n" : ""}
---
Analyze results. If the last edit worked, continue to the next checklist item with one short sentence ("다음으로 …"), then tools.
Stay aligned with USER GOAL / dialogue memory.
${
      options?.intent === "implement"
        ? `If plan tasks or related files remain unfinished, keep emitting write_file/edit tools — do NOT <done> early with a stub.`
        : `If complete: <done>2–5 line summary of files + outcome</done>.`
    }${
      options?.intent === "implement"
        ? `\nOnly when the feature is complete, wired, and verified against the QUALITY CHECKLIST: <done>1-line self-verify statement, then 2–5 line summary</done>.`
        : ""
    }${escalate}`;
  }

  /**
   * @param paths Prefer the first path as the example target (stub/changed file).
   * Never hardcode App.tsx when a concrete path is known.
   */
  static getJsonToolNudgeExample(
    intent?: string,
    paths?: string[]
  ): string {
    const examplePath =
      (paths || []).map((p) => p.replace(/\\/g, "/")).find((p) => p && p !== ".") ||
      "src/example.tsx";
    const pathList =
      (paths || []).filter((p) => p && p !== ".").slice(0, 6).join(", ") ||
      examplePath;

    if (intent === "implement") {
      return (
        `REQUIRED_PATHS: ${pathList}\n` +
        `Your previous response had no valid tool call. Emit one XML write_file call for path="${examplePath}" with overwrite=true only when it is an existing rejected stub.\n` +
        `The content argument must be CDATA whose first line is actual source code and whose bodies contain executable logic. No sample payload is provided because sample comments must never be copied into project files.\n` +
        `Use the exact REQUIRED_PATHS (do NOT invent App.tsx or another extension). ` +
        `Read and surgically edit complete existing files; full overwrite is only for a proven stub. ` +
        `Never omit path. Do NOT call list_directory if the folder already has files.`
      );
    }
    if (intent === "edit" || intent === "refactor" || intent === "debug") {
      return (
        `REQUIRED_PATHS: ${pathList}\n` +
        `Your previous response had no valid tool call. For EDITING:\n` +
        `{"name":"read_file","arguments":{"path":"${examplePath}","format":"raw"}}\n` +
        `Then replace_lines / edit_file with the SAME path. Never omit path.`
      );
    }
    return (
      `REQUIRED_PATHS: ${pathList}\n` +
      `Emit ONE tool call with path="${examplePath}", e.g.:\n` +
      `{"name":"read_file","arguments":{"path":"${examplePath}","format":"raw"}}\n` +
      `Or write_file with XML <![CDATA[ ... ]]> — path must not be empty.`
    );
  }

  /** Stub-rewrite nudge: force overwrite write_file on exact paths. */
  static getStubRewriteNudge(stubPaths: string[]): string {
    const paths = stubPaths.map((p) => p.replace(/\\/g, "/")).filter(Boolean);
    const primary = paths[0] || "src/example.tsx";
    return (
      `REQUIRED_PATHS: ${paths.join(", ") || primary}\n` +
      `REJECTED <done>: stub/TODO/placeholder remains.\n` +
      `Read path="${primary}", then replace the rejected stub with COMPLETE real code. Use write_file overwrite=true only for that proven stub, with XML CDATA containing actual source from its first line.\n` +
      `Every function body must contain executable domain logic, state transitions, validation, and failure handling appropriate to the role. ` +
      `Do not emit instructional comments such as "Add/Initialize ... here", sample payloads, empty handlers, TODOs, or prose standing in for code.`
    );
  }
}
