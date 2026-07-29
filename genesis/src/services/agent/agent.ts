import { ContextBuilder, type ContextSnapshot } from "./contextBuilder";
import { useWorkspaceStore } from "../../store/workspaceStore";
import { Planner, TaskItem, ExecutionPlan } from "./planner";
import { PromptManager } from "./promptManager";
import { RunTransaction } from "./runTransaction";
import { fetchModelLimits } from "./promptBudget";
import { ResponseParser, type ParsedToolCall } from "./parser";
import { ToolExecutor } from "./toolExecutor";
import { ApprovalManager } from "./approvalManager";
import { SessionManager } from "./sessionManager";
import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { PatchEngine } from "../filesystem/patchEngine";
import { Workspace } from "../project/workspace";
import {
  LLMProviderService,
  type ChatHistoryMessage,
  type ChatStreamResult,
  type ToolCallStreamDelta,
} from "../llmProviderService";
import { ContextRouter } from "./contextRouter";
import { WorkspaceStateMachine } from "./workspaceState";
import { IntentRouter, IntentTriageResult } from "./intentRouter";
import { DialogueMemory } from "./dialogueMemory";
import { AgentNarrator } from "./agentNarrator";
import { ToolRegistry } from "./toolRegistry";
import { normalizeToolArgs, isEmptyToolPath } from "./toolArgs";
import { detectAgentTier, AgentTier } from "./modelTier";
import { ProjectManager } from "../project/projectManager";
import { ProjectIndexer } from "../project/projectIndexer";
import { isTruncatedWriteContent } from "./completionGates";
import { loadProjectRules } from "./projectRules";
import { ExploreSubagent } from "./exploreSubagent";
import { PersistentAgentMemory } from "./persistentMemory";
import {
  AgentRunTelemetry,
  estimateTelemetryTokens,
  persistAgentRunTelemetry,
  type AgentRunTelemetryReport,
  type ModelCallObserver,
} from "./observability";
import {
  derivePhase,
  gateToolCall,
  findPendingCreatePath,
  findWirePath,
  findActiveTask,
  activeTaskInstruction,
  lockedPaths,
  normPath,
  canonicalPlanPath,
  isEntryPath,
  type ImplementPhase,
} from "./implementPhase";
import { resolveExecutionPolicy } from "./executionPolicy";
import {
  compactConversationHistory,
  RunContextCache,
} from "./promptBudget";
import { IncrementalToolPreview } from "./incrementalToolPreview";
import { StreamingParser } from "../stream/streamingParser";
import {
  extractToolErrorCode,
  sanitizeVisibleAgentText,
} from "../stream/sanitizeVisibleText";
import { isCreateTask, taskRole } from "./fileManifest";
import {
  assertMutationCandidate,
  isPreservableExistingImplementation,
  validateMutationCandidate,
} from "./mutationCandidateValidator";
import {
  discardFilePreview,
  mutationToolPathArg,
} from "./filePreviewDiscard";
import {
  RunContinuityLedger,
  alignPlanWirePath,
} from "./runContinuity";

export interface AgentProgressLog {
  type: "info" | "tool_call" | "tool_response" | "error" | "done" | "think";
  message: string;
  toolName?: string;
  success?: boolean;
  agentRole?: "planner" | "coder" | "verifier";
  /** True when this error stop is a budget/limit hit (not a real failure) ? UI can offer a "Continue" action. */
  recoverable?: boolean;
  /** Present on terminal "done"/"error" events — final list of files actually written this run.
   *  UI uses this to close stray tabs opened only for live streaming preview. */
  changedFiles?: string[];
}

export interface AgentRunOptions {
  chatHistory?: ChatHistoryMessage[];
  chatId?: string;
  onIntentUpdate?: (intent: IntentTriageResult) => void;
  onTelemetryComplete?: (report: AgentRunTelemetryReport) => void;
  authorizeMutation?: (absolutePaths: string[]) => boolean | Promise<boolean>;
  persistRunState?: boolean;
}

export interface AgentRunContext {
  runId: string;
  generation: number;
  abortController: AbortController;
  signal: AbortSignal;
}

export class AIAgent {
  private activeContext: AgentRunContext | null = null;
  private generationCounter = 0;
  
  get isRunning() { return this.activeContext !== null; }
  get wasAborted() { return this.activeContext?.signal.aborted ?? false; }
  private static readonly FILE_MUTATING_TOOLS = new Set([
    "write_file", "create_file", "edit_file", "patch_file", "delete_file",
    "mkdir", "rename_file", "move_file", "insert_lines", "replace_lines", "revert_file",
  ]);
  private static readonly APPROVAL_TOOLS = new Set([
    "write_file", "edit_file", "patch_file", "insert_lines", "replace_lines",
    "delete_file", "create_file", "mkdir", "rename_file", "move_file", "revert_file",
  ]);
  private static readonly PARALLEL_SAFE_TOOLS = new Set([
    "read_file", "grep_search", "list_directory", "search_files", "git_status", "git_diff",
    "codebase_search", "get_diagnostics",
  ]);
  private static readonly READ_BEFORE_MUTATE = new Set([
    // write_file intentionally excluded: greenfield creates must be allowed without a prior read.
    // write_file already refuses silent overwrite unless overwrite=true.
    "edit_file", "patch_file", "insert_lines", "replace_lines", "delete_file",
  ]);
  /** Tools that must have a non-empty file path (not root / not blank). */
  private static readonly PATH_REQUIRED_TOOLS = new Set([
    "write_file",
    "create_file",
    "edit_file",
    "patch_file",
    "replace_lines",
    "insert_lines",
    "read_file",
    "delete_file",
    "mkdir",
    "rename_file",
    "move_file",
  ]);

  // Reference APPROVAL_TOOLS so TS keeps the policy set (used for documentation / future gates)
  static isApprovalRequired(toolName: string): boolean {
    return AIAgent.APPROVAL_TOOLS.has(toolName);
  }

  abort(): void {
    if (this.activeContext) {
      this.activeContext.abortController.abort();
    }
    // P0: unblock approval waiters immediately (Stop must not hang on HITL)
    ApprovalManager.abortAll();
    
    // Clear all file locks (Deadlock prevention)
    useWorkspaceStore.getState().resetAllFileLocks();
  }

  async run(
    model: string,
    request: string,
    onProgress: (log: AgentProgressLog) => void,
    onPlanUpdate: (tasks: TaskItem[], rationale: string) => void,
    onThinkUpdate: (think: string) => void,
    onResponseUpdate: (response: string) => void,
    onFileEditStream?: (
      path: string,
      content: string,
      isComplete: boolean,
      outcome?: "persisted" | "discard"
    ) => Promise<void> | void,
    options?: AgentRunOptions
  ): Promise<void> {
    if (this.isRunning) {
      onProgress({
        type: "error",
        message: "이미 다른 작업이 실행 중입니다. 중단(Stop) 후 다시 시도하세요.",
        agentRole: "coder",
      });
      return;
    }
    
    this.generationCounter++;
    const runId = crypto.randomUUID();
    const abortController = new AbortController();
    const currentContext: AgentRunContext = {
      runId,
      generation: this.generationCounter,
      abortController,
      signal: abortController.signal
    };
    this.activeContext = currentContext;
    const abortSignal = currentContext.signal;
    
    // Create a helper to check if *this* specific run is still active
    const isThisRunActive = () => this.activeContext?.generation === currentContext.generation && !abortSignal.aborted;

    const _onProgress = onProgress;
    onProgress = (log) => { if (isThisRunActive()) _onProgress(log); };
    const _onPlanUpdate = onPlanUpdate;
    onPlanUpdate = (t, r) => { if (isThisRunActive()) _onPlanUpdate(t, r); };
    const _onThinkUpdate = onThinkUpdate;
    onThinkUpdate = (t) => { if (isThisRunActive()) _onThinkUpdate(t); };
    const _onResponseUpdate = onResponseUpdate;
    onResponseUpdate = (r) => { if (isThisRunActive()) _onResponseUpdate(r); };
    if (onFileEditStream) {
      const _onFileEditStream = onFileEditStream;
      onFileEditStream = (p, c, ic, o) => { if (isThisRunActive()) return _onFileEditStream(p, c, ic, o); };
    }

    const persistRunState = options?.persistRunState !== false;
    const telemetry = new AgentRunTelemetry({
      runId,
      sessionId: options?.chatId,
      model,
    });
    const observeModelCall: ModelCallObserver = (observation) => {
      telemetry.recordModelCall({
        stage: observation.stage,
        startedAt: observation.startedAt,
        promptTokens: estimateTelemetryTokens(observation.prompt),
        completionTokens: estimateTelemetryTokens(observation.completion),
        finishReason: observation.finishReason,
        success: observation.success,
        error: observation.error,
        ttftModelMs: observation.ttftModelMs,
        ttftServerMs: observation.ttftServerMs,
        ttftClientMs: observation.ttftClientMs,
        tps: observation.tps,
      });
    };

    // Clear stale approval queue from prior interrupted runs
    ApprovalManager.abortAll();

    // S13: fileChanges survive initializeSession; cleared only on Keep/Undo or goal shift.
    const priorReviews = SessionManager.getFileChanges().length;

    SessionManager.initializeSession(request);
    WorkspaceStateMachine.softReset();
    
    // Use Zustand store as SSOT
    const projectRoot = useWorkspaceStore.getState().projectRoot;
    
    // Phase 4: Start atomic mutation transaction for this run
    RunTransaction.start(runId, projectRoot);

    telemetry.setWorkspace(projectRoot);
    const executeObservedTool = async (
      name: string,
      args: Record<string, string>,
      root: string
    ) => {
      const startedAt = Date.now();
      try {
        if (!isThisRunActive()) {
          throw new DOMException("Agent run aborted.", "AbortError");
        }
        if (AIAgent.FILE_MUTATING_TOOLS.has(name)) {
          const mutationPaths = mutationTargetPaths(name, args, root);
          if (mutationPaths.length === 0) {
            throw new Error(
              `[MUTATION_POLICY] ${name} has no resolvable mutation target.`
            );
          }
          const authorized =
            (await options?.authorizeMutation?.(mutationPaths)) ?? true;
          if (!authorized) {
            throw new Error(
              `[MUTATION_POLICY] ${name} targets are outside the authorized scope.`
            );
          }
          if (!isThisRunActive()) {
            throw new DOMException("Agent run aborted.", "AbortError");
          }
        }
        const result = await ToolExecutor.execute(name, args, root);
        telemetry.recordToolCall({
          name,
          arguments: args,
          startedAt,
          success: result.success,
          error: result.error,
        });
        return result;
      } catch (error) {
        telemetry.recordToolCall({
          name,
          arguments: args,
          startedAt,
          success: false,
          error,
        });
        throw error;
      }
    };
    DialogueMemory.bindProject(projectRoot);
    if (persistRunState) {
      await PersistentAgentMemory.loadDialogue(projectRoot, options?.chatId);
    } else {
      DialogueMemory.clear();
    }

    const chatHistory = options?.chatHistory ?? [];
    const historyHints = this.extractHistoryHints(chatHistory);
    const processedRequest = ContextRouter.processRequest(request, historyHints);

    // Hoisted above the try block so it stays visible to catch/finally —
    // callers (App.tsx) use the final list to clean up any stray editor
    // tabs opened only for the live streaming preview.
    const changedFiles: string[] = [];
    let runCompletedCleanly = false;
    let lastOpenErrors: string[] = [];
    let lastPlanTasks: TaskItem[] = [];
    let lastTriage: IntentTriageResult | null = null;
    let lastProcessedRequest = processedRequest;

    try {
      onProgress({
        type: "info",
        message: AgentNarrator.phase("ready"),
        agentRole: "planner",
      });

      ToolRegistry.initializeDefaults();
      const tier: AgentTier = detectAgentTier(model);
      onProgress({
        type: "info",
        message:
          tier === "slm"
            ? "로컬 모델 모드로 진행합니다 (JSON 도구 프로토콜)."
            : "구현을 시작합니다.",
        agentRole: "planner",
      });

      onProgress({
        type: "info",
        message: AgentNarrator.phase("intent"),
        agentRole: "planner",
      });
      telemetry.transition("routing");
      const triage = await IntentRouter.triage(
        processedRequest,
        chatHistory,
        model,
        tier,
        observeModelCall
      );
      DialogueMemory.recordUserTurn({
        userGoal: triage.user_goal || request,
        intent: triage.intent,
        targetFiles: triage.target_files,
        constraints: triage.constraints,
      });
      options?.onIntentUpdate?.(triage);

      // Filter targets: drop ghost paths. For implement, keep create candidates that
      // match the request (or exist on disk); never keep unrelated deleted files.
      {
        const reqLower = (triage.user_goal || request).toLowerCase();
        const pathInRequest = (tf: string): boolean => {
          const norm = tf.replace(/\\/g, "/");
          const base = norm.split("/").pop() || "";
          const stem = base.replace(/\.[^.]+$/, "");
          if (stem.length >= 2 && reqLower.includes(stem.toLowerCase())) return true;
          if (base.length >= 2 && reqLower.includes(base.toLowerCase())) return true;
          if (norm.length >= 4 && reqLower.includes(norm.toLowerCase())) return true;
          return false;
        };
        const existsOnDisk = async (tf: string): Promise<boolean> => {
          try {
            const abs = PathResolver.resolvePath(tf, projectRoot);
            if (ProjectIndexer.hasFile(abs)) return true;
            await FileSystemService.readFile(abs);
            return true;
          } catch {
            return false;
          }
        };
        const validTargets: string[] = [];
        for (const tf of triage.target_files) {
          if (!tf) continue;
          const exists = await existsOnDisk(tf);
          if (exists) {
            validTargets.push(tf);
            continue;
          }
          if (triage.intent === "implement" && pathInRequest(tf)) {
            validTargets.push(tf);
            continue;
          }
          console.warn(`[AIAgent] Dropping non-existent / unrelated target: ${tf}`);
        }
        // Goal shift: drop leftover targets + review diffs from the previous goal.
        if (triage.shift) {
          triage.target_files = validTargets.filter((tf) => pathInRequest(tf));
          SessionManager.clearFileChanges();
          if (priorReviews > 0) {
            onProgress({
              type: "info",
              message: "목표가 바뀌어 이전 리뷰 목록을 초기화했습니다.",
              agentRole: "planner",
            });
          }
          DialogueMemory.clear();
          DialogueMemory.recordUserTurn({
            userGoal: triage.user_goal || request,
            intent: triage.intent,
            targetFiles: triage.target_files,
            constraints: triage.constraints,
          });
        } else {
          triage.target_files = validTargets;
          if (priorReviews > 0) {
            onProgress({
              type: "info",
              message:
                `이전 리뷰 ${priorReviews}개 파일을 유지합니다. Keep All / Undo All로 정리할 수 있습니다.`,
              agentRole: "planner",
            });
          }
        }
      }

      lastTriage = triage;
      lastProcessedRequest = processedRequest;

      // Resume unfinished checkpoint when user asks to continue
      const resumeLike =
        /이어\s*하|이어서|계속|resume|continue|이어서\s*구현/i.test(request);
      const priorCp = persistRunState
        ? await PersistentAgentMemory.loadCheckpoint(
            projectRoot,
            options?.chatId
          )
        : null;
      if (priorCp && resumeLike) {
        onProgress({
          type: "info",
          message: "이전 체크포인트를 불러와 이어합니다.",
          agentRole: "planner",
        });
      }

      const intentDetail =
        `${triage.intent}` +
        (triage.target_files[0] ? ` · ${triage.target_files[0]}` : "") +
        (triage.skip_planner ? "" : " · 계획 생성");
      onProgress({
        type: "info",
        message: AgentNarrator.phase("intent", intentDetail),
        agentRole: "planner",
      });

      if (!triage.needs_tools) {
        onPlanUpdate(
          [{ id: "task_1", title: "직접 답변", status: "done" }],
          triage.rationale
        );
        // S9: inject target code summary for explain/chat to reduce hallucination
        let codeContext = "";
        if (
          (triage.intent === "explain" || triage.intent === "chat") &&
          triage.target_files.length > 0
        ) {
          const snippets: string[] = [];
          for (const tf of triage.target_files.slice(0, 3)) {
            try {
              const root = ProjectManager.getActiveRoot() || "";
              const abs = PathResolver.resolvePath(tf, root);
              if (ToolExecutor.isSensitivePath(abs)) continue;
              const content = await FileSystemService.readFile(abs);
              const preview = content.slice(0, 4000);
              snippets.push(`File: ${tf}\n\`\`\`\n${preview}\n\`\`\``);
            } catch {
              /* skip missing */
            }
          }
          if (snippets.length) {
            codeContext =
              `\n\n[Target code for explanation ? use only this, do not invent APIs]\n` +
              snippets.join("\n\n");
          }
        }
        const mem = DialogueMemory.formatForPrompt();
        const historyForChat: ChatHistoryMessage[] = [
          ...chatHistory.slice(-10).map((m) => ({
            role: m.role,
            content:
              m.content.length > 2500
                ? m.content.slice(0, 2000) + "?\n" + m.content.slice(-400)
                : m.content,
          })),
          {
            role: "user",
            content:
              (mem ? mem + "\n\n" : "") +
              processedRequest +
              codeContext,
          },
        ];
        let reply = "";
        let triageAttempts = 0;
        const answerSystemPrompt =
          "You are Genesis, a helpful coding assistant. Use dialogue memory to resolve pronouns and follow-ups. Answer clearly in the user's language. Do not invent tool calls. When code context is provided, ground your answer in it.";
        const answerPromptTokens = estimateTelemetryTokens(
          answerSystemPrompt +
            historyForChat.map((message) => message.content).join("\n")
        );
        for (;;) {
          const modelStartedAt = Date.now();
          try {
            reply = "";
            await LLMProviderService.chatWithHistoryStream(
              historyForChat,
              (chunk) => {
                reply += chunk;
                onResponseUpdate(reply);
              },
              answerSystemPrompt,
              model,
              abortSignal,
              { profile: "answer" }
            );
            telemetry.recordModelCall({
              stage: "answer",
              startedAt: modelStartedAt,
              promptTokens: answerPromptTokens,
              completionTokens: estimateTelemetryTokens(reply),
              success: true,
            });
            break;
          } catch (triageErr) {
            telemetry.recordModelCall({
              stage: "answer",
              startedAt: modelStartedAt,
              promptTokens: answerPromptTokens,
              completionTokens: estimateTelemetryTokens(reply),
              success: false,
              error: triageErr,
            });
            if (!isThisRunActive()) throw triageErr;
            const msg = String((triageErr as Error)?.message || triageErr);
            const connectionLike =
              /연결 실패|request timed out|error sending request|error decoding response body|Failed to fetch|network|timeout|timed out|ECONNRESET|connection (reset|closed|aborted)|stream stalled|ngrok/i.test(
                msg
              );
            if (!connectionLike || triageAttempts >= 5) throw triageErr;
            triageAttempts += 1;
            onProgress({
              type: "info",
              message: `연결이 불안정합니다. 재시도 중… (${triageAttempts}/5)`,
              agentRole: "coder",
            });
            await abortAwareDelay(
              Math.min(20000, 2000 * 2 ** (triageAttempts - 1)),
              abortSignal
            );
          }
        }
        if (!isThisRunActive()) {
          onProgress({
            type: "info",
            message: AgentNarrator.phase("abort"),
            agentRole: "coder",
          });
          return;
        }
        DialogueMemory.recordAssistantOutcome({ summary: reply.slice(0, 400) });
        if (persistRunState) {
          await PersistentAgentMemory.clearCheckpoint(
            projectRoot,
            options?.chatId
          );
          await PersistentAgentMemory.saveDialogue(
            projectRoot,
            options?.chatId
          );
        }
        onProgress({
          type: "done",
          message: AgentNarrator.phase("done", "답변을 마쳤습니다."),
          agentRole: "coder",
        });
        runCompletedCleanly = true;
        return;
      }

      // Intent-scoped tool surface (SLM gets implement set with write_file+mkdir)

      const toolNames = ToolRegistry.getToolNamesForIntent(
        triage.intent,
        triage.complexity,
        tier
      );

      onProgress({
        type: "info",
        message: AgentNarrator.phase("context"),
        agentRole: "planner",
      });
      telemetry.transition("context");
      const runContextCache = new RunContextCache();
      const limits = await fetchModelLimits(LLMProviderService.getConfig().providerType, model);
      const initialExecutionPolicy = resolveExecutionPolicy({
        tier,
        qualityTier: triage.quality_tier ?? "elite",
        intent: triage.intent,
        complexity: triage.complexity,
        contextWindowTokens: limits.contextWindowTokens,
      });
      let context: ContextSnapshot = await ContextBuilder.buildContext(processedRequest, {
        targetFiles: triage.target_files,
        tier,
        budgetChars: initialExecutionPolicy.activeFileBudgetChars,
        maxContextChars: Math.max(
          16_000,
          initialExecutionPolicy.contextBudgetChars - 12_000
        ),
        targetFileChars: initialExecutionPolicy.activeFileBudgetChars,
        relatedFileChars: initialExecutionPolicy.relatedFileBudgetChars,
        maxRelatedFiles: tier === "slm" ? 6 : 10,
        cache: runContextCache,
      });

      if (!context.projectRoot) {
        throw new Error(
          "프로젝트 폴더가 열려있지 않습니다. 먼저 'Open Folder'를 통해 프로젝트를 선택해 주세요."
        );
      }

      // Explore-only sub-loop before multi-file / greenfield implement
      let projectHasFiles = false;
      let earlyRequiredReads: string[] = [];
      try {
        const rootList = await executeObservedTool(
          "list_directory",
          { path: "." },
          context.projectRoot
        );
        projectHasFiles =
          !!rootList.success &&
          !!rootList.output &&
          !/\[EMPTY_DIRECTORY\]/.test(rootList.output) &&
          rootList.output.split("\n").filter((l) => l.trim()).length > 1;
      } catch {
        projectHasFiles = false;
      }

      if (
        (triage.intent === "implement" || triage.intent === "explore") &&
        (triage.complexity === "multi_file" || triage.intent === "explore")
      ) {
        onProgress({
          type: "info",
          message: "코드베이스를 빠르게 탐색합니다…",
          agentRole: "planner",
        });
        try {
          const { report: exploreReport, requiredReads } =
            await ExploreSubagent.gather(
              triage.user_goal || processedRequest,
              context.projectRoot
            );
          earlyRequiredReads = requiredReads;
          context = {
            ...context,
            projectStructure:
              exploreReport + "\n\n" + (context.projectStructure || ""),
          };
        } catch (exploreErr) {
          console.warn("[AIAgent] explore subagent skipped:", exploreErr);
        }
      }

      telemetry.transition("planning");
      let plan: ExecutionPlan;
      const planningPolicy = initialExecutionPolicy;
      if (triage.skip_planner || !planningPolicy.useLlmPlanner) {
        plan = Planner.buildLightweightPlan(processedRequest, triage);
        onProgress({
          type: "info",
          message: AgentNarrator.phase("plan_light"),
          agentRole: "planner",
        });
      } else {
        onProgress({
          type: "info",
          message: AgentNarrator.phase("plan"),
          agentRole: "planner",
        });
        try {
          plan = await Planner.generatePlan(
            model,
            processedRequest,
            context,
            triage.quality_tier ?? "elite",
            observeModelCall
          );
        } catch (plannerError) {
          telemetry.recordFailure(
            "PLANNER_FALLBACK",
            plannerError,
            true
          );
          telemetry.recordFallback("planner generation failed; using lightweight plan");
          plan = Planner.buildLightweightPlan(processedRequest, triage);
        }
        onProgress({
          type: "info",
          message: AgentNarrator.phase(
            "plan_ready",
            plan.tasks[0]?.title || plan.rationale.slice(0, 80)
          ),
          agentRole: "planner",
        });
      }
      // Always enrich/normalize the plan (skip_planner + generated paths alike) so
      // create/wire/verify phases and the locked path contract are well-defined.
      plan = Planner.enrichPlan(
        plan,
        processedRequest,
        triage,
        planningPolicy.maxPlanTasks
      );

      // Align WIRE_PATH to an entry that actually exists (main.tsx vs App.tsx),
      // or keep App.tsx for greenfield — prevents FILE_MISSING loops on the wrong entry.
      if (triage.intent === "implement" && context.projectRoot) {
        const stack = Planner.detectStack(processedRequest, plan.files_to_modify);
        plan = await alignPlanWirePath(
          plan,
          context.projectRoot,
          Planner.entryPathForStack(stack)
        );
      }

      onPlanUpdate(plan.tasks, plan.rationale);
      lastPlanTasks = plan.tasks;

      // Rebuild context now that the plan is final: load the create/wire targets
      // and every locked path as full bodies so wiring edits see real content.
      context = await ContextBuilder.buildContext(processedRequest, {
        targetFiles: [
          ...new Set([
            ...(triage.target_files || []),
            ...(plan.files_to_modify || []),
            ...plan.tasks.map((t) => t.filePath!).filter(Boolean),
          ]),
        ],
        fullBodyFiles: [findWirePath(plan), ...lockedPaths(plan)],
        tier,
        budgetChars: planningPolicy.activeFileBudgetChars,
        maxContextChars: Math.max(
          16_000,
          planningPolicy.contextBudgetChars - 12_000
        ),
        targetFileChars: planningPolicy.activeFileBudgetChars,
        relatedFileChars: planningPolicy.relatedFileBudgetChars,
        maxRelatedFiles: tier === "slm" ? planningPolicy.maxPlanTasks : 12,
        cache: runContextCache,
      });

      let loopCount = 0;
      let consecutiveNoToolCount = 0;
      let selfHealingAttempts = 0;
      let replanCount = 0;
      const qualityTier = triage.quality_tier ?? "elite";
      const isEliteImplement = qualityTier === "elite" && triage.intent === "implement";
      const executionPolicy = resolveExecutionPolicy({
        tier,
        qualityTier,
        intent: triage.intent,
        complexity: triage.complexity,
        taskCount: plan.tasks.length,
        contextWindowTokens: limits.contextWindowTokens,
      });
      /** Reject thin <done> up to N times (not one-shot). */
      let completenessNudgeCount = 0;
      const maxCompletenessNudges = executionPolicy.maxRepairRounds;
      /** Auto-continue when stream hits max_tokens / finish_reason=length. */
      let truncationContinueCount = 0;
      const maxTruncationContinues = executionPolicy.maxTruncationContinues;
      // Workload must not force a mid-run "이어하기" pause. Soft budget is high;
      // progress auto-extends it. Absolute ceiling is a safety net only.
      // True exit for non-progress is stagnantTurns (infinite-loop detector).
      const absoluteMaxLoops = executionPolicy.hardLoopLimit;
      let lastProgressKey = "";
      let stagnantTurns = 0;
      const maxStagnantTurns = executionPolicy.maxStagnantTurns;
      const maxReplans = 2;
      // Extra nudge retries for local/SLM JSON protocol only.
      // "full" tier was too tight at 3 ? even capable models occasionally
      // chat before calling a tool, so give a bit more room before aborting.
      const maxNoToolRetries = executionPolicy.maxNoToolRetries;
      let scopedDiagNudgeCount = 0;
      const maxScopedDiagNudges =
        qualityTier === "spike" ? 0 : executionPolicy.maxRepairRounds;
      let pendingScopedDiag = false;
      let lastScopedDiagnosticsClean = false;
      const promptOpts = {
        tier,
        qualityTier,
        toolNames,
        intent: triage.intent,
      };

      const projectRules = await loadProjectRules(context.projectRoot);
      const systemPrompt =
        PromptManager.getBaseSystemPrompt(promptOpts) + projectRules;

      // Quality tier UX banner
      if (triage.intent === "implement" || triage.intent === "edit") {
        onProgress({
          type: "info",
          message: `품질 티어: ${qualityTier === "elite" ? "⭐ ELITE" : qualityTier === "product" ? "🔵 Product" : "⚡ Spike"} — 게이트 활성화됨`,
          agentRole: "verifier",
        });
      }
      let initialUserMessage = PromptManager.buildAgentPrompt(
        processedRequest,
        context,
        plan,
        triage,
        undefined,
        promptOpts
      );
      if (priorCp && resumeLike) {
        initialUserMessage =
          PersistentAgentMemory.formatCheckpointForPrompt(priorCp) +
          "\n\n" +
          initialUserMessage;
      }
      // Compact anchor for history compression (never re-inject full context blob).
      // Rebuild when compressing so CHANGED stays current.
      const getCompactAnchor = () =>
        `REQUEST: ${(triage.user_goal || processedRequest).slice(0, 500)}\n` +
        `TARGETS: ${(triage.target_files || []).join(", ")}\n` +
        `CHANGED: ${[...new Set(changedFiles)].slice(-20).join(", ") || "(none)"}\n` +
        `PLAN: ${plan.rationale}\n` +
        plan.tasks.map((t) => `- ${t.id}: ${t.title}`).join("\n");

      const conversationHistory: ChatHistoryMessage[] = [
        ...chatHistory.slice(-8).map((m) => ({
          role: m.role,
          content:
            m.content.length > 2500
              ? m.content.slice(0, 1800) + "?\n" + m.content.slice(-500)
              : m.content,
        })),
        { role: "user", content: initialUserMessage },
      ];

      let accumulatedThinking = "";
      const toolErrorCounts = new Map<string, number>();
      /** Master abort/recovery SSOT — prevents FILE_MISSING/WIRE_REQUIRED death loops. */
      const continuity = new RunContinuityLedger();
      const requestedRecoveries = new Set<string>();
      /** Loop index when a recovery was first scheduled for an errKey — prevents intra-batch false abort. */
      const recoveryRequestedAtLoop = new Map<string, number>();
      const toolCallFingerprints = new Map<string, number>();
      const taskRepairCounts = new Map<string, number>();
      const maxRepairsPerTask = executionPolicy.maxRepairRounds;
      let terminalTaskFailure = "";
      /** Stop remaining serial tools in this batch after a gate failure that needs model repair. */
      let abortSerialBatch = false;
      let listDirectoryCount = 0;
      let sawEmptyDirectory = false;
      /** Paths that nudges require the model to touch next (stub / completeness / wiring). */
      let pendingRequiredPaths: string[] = [...earlyRequiredReads];
      let lastMutatedPath = "";
      let consecutiveEmptyPathErrors = 0;
      /** Model keeps mutating off-plan / component paths instead of wiring the entry. */
      let consecutiveWireRequiredErrors = 0;
      /** Count wire/plan-path circuit at most once per agent loop (avoid batch false abort). */
      let lastWireCircuitLoop = -1;
      /** Current implement pipeline phase (create → wire → verify). */
      let implementPhase: ImplementPhase = "create";
      /** Paths a stub-rewrite nudge explicitly authorized write_file to overwrite. */
      const allowOverwritePaths = new Set<string>();
      const strictExploreGuards =
        tier === "slm" ||
        triage.intent === "implement" ||
        triage.intent === "edit";
      // Greenfield empty dir: list 1. Existing repo feature add: list 2.
      const maxListDirectory = !strictExploreGuards
        ? 3
        : projectHasFiles
          ? 2
          : 1;
      const EXPLORE_TOOLS = new Set([
        "list_directory",
        "search_files",
        "grep_search",
      ]);
      const toRelPath = (p: string): string => {
        try {
          const abs = PathResolver.resolvePath(p, context.projectRoot);
          return (
            PathResolver.makeRelative(abs, context.projectRoot).replace(
              /\\/g,
              "/"
            ) || p.replace(/\\/g, "/")
          );
        } catch {
          return p.replace(/\\/g, "/");
        }
      };
      const validateCandidate = (path: string, content: string): void => {
        const rel = canonicalPlanPath(toRelPath(path));
        const activeTask = findActiveTask(plan, implementPhase);
        const matchedTask =
          activeTask?.filePath && canonicalPlanPath(activeTask.filePath) === rel
            ? activeTask
            : plan.tasks.find(
                (task) =>
                  task.filePath && canonicalPlanPath(task.filePath) === rel
              );
        const input = {
          path: rel,
          content,
          intent: triage.intent,
          request: triage.user_goal || request,
          tier: qualityTier,
          role: matchedTask ? taskRole(matchedTask) : undefined,
        };
        assertMutationCandidate(input);
      };
      const collectNudgePaths = (): string[] => {
        const out: string[] = [];
        const add = (p?: string) => {
          if (!p || !String(p).trim()) return;
          const rel = toRelPath(p);
          if (!rel || rel === ".") return;
          if (!out.includes(rel)) out.push(rel);
        };
        for (const p of pendingRequiredPaths) add(p);
        if (lastMutatedPath) add(lastMutatedPath);
        for (const p of [...changedFiles].reverse()) add(p);
        for (const p of triage.target_files || []) add(p);
        return out.slice(0, 8);
      };
      const fingerprintToolCall = (
        name: string,
        args: Record<string, string>
      ) => {
        // Mutating tools: fingerprint by tool+path only so content tweaks can retry.
        // Explore tools: fingerprint full args to stop identical explore loops.
        if (
          name === "write_file" ||
          name === "edit_file" ||
          name === "replace_lines" ||
          name === "patch_file" ||
          name === "insert_lines"
        ) {
          const path =
            args.path || args.TargetFile || args.filepath || "";
          return `${name}:path=${path}`;
        }
        const sorted = Object.keys(args)
          .sort()
          .reduce<Record<string, string>>((acc, k) => {
            if (k.startsWith("__")) return acc;
            acc[k] = args[k] ?? "";
            return acc;
          }, {});
        return `${name}:${JSON.stringify(sorted)}`;
      };
      const completedTaskIds = new Set<string>();
      const computeProgressKey = (): string =>
        [
          String(changedFiles.length),
          changedFiles
            .map((p) => toRelPath(p))
            .sort()
            .join("|")
            .slice(-600),
          plan.tasks
            .map((t) => `${t.id}:${t.status}:${t.filePath || ""}`)
            .join(","),
          String(completedTaskIds.size),
        ].join("#");
      const noteProgressOrStagnation = (): void => {
        const key = computeProgressKey();
        if (!lastProgressKey) {
          lastProgressKey = key;
          stagnantTurns = 0;
          return;
        }
        if (key === lastProgressKey) stagnantTurns++;
        else {
          stagnantTurns = 0;
          lastProgressKey = key;
        }
      };
      const exitForInfiniteLoop = (reason: string): void => {
        onProgress({
          type: "error",
          message: reason,
          recoverable: true,
          agentRole: "coder",
          changedFiles: [...changedFiles],
        });
      };
        const openErrors: string[] = [];
        // Prefer explicit read_file, but also seed from explore-required paths we
        // actually load now so first-turn wiring (e.g. main.tsx) is not blocked.
        const readPaths = new Set<string>();
        for (const rel of earlyRequiredReads.slice(0, 8)) {
          try {
            const absResolved = PathResolver.resolvePath(rel, context.projectRoot);
            await FileSystemService.readFile(absResolved);
            readPaths.add(absResolved.replace(/\\/g, "/").toLowerCase());
          } catch {
            /* missing path — leave gated */
          }
        }
        if (triage.intent === "implement") {
          for (const task of plan.tasks.filter(
            (candidate) =>
              candidate.filePath &&
              isCreateTask(candidate) &&
              (candidate.status === "pending" ||
                candidate.status === "in-progress")
          )) {
            const rel = normPath(task.filePath!);
            try {
              const absolutePath = PathResolver.resolvePath(
                rel,
                context.projectRoot
              );
              const existingContent =
                await FileSystemService.readFile(absolutePath);
              readPaths.add(
                absolutePath.replace(/\\/g, "/").toLowerCase()
              );
              const assessment = validateMutationCandidate({
                path: rel,
                content: existingContent,
                intent: triage.intent,
                request: triage.user_goal || request,
                tier: qualityTier,
                role: taskRole(task),
              });
              if (
                assessment.accepted ||
                isPreservableExistingImplementation(rel, existingContent)
              ) {
                task.status = "done";
                completedTaskIds.add(task.id);
              } else {
                task.status = "pending";
                allowOverwritePaths.add(rel);
                pendingRequiredPaths = [
                  rel,
                  ...pendingRequiredPaths.filter(
                    (path) => normPath(path) !== rel
                  ),
                ];
              }
            } catch {
              // Missing files remain pending and are created by the active task.
            }
          }
        }
        let lastReadSnippet = "";
        // Active tab may be treated as already-visible context only (not mutate-unlocked)
        // Mutations still require an explicit read_file this session.
        let consecutiveConnFailures = 0;
        const maxConnRetries = executionPolicy.maxConnectionRetries;

        const syncPlan = () => {
          lastPlanTasks = plan.tasks;
          lastOpenErrors = [...openErrors];
          onPlanUpdate([...plan.tasks], plan.rationale);
        };
        implementPhase = derivePhase(plan, changedFiles, toRelPath);
        syncPlan();

      const markTaskProgress = (filePath?: string, success?: boolean) => {
        if (!filePath) {
          // Do not auto-complete an arbitrary pending task without a path match.
          return;
        }
        // Canonical project-relative equality prevents same-basename siblings
        // from completing one another.
        const canonical = canonicalPlanPath(toRelPath(filePath));
        const match = plan.tasks.find(
          (t) =>
            (t.status === "pending" || t.status === "in-progress") &&
            t.filePath &&
            canonicalPlanPath(t.filePath) === canonical
        );
        if (match) {
          match.status = success === false ? "pending" : "done";
          if (success !== false) completedTaskIds.add(match.id);
        }
        syncPlan();
      };

      const repairActiveTask = (reason: string): boolean => {
        const active = findActiveTask(plan, implementPhase);
        if (!active?.filePath) return false;
        const used = taskRepairCounts.get(active.id) || 0;
        if (used >= maxRepairsPerTask) return false;
        const attempt = used + 1;
        taskRepairCounts.set(active.id, attempt);
        active.status = "pending";
        const activePath = normPath(active.filePath);
        pendingRequiredPaths = [
          activePath,
          ...pendingRequiredPaths.filter(
            (path) => normPath(path) !== activePath
          ),
        ];
        for (const fingerprint of [...toolCallFingerprints.keys()]) {
          if (fingerprint.includes(active.filePath)) {
            toolCallFingerprints.delete(fingerprint);
          }
        }
        stagnantTurns = 0;
        lastProgressKey = "";
        conversationHistory.push({
          role: "user",
          content:
            `[TASK_REPAIR ${attempt}/${maxRepairsPerTask}]\n` +
            `${activeTaskInstruction(plan, implementPhase, qualityTier)}\n` +
            `PREVIOUS_FAILURE: ${reason.slice(0, 1500)}\n` +
            (/\[FILE_MISSING\]/i.test(reason)
              ? "The target path does NOT exist yet. Do NOT call read_file/edit_file/list_directory on it again. " +
                "Call write_file (or create_file) with the COMPLETE file contents for this path now.\n"
              : "") +
            "Re-read this path when it exists. Produce one COMPLETE, NON-PLACEHOLDER candidate satisfying the rules above. " +
            "If your code was rejected for a placeholder (Excerpt), you MUST provide the REAL implementation instead of comments. " +
            "Do not regenerate the global plan or mutate a sibling task.",
        });
        onProgress({
          type: "info",
          message: `활성 작업 복구 ${attempt}/${maxRepairsPerTask}: ${active.filePath}`,
          agentRole: "planner",
        });
        syncPlan();
        return true;
      };

      const findPendingWireTask = () =>
        plan.tasks.find(
          (t) =>
            (t.status === "pending" || t.status === "in-progress") &&
            t.filePath &&
            /(^|\/)(main|index|App)\.(tsx?|jsx?)$/i.test(t.filePath)
        );

      // Phase 5: seed run state from a prior checkpoint on 이어하기 / continue so
      // already-created files are not recreated and the phase resumes at wire/verify.
      if (priorCp && resumeLike) {
        for (const cf of priorCp.changedFiles || []) {
          const rel = cf.replace(/\\/g, "/");
          if (!changedFiles.some((p) => p.replace(/\\/g, "/") === rel)) {
            changedFiles.push(cf);
          }
        }
        for (const pt of priorCp.pendingTasks || []) {
          const match = plan.tasks.find(
            (t) =>
              t.id === pt.id ||
              (!!t.filePath &&
                !!pt.filePath &&
                normPath(t.filePath) === normPath(pt.filePath))
          );
          if (match && (pt.status === "done" || pt.status === "pending")) {
            match.status = pt.status as TaskItem["status"];
            if (pt.status === "done") completedTaskIds.add(match.id);
          }
        }
        // If the create-target already exists on disk with substantial content,
        // mark its task done so the pipeline advances to wiring instead of recreating.
        const seededCreatePath = findPendingCreatePath(plan);
        if (seededCreatePath) {
          try {
            const abs = PathResolver.resolvePath(
              seededCreatePath,
              context.projectRoot
            );
            const body = await FileSystemService.readFile(abs);
            if (body && body.trim().length > 200) {
              const ct = plan.tasks.find(
                (t) => t.filePath && normPath(t.filePath) === seededCreatePath
              );
              if (ct) {
                ct.status = "done";
                completedTaskIds.add(ct.id);
                if (
                  !changedFiles.some(
                    (p) => normPath(toRelPath(p)) === seededCreatePath
                  )
                ) {
                  changedFiles.push(seededCreatePath);
                }
              }
            }
          } catch {
            /* create target not written yet — leave pending */
          }
        }
        implementPhase = derivePhase(plan, changedFiles, toRelPath);
        syncPlan();
      }

      telemetry.transition("executing");
      while (this.isRunning) {
        telemetry.transition("executing");
        
        const usedTokens = telemetry.getCompletionTokens();
        // Warn if soft budget is approached, but keep extending if possible.
        // We will terminate once we hit the hard limit maxCompletionTokens.
        if (usedTokens > limits.maxCompletionTokens * 0.95) {
          exitForInfiniteLoop(`할당된 토큰 예산(${limits.maxCompletionTokens})을 초과하여 실행을 중단합니다.`);
          break;
        }
        loopCount++;
        implementPhase = derivePhase(plan, changedFiles, toRelPath);
        noteProgressOrStagnation();
        if (stagnantTurns >= maxStagnantTurns && loopCount > 12) {
          if (
            triage.intent === "implement" &&
            repairActiveTask(
              `No quality-accepted progress for ${stagnantTurns} turns.`
            )
          ) {
            continue;
          }
          const exhausted = findActiveTask(plan, implementPhase);
          exitForInfiniteLoop(
            exhausted
              ? `활성 작업 "${exhausted.filePath || exhausted.title}"의 복구 예산을 소진했습니다. ` +
                  "미완성 candidate는 저장하지 않았습니다."
              : `파일/플랜 상태가 ${maxStagnantTurns}턴 동안 변하지 않아 무한루프로 판단하고 중단했습니다.`
          );
          break;
        }
        if (tier === "slm" && conversationHistory.length > 6) {
          const recentExchange = conversationHistory.slice(-2);
          conversationHistory.splice(
            0,
            conversationHistory.length,
            {
              role: "user",
              content:
                `[SLM ACTIVE CHECKPOINT]\n${getCompactAnchor()}\n\n` +
                activeTaskInstruction(plan, implementPhase, qualityTier) +
                `\nOPEN_ERRORS: ${openErrors.slice(-2).join(" | ") || "(none)"}`,
            },
            ...recentExchange
          );
        }
        onProgress({
          type: "info",
          message: AgentNarrator.phase(
            "coding",
            plan.tasks.find((t) => t.status === "pending" || t.status === "in-progress")
              ?.title
              ? `진행: ${
                  plan.tasks.find(
                    (t) => t.status === "pending" || t.status === "in-progress"
                  )!.title
                }`
              : undefined
          ),
          agentRole: "coder",
        });

        let systemPromptFull = systemPrompt;
        systemPromptFull += `\n\n[CORE OBJECTIVE ANCHOR]\nUser Request: ${processedRequest}`;
        systemPromptFull += `\nNormalized Goal: ${triage.user_goal || processedRequest}`;
        systemPromptFull += `\nIntent: ${triage.intent} | Complexity: ${triage.complexity}`;
        systemPromptFull += `\nTargets: ${(triage.target_files || []).join(", ") || "(none)"}`;
        if (triage.intent === "implement") {
          systemPromptFull += `\n\n[ACTIVE EXECUTION CONTRACT]\n${activeTaskInstruction(
            plan,
            implementPhase,
            qualityTier
          )}`;
          systemPromptFull += `\nPHASE: ${implementPhase}`;
          systemPromptFull += `\nCURRENT_FILE: ${findPendingCreatePath(plan) || "(done)"}`;
          systemPromptFull += `\nWIRE_PATH: ${findWirePath(plan)}`;
          systemPromptFull += `\nLOCKED_PATHS: ${lockedPaths(plan).join(", ")}`;
        }
        if (triage.constraints.length) {
          systemPromptFull += `\nConstraints: ${triage.constraints.join("; ")}`;
        }
        const dialogueBlock = DialogueMemory.formatForPrompt();
        if (dialogueBlock) systemPromptFull += `\n\n${dialogueBlock}`;
        const sessionSummary = SessionManager.generateSessionSummaryPrompt();
        if (sessionSummary) systemPromptFull += `\n\n${sessionSummary}`;
        systemPromptFull += `\n\n[SESSION STATE JSON]\n${JSON.stringify({
          completed_tasks: [...completedTaskIds],
          changed_files: changedFiles.slice(-20),
          open_errors: openErrors.slice(-5),
          constraints: triage.constraints,
          user_goal: triage.user_goal || request,
          tasks: plan.tasks.map((t) => ({ id: t.id, title: t.title, status: t.status })),
        })}`;

        let responseText = "";
        const baseAccumulatedThinking = accumulatedThinking;
        let nativeToolCalls: Array<{ name: string; arguments: Record<string, string> }> = [];
        const modelStartedAt = Date.now();
        const responseUiParser = new StreamingParser();
        const incrementalToolPreview = new IncrementalToolPreview();
        let streamedVisibleText = "";
        let streamedThinking = "";
        let lastTextPreviewAt = 0;
        let lastNativePreviewAt = 0;
        const latestNativeDeltas = new Map<number, ToolCallStreamDelta>();
        const streamedFileContent = new Map<string, string>();
        const streamedEditTools = new Map<string, ParsedToolCall>();
        const streamedEditOriginals = new Map<string, string>();
        const streamedEditLoads = new Map<string, Promise<string | null>>();
        const emitStreamingFilePreview = async (
          streamingTool: ParsedToolCall | null
        ): Promise<void> => {
          if (
            !onFileEditStream ||
            !streamingTool ||
            !(
              streamingTool.name === "write_file" ||
              streamingTool.name === "edit_file" ||
              streamingTool.name === "replace_lines" ||
              streamingTool.name === "create_file"
            )
          ) {
            return;
          }

          let targetFile =
            streamingTool.arguments["TargetFile"] ||
            streamingTool.arguments["path"] ||
            streamingTool.arguments["filepath"];
          if (!targetFile) return;
          try {
            targetFile = PathResolver.resolvePath(
              targetFile,
              context.projectRoot
            ).replace(/\\/g, "/");
          } catch {
            return;
          }

          let codeContent: string | undefined;
          if (
            streamingTool.name === "edit_file" ||
            streamingTool.name === "replace_lines"
          ) {
            streamedEditTools.set(targetFile, streamingTool);
            const searchString =
              streamingTool.arguments["search_string"] ||
              streamingTool.arguments["old_string"];
            const replaceString =
              streamingTool.arguments["replace_string"] ||
              streamingTool.arguments["new_string"];
            if (searchString && replaceString !== undefined) {
              const originalContent =
                Workspace.getTab(targetFile)?.content ||
                streamedEditOriginals.get(targetFile) ||
                "";
              if (originalContent) {
                codeContent = PatchEngine.robustReplace(
                  originalContent,
                  searchString,
                  replaceString
                );
              } else if (!streamedEditLoads.has(targetFile)) {
                const load = FileSystemService.readFile(targetFile)
                  .then((loaded) => {
                  streamedEditOriginals.set(targetFile, loaded);
                  const latest = streamedEditTools.get(targetFile);
                  if (latest) emitStreamingFilePreview(latest).catch(() => {});
                  return loaded;
                  })
                  .catch(() => null);
                streamedEditLoads.set(targetFile, load);
              }
            }
          } else {
            codeContent =
              streamingTool.arguments["CodeContent"] ||
              streamingTool.arguments["content"] ||
              streamingTool.arguments["new_content"];
          }

          if (
            codeContent === undefined ||
            streamedFileContent.get(targetFile) === codeContent
          ) {
            return;
          }
          streamedFileContent.set(targetFile, codeContent);
          await onFileEditStream(targetFile, codeContent, false);
        };
        const flushTextStreamPreview = async (): Promise<void> => {
          if (streamedThinking) {
            onThinkUpdate(
              baseAccumulatedThinking +
                (baseAccumulatedThinking ? "\n\n---\n\n" : "") +
                streamedThinking
            );
          }
          if (streamedVisibleText) {
            onResponseUpdate(sanitizeVisibleAgentText(streamedVisibleText));
          }
          await emitStreamingFilePreview(incrementalToolPreview.parse());
        };
        const flushNativeStreamPreviews = async (): Promise<void> => {
          for (const delta of latestNativeDeltas.values()) {
            await emitStreamingFilePreview(
              ResponseParser.parseStreamingToolArguments(
                delta.name,
                delta.argumentsText
              )
            );
          }
        };
        const boundedConversation = compactConversationHistory(
          conversationHistory,
          Math.max(
            0,
            executionPolicy.contextBudgetChars - systemPromptFull.length
          )
        );
        const promptTokens = estimateTelemetryTokens(
          systemPromptFull +
            boundedConversation.map((message) => message.content).join("\n")
        );

        try {
          const streamResult = await LLMProviderService.chatWithHistoryStream(
            boundedConversation,
            async (chunk: string) => {
              responseText += chunk;
              incrementalToolPreview.push(chunk);
              const parsedUi = responseUiParser.push(chunk);
              streamedVisibleText += parsedUi.text;
              streamedThinking = parsedUi.think;
              const now = performance.now();
              if (
                now - lastTextPreviewAt >=
                incrementalToolPreview.recommendedIntervalMs()
              ) {
                lastTextPreviewAt = now;
                await flushTextStreamPreview();
              }
            },
            systemPromptFull,
            model,
            abortSignal,
            {
              profile: openErrors.length > 0 ? "repair" : "coder",
              maxTokens:
                openErrors.length > 0
                  ? 4096
                  : implementPhase === "create"
                    ? 8192
                    : 4096,
              // Genesis/SLM: JSON protocol in prompt — skip OpenAI tools schema
              enableNativeTools:
                tier === "full" &&
                LLMProviderService.getConfig().providerType !== "genesis",
              onToolCallDelta: async (delta) => {
                latestNativeDeltas.set(delta.index, delta);
                const now = performance.now();
                if (now - lastNativePreviewAt >= 32) {
                  lastNativePreviewAt = now;
                  await flushNativeStreamPreviews();
                }
              },
            }
          );
          flushTextStreamPreview();
          flushNativeStreamPreviews();
          const streamMeta =
            streamResult && typeof streamResult === "object"
              ? (streamResult as ChatStreamResult)
              : null;
          telemetry.recordModelCall({
            stage: "agent_loop",
            startedAt: modelStartedAt,
            promptTokens,
            completionTokens: estimateTelemetryTokens(
              streamMeta?.text || responseText
            ),
            ttftClientMs: streamMeta?.ttftMs,
            tps: streamMeta?.tps,
            chunkCount: streamMeta?.chunkCount,
            finishReason: streamMeta?.finishReason,
            success: true,
          });
          if (streamResult && typeof streamResult === "object") {
            const sr = streamResult as ChatStreamResult;
            if (sr.toolCalls?.length) nativeToolCalls = sr.toolCalls;
            if (sr.text) responseText = sr.text;
            const heuristicTrunc =
              !sr.truncated &&
              ((/<(?:tool_call|arg)\b/i.test(responseText) &&
                !/<\/tool_call>/i.test(responseText)) ||
                (/"name"\s*:\s*"(?:write_file|edit_file|create_file)"/i.test(
                  responseText
                ) &&
                  !/"content"\s*:\s*".{20,}?"\s*[,}]/s.test(responseText.slice(-800))));
            if (
              (sr.truncated || heuristicTrunc) &&
              truncationContinueCount < maxTruncationContinues
            ) {
              truncationContinueCount++;
              onProgress({
                type: "info",
                message: `응답이 토큰 한도로 잘렸습니다. 이어서 작성합니다 (${truncationContinueCount}/${maxTruncationContinues})…`,
                agentRole: "coder",
              });
              conversationHistory.push({ role: "assistant", content: responseText });
              conversationHistory.push({
                role: "user",
                content:
                  "Your previous response was truncated (finish_reason=length or incomplete tool call). " +
                  "CONTINUE from where you left off. If a write_file/edit_file/tool call was incomplete, " +
                  "re-emit the COMPLETE tool call with FULL content. Do not apologize — finish the implementation.",
              });
              continue;
            }
          }
          // NOTE: do NOT clear the live file-edit preview here. The actual
          // write_file/edit_file tool call (parsed below) hasn't executed yet —
          // it may still be waiting on HITL approval or disk I/O — so clearing
          // now would revert the editor to the OLD content and make the
          // just-typed code flash and disappear before the real write lands.
          // The preview is cleared once tool execution for this turn actually
          // finishes (see below), or immediately in branches that skip execution.
          consecutiveConnFailures = 0;
        } catch (llmErr: any) {
          telemetry.recordModelCall({
            stage: "agent_loop",
            startedAt: modelStartedAt,
            promptTokens,
            completionTokens: estimateTelemetryTokens(responseText),
            success: false,
            error: llmErr,
          });
          if (onFileEditStream) {
            await discardFilePreview(undefined, context.projectRoot, onFileEditStream);
          }
          if (!isThisRunActive()) {
            onProgress({ type: "info", message: AgentNarrator.phase("abort"), agentRole: "coder" });
            break;
          }
          const rawMsg = llmErr.message || String(llmErr);
          const isConn =
            /연결 실패|error sending request|failed to fetch|ECONNRESET|ETIMEDOUT|timed out|timeout|network|tunnel|AbortError|stream stalled/i.test(
              rawMsg
            );
          const isPathJunk =
            /os error 123|유효하지 않은 경로|특수문자/i.test(rawMsg);
          if (isPathJunk) {
            onProgress({
              type: "info",
              message:
                "경로에 잘못된 문자가 섞여 미리보기를 건너뛰고 계속합니다. path는 src/... 형태만 사용하세요.",
              agentRole: "coder",
            });
            conversationHistory.push({
              role: "user",
              content:
                `PATH_SANITIZE: A tool path contained invalid Windows characters (< > : " | ? * ) or XML markup. ` +
                `Retry with a clean relative path like src/features/.../file.ts — no angle brackets or quotes inside path.`,
            });
            continue;
          }
          if (isConn && consecutiveConnFailures < maxConnRetries) {
            consecutiveConnFailures++;
            loopCount = Math.max(0, loopCount - 1);
            onProgress({
              type: "info",
              message: `연결이 불안정하여 재시도합니다… (${consecutiveConnFailures}/${maxConnRetries})`,
              agentRole: "coder",
            });
            await abortAwareDelay(
              Math.min(20000, 2000 * 2 ** (consecutiveConnFailures - 1)),
              abortSignal
            );
            continue;
          }
          const displayMsg = rawMsg.startsWith("LLM 호출 오류:")
            ? rawMsg
            : `LLM 호출 오류: ${rawMsg}`;
          const hint = isConn
            ? LLMProviderService.getConfig().providerType === "genesis"
              ? "\nColab/ngrok 연결 상태와 터널 실행 여부를 확인해 주세요."
              : "\nBase URL / API 키 / 모델명과 네트워크 연결을 확인해 주세요."
            : "";
          onProgress({
            type: "error",
            message: displayMsg + hint,
            agentRole: "coder",
            recoverable: isConn,
            changedFiles: [...changedFiles],
          });
          break;
        }

        const finalExtract = ResponseParser.extractReasoningAndContent(responseText);
        if (finalExtract.reasoning) {
          accumulatedThinking +=
            (accumulatedThinking ? "\n\n---\n\n" : "") + finalExtract.reasoning;
        }

        // Surface model's one-line status note (Cursor-style mid-run commentary)
        const narration = AgentNarrator.extractNarration(finalExtract.content || "");
        if (narration) {
          onProgress({
            type: "info",
            message: narration,
            agentRole: "coder",
          });
          // Keep the live reply as the short note while tools run
          if (!(finalExtract.content || "").includes("<done>")) {
            onResponseUpdate(narration);
          }
        }

        const doneMessage = ResponseParser.parseDoneMessage(responseText);
        let toolCalls = ResponseParser.resolveToolCalls(
          nativeToolCalls,
          responseText,
          new Set(toolNames)
        );

        if (toolCalls.length > 0) {
          await flushTextStreamPreview();
          await flushNativeStreamPreviews();
        }

        // No tool call will execute this turn (done / nudge-retry branches below) ?
        // safe to clear the live file-edit preview now instead of leaving it stuck.
        if (toolCalls.length === 0) {
          if (onFileEditStream) {
            await discardFilePreview(undefined, context.projectRoot, onFileEditStream);
          }
        }

        if (toolCalls.length === 0 && (doneMessage || responseText.includes("<done>"))) {
          // C6: edit/implement/debug with zero mutations must not succeed on bare <done>
          const mutationIntents = new Set(["edit", "implement", "debug", "refactor"]);
          const claimsNoChange = /변경\s*없음|no\s*changes?|nothing\s*to\s*(change|do)/i.test(
            doneMessage || ""
          );
          const verifiedNoOp =
            claimsNoChange &&
            triage.intent !== "implement" &&
            triage.intent !== "refactor" &&
            openErrors.length === 0 &&
            SessionManager.getActions().some(
              (action) => action.toolName === "read_file" && action.success
            );
          if (
            mutationIntents.has(triage.intent) &&
            changedFiles.length === 0 &&
            !verifiedNoOp
          ) {
            consecutiveNoToolCount++;
            onProgress({
              type: "info",
              message:
                "파일 변경 없이 완료할 수 없습니다. 도구로 요청을 수행하거나 실제 확인 근거를 제시하세요.",
              agentRole: "coder",
            });
            if (consecutiveNoToolCount >= maxNoToolRetries) {
              exitForInfiniteLoop(
                "도구 호출 없이 응답만 반복되어 무한루프로 판단하고 중단했습니다."
              );
              break;
            }
            conversationHistory.push({ role: "assistant", content: responseText });
            conversationHistory.push({
              role: "user",
              content:
                `You output <done> but made ZERO file mutations for intent=${triage.intent}. ` +
                `Use tools to implement the change, or provide verified no-op evidence after reading the target.` +
                (tier === "slm" ? "\n" + PromptManager.getJsonToolNudgeExample(triage.intent, collectNudgePaths()) : ""),
            });
            continue;
          }

          // Scoped TypeScript diagnostics hard gate (implement/edit/debug, non-spike)
          if (
            (triage.intent === "implement" ||
              triage.intent === "edit" ||
              triage.intent === "debug") &&
            qualityTier !== "spike" &&
            changedFiles.length > 0 &&
            maxScopedDiagNudges > 0
          ) {
            const { assertScopedDiagnosticsClean } = await import(
              "../diagnostics"
            );
            const gate = await assertScopedDiagnosticsClean(
              context.projectRoot,
              [...new Set(changedFiles.map(toRelPath))],
              { tier: qualityTier }
            );
            if (!gate.pass) {
              if (scopedDiagNudgeCount < maxScopedDiagNudges) {
                scopedDiagNudgeCount++;
                telemetry.incrementDiagnosticsRetries();
                for (let i = openErrors.length - 1; i >= 0; i--) {
                  if (openErrors[i].startsWith("scoped_diag:")) {
                    openErrors.splice(i, 1);
                  }
                }
                openErrors.push(
                  `scoped_diag:${gate.report.scopedErrorCount}:${gate.agentMessage.slice(0, 400)}`
                );
                onProgress({
                  type: "info",
                  message: `${gate.summary} (${scopedDiagNudgeCount}/${maxScopedDiagNudges})`,
                  agentRole: "verifier",
                });
                conversationHistory.push({
                  role: "assistant",
                  content: responseText,
                });
                conversationHistory.push({
                  role: "user",
                  content:
                    `SCOPED_DIAGNOSTICS_REJECTED: <done> blocked until scoped TypeScript errors are fixed.\n` +
                    gate.agentMessage +
                    `\nREQUIRED_PATHS: ${[...new Set(changedFiles.map(toRelPath))].slice(-12).join(", ")}` +
                    (tier === "slm"
                      ? "\n" +
                        PromptManager.getJsonToolNudgeExample(
                          triage.intent,
                          collectNudgePaths()
                        )
                      : ""),
                });
                continue;
              }
              exitForInfiniteLoop(
                `[DIAG] Scoped typecheck still failing after ${maxScopedDiagNudges} attempts — ` +
                  `${gate.report.scopedErrorCount} error(s). ` +
                  gate.summary
              );
              break;
            }
            for (let i = openErrors.length - 1; i >= 0; i--) {
              if (openErrors[i].startsWith("scoped_diag:")) {
                openErrors.splice(i, 1);
              }
            }
            lastScopedDiagnosticsClean = true;
            onProgress({
              type: "info",
              message: gate.summary,
              agentRole: "verifier",
            });
          }

          // Unified Quality Coordinator Gate
          // Replaces the fragmented A->B->C and stub/wiring nudges with a single repair cycle.
          if (
            changedFiles.length > 0 &&
            (triage.intent === "implement" ||
              triage.intent === "edit" ||
              triage.intent === "refactor" ||
              triage.intent === "debug")
          ) {
            const { QualityCoordinator } = await import("./qualityCoordinator");
            const report = await QualityCoordinator.buildReport(
              plan,
              changedFiles,
              context.projectRoot,
              qualityTier,
              Planner.detectStack(),
              {
                doneMessage: doneMessage || undefined,
                intent: triage.intent,
                userGoal: triage.user_goal || request,
              }
            );

            if (!report.pass) {
              if (qualityTier === "spike" || qualityTier === "product") {
                onProgress({
                  type: "info",
                  message: `품질/구현 조건 미달 (경고): ${qualityTier} 등급이므로 통과 처리합니다. 잔여 이슈: ${report.issues.length}개`,
                  agentRole: "verifier",
                });
                report.pass = true;
              }
            }

            if (!report.pass) {
              const { RecoveryCoordinator } = await import("./recoveryCoordinator");
              for (const issue of report.issues) {
                RecoveryCoordinator.registerIssue(issue.path, issue.code, context.projectRoot);
                RecoveryCoordinator.requireRead(issue.path, issue.code, context.projectRoot);
              }

              if (completenessNudgeCount < maxCompletenessNudges) {
                completenessNudgeCount++;
                const issuesList = report.issues.map(i => `- [${i.stage.toUpperCase()}] ${i.path}: ${i.message}`).join("\n");
                
                onProgress({
                  type: "info",
                  message: `품질/구현 조건 미달 — 통합 수리 모드 (${completenessNudgeCount}/${maxCompletenessNudges})`,
                  agentRole: "verifier",
                });
                
                conversationHistory.push({ role: "assistant", content: responseText });
                conversationHistory.push({
                  role: "user",
                  content:
                    `REJECTED <done>: Unified Quality Verification Failed.\n\n` +
                    `${issuesList}\n\n` +
                    `Fix ALL listed issues in a single repair pass before outputting <done>. ` +
                    (tier === "slm" ? "\n" + PromptManager.getJsonToolNudgeExample(triage.intent, report.issues.map(i => i.path)) : ""),
                });
                continue;
              } else {
                exitForInfiniteLoop(`통합 수리 한계(${maxCompletenessNudges}회)를 초과했습니다. 잔여 이슈: ${report.issues.length}개`);
                break;
              }
            } else {
              onProgress({
                type: "info",
                message: "통합 품질 검증 통과 (정적 Contract 완료)",
                agentRole: "verifier",
              });
              for (const task of plan.tasks) {
                if (
                  task.role === "verify" &&
                  (task.status === "pending" || task.status === "in-progress")
                ) {
                  task.status = "done";
                  completedTaskIds.add(task.id);
                }
              }
              syncPlan();
              const { RecoveryCoordinator } = await import("./recoveryCoordinator");
              RecoveryCoordinator.resolveIssues(context.projectRoot);
            }
          }

          telemetry.transition("verifying");
          onProgress({
            type: "info",
            message: AgentNarrator.phase("verify"),
            agentRole: "verifier",
          });

          let buildSuccess = true;
          let buildLog = "";
          try {
            let buildCommand = "";
            let testCommand = "";
            let typecheckCommand = "";
            try {
              const packageJsonStr = await FileSystemService.readFile(
                PathResolver.resolvePath("package.json", context.projectRoot)
              );
              const packageJson = JSON.parse(packageJsonStr);
              if (packageJson.scripts?.build) buildCommand = "npm run build";
              if (packageJson.scripts?.test) {
                testCommand = packageJson.scripts.test.includes("vitest")
                  ? "npx vitest run"
                  : "npm test";
              }
              if (
                !lastScopedDiagnosticsClean &&
                (packageJson.devDependencies?.typescript ||
                  packageJson.dependencies?.typescript)
              ) {
                typecheckCommand = "npx tsc --noEmit";
              }
              if (packageJson.devDependencies?.eslint || packageJson.dependencies?.eslint) {
                if (!typecheckCommand) typecheckCommand = "npx eslint . --max-warnings 0";
              }
            } catch {}
            if (!buildCommand && !testCommand) {
              try {
                await FileSystemService.readFile(
                  PathResolver.resolvePath("Cargo.toml", context.projectRoot)
                );
                buildCommand = "cargo build";
                testCommand = "cargo test";
              } catch {}
            }
            if (!buildCommand && !testCommand && !typecheckCommand) {
              try {
                await FileSystemService.readFile(
                  PathResolver.resolvePath("pyproject.toml", context.projectRoot)
                );
                testCommand = "python -m pytest -x -q";
              } catch {
                try {
                  await FileSystemService.readFile(
                    PathResolver.resolvePath("requirements.txt", context.projectRoot)
                  );
                  testCommand = "python -m pytest -x -q";
                } catch {}
              }
            }

            const extractErrorCards = (log: string): string => {
              const lines = log.split("\n");
              const cards = lines.filter((l) =>
                /error TS\d+|error:|\.tsx?:\d+|FAILED|Error:|Cannot find/i.test(l)
              );
              const picked = (cards.length ? cards : lines.slice(-30)).slice(0, 40);
              return picked.join("\n").slice(0, 2000);
            };

            // Safe verifier profile: only fixed allowlisted commands (never raw package.json script bodies)
            const SAFE_VERIFIER = new Set([
              "npx tsc --noEmit",
              "npx eslint . --max-warnings 0",
              "npx vitest run",
              "npm run build",
              "npm test",
              "cargo build",
              "cargo test",
              "python -m pytest -x -q",
            ]);
            const runVerifierCmd = async (cmd: string) => {
              if (!SAFE_VERIFIER.has(cmd)) {
                return {
                  success: false,
                  output: "",
                  error: `Verifier blocked non-allowlisted command: ${cmd}`,
                };
              }
              return executeObservedTool(
                "terminal_run",
                { command: cmd },
                context.projectRoot
              );
            };

            if ((buildCommand || testCommand || typecheckCommand) && selfHealingAttempts <= 3) {
              if (typecheckCommand) {
                onProgress({
                  type: "info",
                  message: AgentNarrator.phase("verify", "타입 검사"),
                  agentRole: "verifier",
                });
                const tcRes = await runVerifierCmd(typecheckCommand);
                buildLog =
                  (tcRes.output || "") + (tcRes.error ? "\n" + tcRes.error : "");
                if (!tcRes.success) buildSuccess = false;
              }
              if (buildCommand && buildSuccess) {
                onProgress({
                  type: "info",
                  message: AgentNarrator.phase("verify", "프로젝트 빌드"),
                  agentRole: "verifier",
                });
                const buildRes = await runVerifierCmd(buildCommand);
                buildLog =
                  (buildRes.output || "") + (buildRes.error ? "\n" + buildRes.error : "");
                if (!buildRes.success) buildSuccess = false;
              }
              if (testCommand && buildSuccess) {
                onProgress({
                  type: "info",
                  message: AgentNarrator.phase("verify", "테스트 실행"),
                  agentRole: "verifier",
                });
                const testRes = await runVerifierCmd(testCommand);
                buildLog =
                  (testRes.output || "") + (testRes.error ? "\n" + testRes.error : "");
                if (!testRes.success) buildSuccess = false;
              }

              if (!buildSuccess) {
                if (qualityTier === "elite") {
                  if (selfHealingAttempts < 3) {
                    selfHealingAttempts++;
                    const cards = extractErrorCards(buildLog);
                    openErrors.push(cards.slice(0, 500));
                    
                    const { RecoveryCoordinator } = await import("./recoveryCoordinator");
                    for (const f of changedFiles) {
                      RecoveryCoordinator.registerIssue(f, "BUILD_ERROR", context.projectRoot);
                      RecoveryCoordinator.requireRead(f, "BUILD_ERROR", context.projectRoot);
                    }

                    onProgress({
                      type: "info",
                      message: AgentNarrator.phase(
                        "verify",
                        `[ELITE] 검증 실패 — 수정 재시도 ${selfHealingAttempts}/3`
                      ),
                      agentRole: "verifier",
                    });
                    conversationHistory.push({ role: "assistant", content: responseText });
                    conversationHistory.push({
                      role: "user",
                      content:
                        `ELITE_VERIFICATION_FAILED: Build/Test failed. Fix with tools using these error cards:\n${cards}\n` +
                        (tier === "slm" ? PromptManager.getJsonToolNudgeExample(triage.intent, collectNudgePaths()) : "") +
                        `\nDo NOT output <done> until tests pass.`,
                    });
                    continue;
                  } else {
                    const isMissingPytest = /pytest:.*not found|no module named pytest|pytest.*is not recognized/i.test(buildLog);
                    if (isMissingPytest) {
                       exitForInfiniteLoop(`[BUILD_ERROR] pytest 패키지가 설치되지 않았거나 경로(PATH)에 없습니다. 터미널 명령을 통해 설치 후 이어하기를 진행해주세요.`);
                       break;
                    }
                    exitForInfiniteLoop(`[ELITE] 검증 한계(3회) 초과. 수리 루프 진입 불가.`);
                    break;
                  }
                } else {
                  // Product or spike: Warning only, proceed to finish
                  onProgress({
                    type: "info",
                    message: `검증 실패 발생 (경고): ${qualityTier} 등급이므로 통과 처리합니다.`,
                    agentRole: "verifier",
                  });
                  buildSuccess = true; // Force success to proceed
                }
              }
            }
          } catch (verifyErr) {
            console.warn("[Verifier] skipped:", verifyErr);
            buildSuccess = false;
          }

          if (!buildSuccess) {
            openErrors.push(buildLog.slice(0, 500));
            onProgress({
              type: "error",
              message:
                (doneMessage ? doneMessage + "\n" : "") +
                "검증에 실패했습니다.",
              agentRole: "verifier",
              changedFiles: [...changedFiles],
            });
            break;
          }

          // Leave unfinished plan tasks as-is (do not auto-mark done and hide incomplete work).
          for (const t of plan.tasks) {
            if (
              (t.status === "pending" || t.status === "in-progress") &&
              t.filePath &&
              changedFiles.some(
                (path) =>
                  canonicalPlanPath(toRelPath(path)) ===
                  canonicalPlanPath(t.filePath!)
              )
            ) {
              t.status = "done";
              completedTaskIds.add(t.id);
            }
          }
          syncPlan();
          DialogueMemory.recordAssistantOutcome({
            summary: doneMessage || "작업 완료",
            changedFiles,
          });
          if (persistRunState) {
            await PersistentAgentMemory.clearCheckpoint(
              context.projectRoot,
              options?.chatId
            );
            await PersistentAgentMemory.saveDialogue(
              context.projectRoot,
              options?.chatId
            );
          }
          onProgress({
            type: "done",
            message:
              doneMessage ||
              AgentNarrator.phase(
                "done",
                changedFiles.length
                  ? `${changedFiles.length}개 파일을 수정했습니다.`
                  : undefined
              ),
            agentRole: "verifier",
            changedFiles: [...changedFiles],
          });
          runCompletedCleanly = true;
          break;
        }

        if (toolCalls.length === 0) {
          const malformedToolXml = ResponseParser.hasAnyToolCallXml(responseText);
          // Malformed XML still attempted a tool — do not count toward "no tool" infinite loop.
          if (!malformedToolXml) {
            consecutiveNoToolCount++;
          }
          if (malformedToolXml) {
            conversationHistory.push({ role: "assistant", content: responseText });
            conversationHistory.push({
              role: "user",
              content:
                tier === "slm"
                  ? PromptManager.getJsonToolNudgeExample(triage.intent, collectNudgePaths())
                  : "Your <tool_call> XML was malformed. Re-emit complete tool calls.",
            });
            continue;
          }
          if (consecutiveNoToolCount >= maxNoToolRetries) {
            exitForInfiniteLoop(
              "도구 호출 없이 응답만 반복되어 무한루프로 판단하고 중단했습니다."
            );
            break;
          }
          conversationHistory.push({ role: "assistant", content: responseText });
          conversationHistory.push({
            role: "user",
            content:
              tier === "slm"
                ? PromptManager.getJsonToolNudgeExample(triage.intent, collectNudgePaths())
                : "No tool calls and no completion. Use tools to implement, or output <done>Summary</done>.",
          });
          continue;
        }

        consecutiveNoToolCount = 0;
        let needsContextUpdate = false;
        let toolResultsXml = "";

        const parallelCalls = toolCalls.filter((c) =>
          AIAgent.PARALLEL_SAFE_TOOLS.has(c.name)
        );
        const serialCalls = toolCalls.filter(
          (c) => !AIAgent.PARALLEL_SAFE_TOOLS.has(c.name)
        );

        const executeOne = async (callRaw: {
          name: string;
          arguments: Record<string, string>;
        }) => {
          if (!isThisRunActive()) return;
          const toolStartedAt = Date.now();
          const call = {
            name: callRaw.name,
            arguments: normalizeToolArgs(callRaw.name, callRaw.arguments, context.projectRoot),
          };

          let resultOutput = "";
          let success = false;
          let executionError = "";
          const mutationOutcome = {
            persisted: false,
            qualityAccepted: false,
            advancesPlan: false,
            issues: [] as string[],
          };

          // Root-equivalent path (e.g. ".") must not proceed as a mutate target
          if (
            call.arguments.__invalid_root_path === "true" &&
            AIAgent.PATH_REQUIRED_TOOLS.has(call.name)
          ) {
            delete call.arguments.__invalid_root_path;
            call.arguments.path = "";
          }

          // Plan-contract phase gate (replaces H12–H16 path/wire guard stack)
          if (
            !executionError &&
            (AIAgent.PATH_REQUIRED_TOOLS.has(call.name) ||
              call.name === "write_file" ||
              call.name === "create_file" ||
              call.name === "edit_file" ||
              call.name === "replace_lines" ||
              call.name === "patch_file" ||
              call.name === "insert_lines")
          ) {
            const rawPath = call.arguments.path || "";
            if (rawPath) {
              const { RecoveryCoordinator } = await import("./recoveryCoordinator");
              if (!RecoveryCoordinator.checkRepairAllowed(rawPath, context.projectRoot)) {
                executionError = `[FRESH_READ_REQUIRED] This file failed verification. You MUST use read_file on "${rawPath}" to read its current state before mutating it.`;
              }
            }
            
            let fileExists = false;
            if (rawPath && !isEmptyToolPath(rawPath) && context.projectRoot) {
              try {
                await FileSystemService.readFile(
                  PathResolver.resolvePath(rawPath, context.projectRoot)
                );
                fileExists = true;
              } catch {
                fileExists = false;
              }
            }
            const gate = gateToolCall({
              phase: implementPhase,
              intent: triage.intent,
              toolName: call.name,
              path: rawPath,
              plan,
              changedFiles,
              toRel: toRelPath,
              allowOverwritePaths,
              fileExists,
            });
            if (!gate.ok && gate.error) {
              executionError = gate.error;
            } else if (
              !executionError &&
              triage.intent === "implement" &&
              AIAgent.PATH_REQUIRED_TOOLS.has(call.name) &&
              isEmptyToolPath(call.arguments.path)
            ) {
              const candidates = collectNudgePaths();
              const list =
                candidates.length > 0
                  ? candidates.join(", ")
                  : lockedPaths(plan).join(", ") || "src/...";
              executionError = `[PATH_REQUIRED] Tool path argument is empty. Use one of: ${list}`;
            }
          }

          // Hard guards: identical explore calls; mutate tools allow limited path-retries
          const fp = fingerprintToolCall(call.name, call.arguments);
          const fpCount = toolCallFingerprints.get(fp) || 0;
          const isMutateFp =
            call.name === "write_file" ||
            call.name === "edit_file" ||
            call.name === "replace_lines" ||
            call.name === "patch_file" ||
            call.name === "insert_lines";
          const isEmptyPathFail = /\[PATH_REQUIRED\]|경로가 비어/.test(
            executionError
          );
          // read_file needs >1: after create/edit the model often re-reads before the next patch.
          const isReadFp = call.name === "read_file";
          const isTerminalFp = call.name === "terminal_run" || call.name === "run_command";
          const isExploreFp = EXPLORE_TOOLS.has(call.name);
          const fpLimit = isEmptyPathFail ? 1 : isMutateFp ? 4 : isReadFp ? 4 : isTerminalFp ? 10 : isExploreFp ? 3 : 1;
          if (!executionError && fpCount >= fpLimit) {
            const samePath =
              call.arguments.path || call.arguments.TargetFile || call.arguments.filepath || "";
            // H11: fingerprint-blocked read_file → serve disk/tab content once instead of
            // error-looping forever (post-fix logs: main.tsx read fpCount 4→18).
            if (isReadFp && samePath && context.projectRoot) {
              try {
                const resolved = PathResolver.resolvePath(
                  samePath,
                  context.projectRoot
                );
                const tab = Workspace.getTab(resolved);
                const body =
                  tab?.content ??
                  (await FileSystemService.readFile(resolved));
                const lines = body.split("\n");
                const numbered = lines
                  .slice(0, 200)
                  .map((l, i) => `${i + 1} | ${l}`)
                  .join("\n");
                const cachedOut =
                  `[READ_CACHED] Already read "${samePath}" ${fpCount} times — do NOT read again.\n` +
                  `Use edit_file (search_string/replace_string) or replace_lines with correct line numbers now.\n` +
                  `If wiring a new component, import it into this file and stop re-reading.\n\n` +
                  `[FILE CONTENT WITH LINE NUMBERS - DO NOT COPY THE "N |" PREFIX INTO search_string]\n` +
                  numbered +
                  (lines.length > 200
                    ? `\n… (${lines.length - 200} more lines)`
                    : "");
                readPaths.add(
                  resolved.replace(/\\/g, "/").toLowerCase()
                );
                const { RecoveryCoordinator } = await import("./recoveryCoordinator");
                RecoveryCoordinator.markRead(samePath, context.projectRoot);
                continuity.noteSuccess("read_file", samePath);
                lastReadSnippet = body.slice(0, 1200);
                SessionManager.logAction(call.name, call.arguments, true, undefined);
                telemetry.recordToolCall({
                  name: call.name,
                  arguments: call.arguments,
                  startedAt: toolStartedAt,
                  success: true,
                });
                onProgress({
                  type: "tool_call",
                  message: AgentNarrator.toolStart(
                    call.name,
                    call.arguments,
                    context.projectRoot
                  ),
                  toolName: call.name,
                  agentRole: "coder",
                });
                onProgress({
                  type: "tool_response",
                  message: AgentNarrator.toolDone(
                    call.name,
                    call.arguments,
                    true,
                    context.projectRoot
                  ),
                  toolName: call.name,
                  success: true,
                  agentRole: "coder",
                });
                toolResultsXml += `<tool_response name="${call.name}" status="success">\n${AIAgent.escapeToolPayload(cachedOut)}\n</tool_response>\n`;
                return;
              } catch {
                /* fall through to fingerprint error */
              }
            }
            const wirePreferred = findPendingWireTask();
            const nextPending =
              wirePreferred ||
              plan.tasks.find(
                (t) =>
                  (t.status === "pending" || t.status === "in-progress") &&
                  t.filePath &&
                  t.filePath.replace(/\\/g, "/") !==
                    (samePath || "").replace(/\\/g, "/")
              );
            let nextHint = nextPending
              ? /App|main|index/i.test(nextPending.filePath || "")
                ? ` STOP rewriting components. Next REQUIRED: edit_file path="${nextPending.filePath}" to import/render the new component (${nextPending.title}).`
                : ` Next unfinished plan step: read_file path="${nextPending.filePath}" then edit/wire that file (${nextPending.title}).`
              : ` Prefer overwrite=true or replace_lines on the same path if still fixing this file.`;
            // If the next wire entry is missing on disk, prescribe write_file — not edit.
            if (
              nextPending?.filePath &&
              /App|main|index/i.test(nextPending.filePath) &&
              context.projectRoot &&
              !continuity.hasSucceeded("write_file", nextPending.filePath) &&
              !continuity.hasSucceeded("edit_file", nextPending.filePath)
            ) {
              try {
                await FileSystemService.readFile(
                  PathResolver.resolvePath(
                    nextPending.filePath,
                    context.projectRoot
                  )
                );
              } catch {
                nextHint =
                  ` Entry "${nextPending.filePath}" does NOT exist yet. ` +
                  `Next REQUIRED: write_file path="${nextPending.filePath}" with COMPLETE contents (imports + render). ` +
                  `Do NOT read_file/edit_file a missing entry.`;
              }
            }
            executionError = samePath
              ? `이미 동일한 호출(${call.name}, path="${samePath}")을 ${fpCount}회 시도했습니다.` +
                nextHint
              : "동일 도구 호출이 반복되었습니다. 인자를 유의미하게 바꾼 뒤 다시 시도하세요.";
          } else if (
            !executionError &&
            call.name === "list_directory" &&
            listDirectoryCount >= maxListDirectory
          ) {
            executionError =
              "탐색 한도 초과. mkdir 후 write_file로 구현을 시작하세요.";
          } else if (
            !executionError &&
            sawEmptyDirectory &&
            EXPLORE_TOOLS.has(call.name)
          ) {
            executionError =
              "디렉토리가 비어 있습니다 (폴더 목록이 비어 있음 — 툴 path 누락과 다름). " +
              "list/search/grep를 반복하지 말고 mkdir 후 write_file로 파일을 생성하세요.";
          }

          onProgress({
            type: "tool_call",
            message: AgentNarrator.toolStart(
              call.name,
              call.arguments,
              context.projectRoot
            ),
            toolName: call.name,
            agentRole: "coder",
          });

          if (executionError) {
            // Burn fingerprint for explore loops AND empty-path failures (circuit break)
            // H13: also burn on CREATE_DONE so empty-path rewrite loops cannot spin forever
            if (
              !isMutateFp ||
              isEmptyPathFail ||
              /\[PATH_REQUIRED\]|\[CREATE_DONE\]|\[WIRE_REQUIRED\]|\[PLAN_PATH_REQUIRED\]|\[MUTATE_POLICY\]/.test(
                executionError
              )
            ) {
              toolCallFingerprints.set(fp, fpCount + 1);
            }
            if (/\[PATH_REQUIRED\]|경로가 비어/.test(executionError)) {
              consecutiveEmptyPathErrors++;
            }
            if (/\[WIRE_REQUIRED\]|\[PLAN_PATH_REQUIRED\]/.test(executionError)) {
              // One increment per loop — parallel/serial batch writes must not
              // trip the circuit on loop 1 (elite feature-slice false abort).
              if (lastWireCircuitLoop !== loopCount) {
                consecutiveWireRequiredErrors++;
                lastWireCircuitLoop = loopCount;
              }
            }
            SessionManager.logAction(call.name, call.arguments, false, executionError);
            telemetry.recordToolCall({
              name: call.name,
              arguments: call.arguments,
              startedAt: toolStartedAt,
              success: false,
              error: executionError,
            });
            openErrors.push(`${call.name}: ${executionError.slice(0, 200)}`);
            onProgress({
              type: "tool_response",
              message: AgentNarrator.toolDone(
                call.name,
                call.arguments,
                false,
                context.projectRoot,
                executionError
              ),
              toolName: call.name,
              success: false,
              agentRole: "coder",
            });
            toolResultsXml += `<tool_response name="${call.name}" status="error">\nERROR: ${AIAgent.escapeToolPayload(executionError)}\n</tool_response>\n`;
            return;
          }

          // Fingerprint explore immediately; mutate tools only after success (below).
          if (!isMutateFp) toolCallFingerprints.set(fp, fpCount + 1);

          const autoApproveAll = localStorage.getItem("genesis-auto-approve") === "true";
          // Dangerous tools never skip HITL even when auto-approve is on
          const NEVER_AUTO = new Set([
            "delete_file",
            "terminal_run",
            "run_command",
            "rename_file",
            "move_file",
            "revert_file",
          ]);
          const autoApprove =
            autoApproveAll && !NEVER_AUTO.has(call.name);

          try {
            // Final preflight — never call resolvePath with blank path
            if (
              AIAgent.PATH_REQUIRED_TOOLS.has(call.name) &&
              isEmptyToolPath(call.arguments.path)
            ) {
              throw new Error(
                `[PATH_REQUIRED] Tool path argument is empty. REQUIRED_PATHS: ${
                  collectNudgePaths().join(", ") || "(none)"
                }`
              );
            }

            // Mutation read-gate: AFTER path recovery so empty path never skips into resolvePath
            if (
              AIAgent.READ_BEFORE_MUTATE.has(call.name) &&
              call.arguments.path
            ) {
              const resolvedForGate = PathResolver.resolvePath(
                call.arguments.path,
                context.projectRoot
              );
              const norm = resolvedForGate.replace(/\\/g, "/").toLowerCase();
              let targetExists = false;
              try {
                await FileSystemService.readFile(resolvedForGate);
                targetExists = true;
              } catch {
                targetExists = false;
              }
              if (!targetExists) {
                const isEntry =
                  /(?:^|\/)(?:main|index|App)\.(?:tsx?|jsx?)$/i.test(
                    call.arguments.path.replace(/\\/g, "/")
                  );
                throw new Error(
                  isEntry
                    ? `[FILE_MISSING] Entry "${call.arguments.path}" does not exist yet. ` +
                        `Do NOT call read_file or edit_file on it. ` +
                        `Call write_file (or create_file) with the COMPLETE entry contents now ` +
                        `(imports + render the new feature). Full write_file is allowed because the entry is missing.`
                    : `[FILE_MISSING] "${call.arguments.path}" does not exist. ` +
                        `Do NOT call read_file or edit_file on it. ` +
                        `Use write_file (or create_file) with the full content to create it first.`
                );
              }
              const alreadyRead = [...readPaths].some((p) => p === norm);
              if (!alreadyRead) {
                throw new Error(
                  `[READ_GATE] Call read_file on "${call.arguments.path}" before mutating it.`
                );
              }
              const planPaths = plan.tasks
                .map((t) => t.filePath)
                .filter(Boolean)
                .map((p) => p!.replace(/\\/g, "/").toLowerCase());
              if (
                planPaths.length > 0 &&
                !planPaths.some((pp) => norm.endsWith(pp) || pp.endsWith(norm))
              ) {
                if (triage.intent === "implement") {
                  throw new Error(
                    `[PLAN_PATH_REQUIRED] Path "${call.arguments.path}" is not in LOCKED plan paths: ${planPaths.join(", ")}.`
                  );
                }
                resultOutput +=
                  `[WARN] Path "${call.arguments.path}" is not in the current plan filePath list.\n`;
              }
            }

            if (call.name === "write_file") {
              const resolvedPath = PathResolver.resolvePath(
                call.arguments.path,
                context.projectRoot
              );
              let content = call.arguments.content || "";
              const truncReason = isTruncatedWriteContent(content, "write_file");
              if (truncReason) {
                throw new Error(
                  `[TRUNCATED_WRITE] Refusing to commit truncated content (${truncReason}). ` +
                    `Re-emit write_file for this path with COMPLETE file contents (one file per turn if large).`
                );
              }
              let fileExists = false;
              try {
                await FileSystemService.readFile(resolvedPath);
                fileExists = true;
              } catch {
                fileExists = false;
              }
              if (
                fileExists &&
                !readPaths.has(
                  resolvedPath.replace(/\\/g, "/").toLowerCase()
                )
              ) {
                throw new Error(
                  `[READ_GATE] "${call.arguments.path}" already exists. Read it first and preserve its working implementation; ` +
                    "use a surgical edit unless the validator proves it is a stub."
                );
              }
              let wantOverwrite =
                call.arguments.overwrite === "true" ||
                call.arguments.overwrite === "1";
              const relWrite = normPath(toRelPath(call.arguments.path || ""));
              // Only a validator-rejected stub may be auto-overwritten.
              // Complete existing files require read + surgical edit.
              const autoOverwrite =
                !wantOverwrite &&
                fileExists &&
                content.length > 0 &&
                triage.intent === "implement" &&
                !isEntryPath(relWrite) &&
                allowOverwritePaths.has(relWrite);
              if (autoOverwrite) {
                wantOverwrite = true;
              }
              if (fileExists && !wantOverwrite) {
                throw new Error(
                  `[OVERWRITE_REQUIRED] "${call.arguments.path}" already exists. ` +
                    `For stub rewrite set overwrite=true on write_file path="${call.arguments.path}". ` +
                    `Or use read_file → replace_lines/edit_file with the SAME path.`
                );
              }
              validateCandidate(resolvedPath, content);
              if (!autoApprove) {
                onProgress({
                  type: "info",
                  message: AgentNarrator.awaitingApproval(
                    "write",
                    call.arguments.path
                  ),
                  agentRole: "coder",
                });
                content = await ApprovalManager.requestApproval(resolvedPath, content);
                validateCandidate(resolvedPath, content);
              }
              const res = await executeObservedTool(
                "write_file",
                {
                  path: resolvedPath,
                  content,
                  overwrite: fileExists || wantOverwrite ? "true" : "false",
                },
                context.projectRoot
              );
              success = res.success;
              resultOutput = res.output;
              executionError = res.error || "";
              if (success) {
                if (res.mutationOutcome === "no_change") {
                  mutationOutcome.persisted = false;
                  mutationOutcome.qualityAccepted = true;
                  mutationOutcome.advancesPlan = false;
                } else {
                  mutationOutcome.persisted = true;
                  mutationOutcome.qualityAccepted = true;
                  mutationOutcome.advancesPlan = true;
                  changedFiles.push(toRelPath(resolvedPath));
                  const relPathKey = call.arguments.path || toRelPath(resolvedPath);
                  // Unlock further mutate + re-read on this path after a successful write
                  const fpKey = `write_file:path=${relPathKey}`;
                  toolCallFingerprints.set(fpKey, 0);
                  for (const t of [
                    "edit_file",
                    "replace_lines",
                    "patch_file",
                    "insert_lines",
                  ]) {
                    toolCallFingerprints.set(`${t}:path=${relPathKey}`, 0);
                  }
                  for (const [k] of toolCallFingerprints) {
                    if (
                      k.startsWith("read_file:") &&
                      (k.includes(`"path":"${relPathKey}"`) ||
                        k.includes(`"path":"${toRelPath(resolvedPath)}"`) ||
                        k.includes(relPathKey))
                    ) {
                      toolCallFingerprints.set(k, 0);
                    }
                  }
                  if (autoOverwrite) {
                    resultOutput +=
                      `\n[AUTO_OVERWRITE] Existing file replaced (implement re-run). Prefer edit_file for surgical changes next time.`;
                  }
                  const rel = toRelPath(resolvedPath);
                  allowOverwritePaths.delete(normPath(rel));
                  pendingRequiredPaths = pendingRequiredPaths.filter(
                    (path) => normPath(path) !== normPath(rel)
                  );
                  const nextPending = plan.tasks.find(
                    (t) =>
                      (t.status === "pending" || t.status === "in-progress") &&
                      t.filePath &&
                      t.filePath.replace(/\\/g, "/") !==
                        toRelPath(resolvedPath).replace(/\\/g, "/")
                  );
                  if (nextPending) {
                    resultOutput +=
                      `\n[NEXT_PLAN] File saved. Continue: write_file or edit path="${nextPending.filePath}" ` +
                      `for ${nextPending.title} — do not keep re-editing the same path.`;
                  }
                }
              }
            } else if (call.name === "edit_file") {
              const searchStr =
                call.arguments.search_string ||
                call.arguments.search ||
                call.arguments.old_string ||
                "";
              const replaceStr =
                call.arguments.replace_string ||
                call.arguments.replace ||
                call.arguments.new_string ||
                "";
              if (!String(searchStr).trim()) {
                const nextPending = plan.tasks.find(
                  (t) =>
                    (t.status === "pending" || t.status === "in-progress") &&
                    !!t.filePath
                );
                throw new Error(
                  `[EMPTY_EDIT] edit_file requires non-empty search_string. ` +
                    (nextPending
                      ? `Stop polishing this file — next plan step: read_file path="${nextPending.filePath}" then wire it (${nextPending.title}).`
                      : `Call read_file first, then edit_file with exact search_string/replace_string.`)
                );
              }
              const resolvedPath = PathResolver.resolvePath(
                call.arguments.path,
                context.projectRoot
              );
              const dirtyTab = Workspace.getTab(resolvedPath);
              const original =
                dirtyTab && dirtyTab.isDirty
                  ? dirtyTab.content
                  : await FileSystemService.readFile(resolvedPath);
              let proposed = PatchEngine.robustReplace(
                original,
                searchStr,
                replaceStr,
                {
                  replaceAll:
                    call.arguments.replace_all === "true" ||
                    call.arguments.replace_all === "1",
                }
              );
              validateCandidate(resolvedPath, proposed);
              if (!autoApprove) {
                onProgress({
                  type: "info",
                  message: AgentNarrator.awaitingApproval(
                    "edit",
                    call.arguments.path
                  ),
                  agentRole: "coder",
                });
                proposed = await ApprovalManager.requestApproval(resolvedPath, proposed);
                validateCandidate(resolvedPath, proposed);
              }
              const res = await executeObservedTool(
                "write_file",
                { path: resolvedPath, content: proposed, overwrite: "true" },
                context.projectRoot
              );
              success = res.success;
              resultOutput = res.output;
              executionError = res.error || "";
              if (success) {
                if (res.mutationOutcome === "no_change") {
                  mutationOutcome.persisted = false;
                  mutationOutcome.qualityAccepted = true;
                  mutationOutcome.advancesPlan = false;
                } else {
                  mutationOutcome.persisted = true;
                  mutationOutcome.qualityAccepted = true;
                  mutationOutcome.advancesPlan = true;
                }
              }
            } else if (call.name === "patch_file") {
              const dryRun =
                String(call.arguments.dry_run || "").toLowerCase() === "true" ||
                call.arguments.dry_run === "1";
              if (dryRun) {
                const res = await executeObservedTool(
                  "patch_file",
                  call.arguments,
                  context.projectRoot
                );
                success = res.success;
                resultOutput = res.output;
                executionError = res.error || "";
              } else {
              const resolvedPath = PathResolver.resolvePath(
                call.arguments.path,
                context.projectRoot
              );
              let proposed = "";
              // Always prefer open-tab (unsaved) buffer over disk — same as ApprovalManager.readBaseline
              const dirtyTab = Workspace.getTab(resolvedPath);
              const original =
                dirtyTab?.content ??
                (await FileSystemService.readFile(resolvedPath).catch(() => ""));
              if (autoApprove) {
                const patches = PatchEngine.parsePatches(call.arguments.patch_blocks || "");
                if (!patches.length) throw new Error("No SEARCH/REPLACE blocks found.");
                proposed = PatchEngine.applyPatches(original, patches, {
                  replaceAll:
                    call.arguments.replace_all === "true" ||
                    call.arguments.replace_all === "1",
                });
              } else {
                onProgress({
                  type: "info",
                  message: AgentNarrator.awaitingApproval("edit", call.arguments.path),
                  agentRole: "coder",
                });
                proposed = await ApprovalManager.requestPatchApproval(
                  resolvedPath,
                  call.arguments.patch_blocks || "",
                  { groupId: runId }
                );
              }
              validateCandidate(resolvedPath, proposed);
              const res = await executeObservedTool(
                "write_file",
                { path: resolvedPath, content: proposed, overwrite: "true" },
                context.projectRoot
              );
              success = res.success;
              resultOutput = res.output;
              executionError = res.error || "";
              if (success) {
                if (res.mutationOutcome === "no_change") {
                  mutationOutcome.persisted = false;
                  mutationOutcome.qualityAccepted = true;
                  mutationOutcome.advancesPlan = false;
                } else {
                  mutationOutcome.persisted = true;
                  mutationOutcome.qualityAccepted = true;
                  mutationOutcome.advancesPlan = true;
                }
              }
              }
            } else if (call.name === "insert_lines" || call.name === "replace_lines") {
              const resolvedPath = PathResolver.resolvePath(
                call.arguments.path,
                context.projectRoot
              );
              const dirtyTab = Workspace.getTab(resolvedPath);
              let original =
                dirtyTab && dirtyTab.isDirty
                  ? dirtyTab.content
                  : await FileSystemService.readFile(resolvedPath);
              let proposed = original;
              if (call.name === "insert_lines") {
                const afterLine = parseInt(call.arguments.after_line || "0", 10);
                const lines = original.split("\n");
                const clamped = Math.max(0, Math.min(afterLine, lines.length));
                lines.splice(clamped, 0, ...(call.arguments.content || "").split("\n"));
                proposed = lines.join("\n");
              } else {
                const startLine = Math.max(1, parseInt(call.arguments.start_line || "1", 10));
                const endLine = parseInt(
                  call.arguments.end_line || String(startLine),
                  10
                );
                if (
                  !call.arguments.start_line ||
                  !call.arguments.end_line ||
                  endLine < startLine
                ) {
                  throw new Error(
                    `[REPLACE_LINES_ARGS] replace_lines needs explicit start_line and end_line. ` +
                      `Prefer edit_file with exact search_string/replace_string for wiring imports.`
                  );
                }
                const lines = original.split("\n");
                lines.splice(
                  startLine - 1,
                  endLine - startLine + 1,
                  ...(call.arguments.content || "").split("\n")
                );
                proposed = lines.join("\n");
              }
              validateCandidate(resolvedPath, proposed);
              let executionOutcome: any = undefined;
              if (!autoApprove) {
                onProgress({
                  type: "info",
                  message: AgentNarrator.awaitingApproval("edit", call.arguments.path),
                  agentRole: "coder",
                });
                proposed = await ApprovalManager.requestApproval(resolvedPath, proposed, { groupId: runId });
                validateCandidate(resolvedPath, proposed);
                const res = await executeObservedTool(
                  "write_file",
                  { path: resolvedPath, content: proposed, overwrite: "true" },
                  context.projectRoot
                );
                success = res.success;
                resultOutput = res.output;
                executionError = res.error || "";
                executionOutcome = res.mutationOutcome;
              } else {
                const res = await executeObservedTool(
                  call.name,
                  call.arguments,
                  context.projectRoot
                );
                success = res.success;
                resultOutput = res.output;
                executionError = res.error || "";
                executionOutcome = res.mutationOutcome;
              }
              if (success) {
                if (executionOutcome === "no_change") {
                  mutationOutcome.persisted = false;
                  mutationOutcome.qualityAccepted = true;
                  mutationOutcome.advancesPlan = false;
                } else {
                  mutationOutcome.persisted = true;
                  mutationOutcome.qualityAccepted = true;
                  mutationOutcome.advancesPlan = true;
                }
              }
            } else if (call.name === "delete_file") {
              if (!autoApprove) {
                const resolvedPath = PathResolver.resolvePath(
                  call.arguments.path,
                  context.projectRoot
                );
                onProgress({
                  type: "info",
                  message: AgentNarrator.awaitingApproval("delete", call.arguments.path),
                  agentRole: "coder",
                });
                await ApprovalManager.requestApproval(resolvedPath, "", {
                  allowEmpty: true,
                  groupId: runId,
                });
              }
              const res = await executeObservedTool(
                call.name,
                call.arguments,
                context.projectRoot
              );
              success = res.success;
              resultOutput = res.output;
              executionError = res.error || "";
            } else if (call.name === "create_file") {
              const resolvedPath = PathResolver.resolvePath(
                call.arguments.path,
                context.projectRoot
              );
              let content =
                call.arguments.content || call.arguments.CodeContent || "";
              validateCandidate(resolvedPath, content);
              if (!autoApprove) {
                onProgress({
                  type: "info",
                  message: AgentNarrator.awaitingApproval("create", call.arguments.path),
                  agentRole: "coder",
                });
                content = await ApprovalManager.requestApproval(
                  resolvedPath,
                  content,
                  { groupId: runId }
                );
                validateCandidate(resolvedPath, content);
              }
              if (!this.isRunning) {
                throw new Error("승인이 취소되어 작업을 중단했습니다.");
              }
              const res = await executeObservedTool(
                call.name,
                { ...call.arguments, path: resolvedPath, content },
                context.projectRoot
              );
              success = res.success;
              resultOutput = res.output;
              executionError = res.error || "";
              if (success && call.arguments.path) {
                mutationOutcome.persisted = true;
                mutationOutcome.qualityAccepted = true;
                mutationOutcome.advancesPlan = true;
              }
            } else if (
              call.name === "terminal_run" ||
              call.name === "run_command"
            ) {
              const cmd = String(call.arguments.command || "").trim();
              if (!cmd) throw new Error("terminal_run: command is required");
              // ALWAYS require HITL for shell (NEVER_AUTO already clears autoApprove)
              onProgress({
                type: "info",
                message: AgentNarrator.awaitingApproval("shell", cmd),
                agentRole: "coder",
              });
              await ApprovalManager.requestApproval(
                `__terminal__/${call.name}`,
                `$ ${cmd}\ncwd: ${context.projectRoot}`,
                { groupId: runId }
              );
              if (!this.isRunning) {
                throw new Error("승인이 취소되어 작업을 중단했습니다.");
              }
              const res = await executeObservedTool(
                call.name,
                call.arguments,
                context.projectRoot
              );
              success = res.success;
              resultOutput = res.output;
              executionError = res.error || "";
            } else if (
              call.name === "mkdir" ||
              call.name === "rename_file" ||
              call.name === "move_file" ||
              call.name === "revert_file"
            ) {
              if (!autoApprove) {
                const pathForApproval =
                  call.arguments.path ||
                  call.arguments.new_path ||
                  call.arguments.old_path ||
                  "";
                const resolvedPath = pathForApproval
                  ? PathResolver.resolvePath(pathForApproval, context.projectRoot)
                  : context.projectRoot;
                onProgress({
                  type: "info",
                  message: AgentNarrator.awaitingApproval(
                    "other",
                    pathForApproval || call.name
                  ),
                  agentRole: "coder",
                });
                await ApprovalManager.requestApproval(resolvedPath, "", {
                  allowEmpty: true,
                  groupId: runId,
                });
              }
              const res = await executeObservedTool(
                call.name,
                call.arguments,
                context.projectRoot
              );
              success = res.success;
              resultOutput = res.output;
              executionError = res.error || "";
              if (
                success &&
                (call.name === "rename_file" || call.name === "move_file")
              ) {
                mutationOutcome.persisted = true;
                mutationOutcome.qualityAccepted = true;
                mutationOutcome.advancesPlan = true;
              }
            } else {
              const res = await executeObservedTool(
                call.name,
                call.arguments,
                context.projectRoot
              );
              success = res.success;
              resultOutput = res.output;
              executionError = res.error || "";
              if (success && call.name === "read_file" && call.arguments.path) {
                const resolved = PathResolver.resolvePath(
                  call.arguments.path,
                  context.projectRoot
                )
                  .replace(/\\/g, "/")
                  .toLowerCase();
                readPaths.add(resolved);
                lastReadSnippet = (resultOutput || "").slice(0, 1200);
                const { RecoveryCoordinator } = await import("./recoveryCoordinator");
                RecoveryCoordinator.markRead(call.arguments.path, context.projectRoot);
              }
            }
          } catch (err: any) {
            success = false;
            executionError = err.message || String(err);
            if (/\[PATH_REQUIRED\]|경로가 비어/.test(executionError)) {
              consecutiveEmptyPathErrors++;
              toolCallFingerprints.set(fp, (toolCallFingerprints.get(fp) || 0) + 1);
            }
            // Empty/no-op edits must not loop forever (mutate fp only burns on success)
            if (/\[EMPTY_EDIT\]|search_string이 비어/.test(executionError)) {
              toolCallFingerprints.set(fp, (toolCallFingerprints.get(fp) || 0) + 1);
            }
          }

          // Empty write/create must not count as a successful mutation
          if (
            success &&
            /^\[WARNING\] (?:Wrote EMPTY content|Created an EMPTY file)/.test(
              resultOutput
            )
          ) {
            success = false;
            executionError =
              resultOutput +
              "\n[ACTION] Re-emit write_file with XML <![CDATA[ ... ]]> content; do not treat empty write as done.";
            resultOutput = "";
          }

          if (success && call.name === "list_directory") {
            listDirectoryCount += 1;
            if (/\[EMPTY_DIRECTORY\]/.test(resultOutput)) {
              sawEmptyDirectory = true;
            }
          }

          SessionManager.logAction(
            call.name,
            call.arguments,
            success,
            executionError || undefined
          );

          if (AIAgent.FILE_MUTATING_TOOLS.has(call.name) && success) {
            needsContextUpdate = true;
            if (mutationOutcome.persisted) {
              const pathArg = call.arguments.path || call.arguments.new_path || call.arguments.TargetFile || "";
              if (pathArg) {
                const { RecoveryCoordinator } = await import("./recoveryCoordinator");
                RecoveryCoordinator.markRepairAttempt(pathArg, context.projectRoot);
              }
            }
            if (call.arguments.path) {
              const rel = toRelPath(call.arguments.path);
              // Dedupe: write_file handler already pushed; avoid abs+rel double count
              if (!changedFiles.some((p) => toRelPath(p) === rel)) {
                changedFiles.push(rel);
              }
              lastMutatedPath = rel;
              consecutiveEmptyPathErrors = 0;
              const matchedTask = plan.tasks.find(
                (t) =>
                  t.filePath &&
                  t.filePath.replace(/\\/g, "/") === rel
              );
              if (
                /(^|\/)(main|index|App)\.(tsx?|jsx?)$/i.test(rel) ||
                (matchedTask && isCreateTask(matchedTask))
              ) {
                consecutiveWireRequiredErrors = 0;
              }
              const resolved = PathResolver.resolvePath(
                call.arguments.path,
                context.projectRoot
              )
                .replace(/\\/g, "/")
                .toLowerCase();
              readPaths.add(resolved);
            } else if (
              call.name === "rename_file" ||
              call.name === "move_file"
            ) {
              for (const candidate of [
                call.arguments.old_path,
                call.arguments.new_path,
              ].filter(Boolean)) {
                const rel = toRelPath(candidate);
                if (!changedFiles.some((path) => toRelPath(path) === rel)) {
                  changedFiles.push(rel);
                }
              }
              lastMutatedPath = toRelPath(
                call.arguments.new_path || call.arguments.old_path
              );
            }
            if (mutationOutcome.advancesPlan) {
              markTaskProgress(
                call.arguments.path || call.arguments.new_path,
                true
              );
            }
              if (call.arguments.path && onFileEditStream) {
              try {
                const persistedPath = PathResolver.resolvePath(
                  call.arguments.path,
                  context.projectRoot
                );
                const persistedContent = await FileSystemService.readFile(
                  persistedPath
                );
                await onFileEditStream(
                  persistedPath,
                  persistedContent,
                  true,
                  "persisted"
                );
              } catch {
                await discardFilePreview(
                  mutationToolPathArg(call.arguments),
                  context.projectRoot,
                  onFileEditStream
                );
              }
            }
          }
          if (!success) {
            if (AIAgent.FILE_MUTATING_TOOLS.has(call.name)) {
              const previewPath = mutationToolPathArg(call.arguments);
              if (previewPath && onFileEditStream) {
                await discardFilePreview(
                  previewPath,
                  context.projectRoot,
                  onFileEditStream
                );
              }
            }
            openErrors.push(`${call.name}: ${executionError.slice(0, 200)}`);
            markTaskProgress(call.arguments.path, false);
            const failPath =
              call.arguments.path || call.arguments.new_path || "";
            const errorCode = extractToolErrorCode(executionError);
            const rawContent = String(
              call.arguments.CodeContent ||
                call.arguments.content ||
                call.arguments.new_content ||
                call.arguments.replace_string ||
                ""
            );
            const contentHash = rawContent
              ? String(rawContent.length) +
                rawContent.slice(0, 10) +
                rawContent.slice(-10)
              : "";
            const errKey = `${call.name}:${canonicalPlanPath(
              failPath
            )}:${errorCode}:${contentHash}`;
            const count = (toolErrorCounts.get(errKey) || 0) + 1;
            toolErrorCounts.set(errKey, count);

            const activeForRepair = findActiveTask(plan, implementPhase);
            const canRepairTask = (() => {
              if (!activeForRepair?.filePath) return false;
              const used = taskRepairCounts.get(activeForRepair.id) || 0;
              return used < maxRepairsPerTask;
            })();

            const decision = continuity.decide({
              toolName: call.name,
              path: failPath,
              executionError,
              loopCount,
              intent: triage.intent,
              phase: implementPhase,
              maxRepairsPerTask,
              canRepairTask,
              activeTaskPath: activeForRepair?.filePath,
            });

            // Clear fingerprints so the prescribed tool is not blocked
            for (const prefix of decision.clearFingerprintPrefixes) {
              for (const key of [...toolCallFingerprints.keys()]) {
                if (key === prefix || key.startsWith(prefix)) {
                  toolCallFingerprints.delete(key);
                }
              }
            }

            // Append continuity nudge into the error surface for the next turn
            if (decision.nudge) {
              executionError = `${executionError}\n\n${decision.nudge}`;
            }

            if (decision.terminal) {
              terminalTaskFailure =
                decision.terminalReason ||
                `동일한 오류 복구가 반복되었습니다: ${decision.code} (${failPath || "unknown"})`;
              abortSerialBatch = true;
            } else if (decision.requestRepair) {
              const repaired = repairActiveTask(executionError);
              if (
                !repaired &&
                decision.classification === "quality" &&
                !decision.suppressRepeatTerminal
              ) {
                terminalTaskFailure =
                  `활성 작업 "${activeForRepair?.filePath || failPath || "unknown"}"이 ` +
                  `${maxRepairsPerTask}회의 품질 복구 후에도 합격 조건을 충족하지 못했습니다.`;
              }
              // Track legacy maps for debug; continuity owns terminal decisions
              requestedRecoveries.add(errKey);
              recoveryRequestedAtLoop.set(errKey, loopCount);
              abortSerialBatch = true;
            } else if (
              // Non-implement intents: keep legacy replan path
              count >= 3 &&
              triage.intent !== "implement" &&
              replanCount < maxReplans
            ) {
              replanCount++;
              telemetry.incrementReplans();
              onProgress({
                type: "info",
                message: AgentNarrator.phase(
                  "replan",
                  `${replanCount}/${maxReplans}`
                ),
                agentRole: "planner",
              });
              try {
                try {
                  plan = await Planner.generatePlan(
                    model,
                    processedRequest +
                      `\n\n[Previous errors]\n${openErrors.slice(-3).join("\n")}`,
                    context,
                    qualityTier,
                    observeModelCall
                  );
                  plan = Planner.enrichPlan(plan, processedRequest, triage);
                } catch (replanError) {
                  telemetry.recordFailure(
                    "REPLANNER_FALLBACK",
                    replanError,
                    true
                  );
                  telemetry.recordFallback(
                    "replanner generation failed; using lightweight plan"
                  );
                  plan = Planner.buildLightweightPlan(
                    processedRequest,
                    triage
                  );
                }
                onPlanUpdate(plan.tasks, plan.rationale);
                lastPlanTasks = plan.tasks;
              } catch {
                /* ignore */
              }
              abortSerialBatch = true;
            }
          }

          if (success) {
            const okPath =
              call.arguments.path ||
              call.arguments.new_path ||
              call.arguments.TargetFile ||
              "";
            if (okPath) continuity.noteSuccess(call.name, okPath);
            if (isMutateFp) toolCallFingerprints.set(fp, fpCount + 1);
            onProgress({
              type: "tool_response",
              message: AgentNarrator.toolDone(
                call.name,
                call.arguments,
                true,
                context.projectRoot
              ),
              toolName: call.name,
              success: true,
              agentRole: "coder",
            });
            if (AIAgent.FILE_MUTATING_TOOLS.has(call.name)) {
              const nextNote = AgentNarrator.nextFromPlan(
                plan.tasks,
                call.arguments.path
              );
              if (nextNote) {
                onProgress({
                  type: "info",
                  message: nextNote,
                  agentRole: "coder",
                });
              }
              // Mark for end-of-turn scoped diagnostics (debounced coalesce)
              if (
                (triage.intent === "implement" ||
                  triage.intent === "edit" ||
                  triage.intent === "debug") &&
                AIAgent.FILE_MUTATING_TOOLS.has(call.name) &&
                qualityTier !== "spike"
              ) {
                pendingScopedDiag = true;
                lastScopedDiagnosticsClean = false;
                try {
                  const { getDiagnosticEngine } = await import("../diagnostics");
                  getDiagnosticEngine().invalidate();
                } catch {
                  /* optional */
                }
              }
            }
            toolResultsXml += `<tool_response name="${call.name}" status="success">\n${AIAgent.escapeToolPayload(resultOutput)}\n</tool_response>\n`;
          } else {
            const count =
              [...toolErrorCounts.entries()].find(([key]) =>
                key.startsWith(`${call.name}:`)
              )?.[1] || 1;
            // Use tool_response (not type:"error") so a single failed tool does not
            // paint the whole assistant turn as "agent stopped" in the chat UI.
            // type:"error" is reserved for run-terminating failures below.
            onProgress({
              type: "tool_response",
              message: AgentNarrator.toolDone(
                call.name,
                call.arguments,
                false,
                context.projectRoot,
                executionError
              ) + (count >= 3 ? " (같은 오류 반복)" : ""),
              toolName: call.name,
              success: false,
              agentRole: "coder",
            });
            // Path sandbox / empty-path failures get an explicit recovery nudge
            const pathHint = /보안 오류|프로젝트 루트|READ_GATE|FILE_MISSING|PATH_REQUIRED|경로가 비어/i.test(
              executionError
            )
              ? `\n[PATH RECOVERY] Always pass a relative path (툴 path 인자 누락 ≠ 디렉토리 비어 있음). ` +
                `REQUIRED_PATHS: ${collectNudgePaths().join(", ") || "src/..."}. ` +
                `Do NOT use "", ".", leading "/", or absolute OS paths outside the project. ` +
                (/\[FILE_MISSING\]/.test(executionError)
                  ? `Missing file: call write_file/create_file with FULL content (not edit_file/read_file). `
                  : `For stub rewrite: write_file with overwrite=true on the EXACT existing path. `) +
                `For existing files: read_file first, then edit_file/replace_lines.`
              : "";
            toolResultsXml += `<tool_response name="${call.name}" status="error">\nERROR: ${AIAgent.escapeToolPayload(executionError)}${pathHint}\n</tool_response>\n`;
          }
        };

        if (parallelCalls.length > 1) {
          await Promise.all(parallelCalls.map((c) => executeOne(c)));
        } else if (parallelCalls.length === 1) {
          await executeOne(parallelCalls[0]);
        }
        // Deduplicate identical mutating tool+path within one model turn (SLM often
        // emits dozens of edit_file on the same path; only the first is useful).
        const seenMutatingPath = new Set<string>();
        const dedupedSerial: typeof serialCalls = [];
        for (const call of serialCalls) {
          if (AIAgent.FILE_MUTATING_TOOLS.has(call.name)) {
            const pathKey = `${call.name}:${(
              call.arguments.path ||
              call.arguments.TargetFile ||
              call.arguments.new_path ||
              ""
            )
              .replace(/\\/g, "/")
              .toLowerCase()}`;
            if (seenMutatingPath.has(pathKey)) continue;
            seenMutatingPath.add(pathKey);
          }
          dedupedSerial.push(call);
        }
        abortSerialBatch = false;
        for (const call of dedupedSerial) {
          if (abortSerialBatch || terminalTaskFailure) break;
          await executeOne(call);
        }
        if (terminalTaskFailure) {
          exitForInfiniteLoop(terminalTaskFailure);
          break;
        }

        // End-of-turn scoped diagnostics (one run per mutation batch — tools already
        // finished, so flush immediately; debounce only coalesces concurrent callers).
        const phaseAfterTools = derivePhase(plan, changedFiles, toRelPath);
        if (
          pendingScopedDiag &&
          changedFiles.length > 0 &&
          phaseAfterTools !== implementPhase
        ) {
          pendingScopedDiag = false;
          try {
            const {
              getDiagnosticEngine,
              formatReportForAgent,
            } = await import("../diagnostics");
            const engine = getDiagnosticEngine();
            const relChanged = [...new Set(changedFiles.map(toRelPath))];
            void engine.scheduleScoped({
              projectRoot: context.projectRoot,
              changedPaths: relChanged,
              tier: qualityTier,
            });
            const report =
              (await engine.flushScheduled()) ||
              (await engine.runScoped({
                projectRoot: context.projectRoot,
                changedPaths: relChanged,
                tier: qualityTier,
              }));
            const clearScopedOpenErrors = () => {
              for (let i = openErrors.length - 1; i >= 0; i--) {
                if (openErrors[i].startsWith("scoped_diag:")) {
                  openErrors.splice(i, 1);
                }
              }
            };
            if (report.scopedErrorCount > 0 || report.status === "timeout") {
              lastScopedDiagnosticsClean = false;
              const payload = formatReportForAgent(report, { maxIssues: 8 });
              toolResultsXml += `<tool_response name="get_diagnostics" status="error">\n${AIAgent.escapeToolPayload(payload.slice(0, 3500))}\n</tool_response>\n`;
              clearScopedOpenErrors();
              openErrors.push(
                `scoped_diag:${report.scopedErrorCount}:${payload.slice(0, 400)}`
              );
              onProgress({
                type: "info",
                message:
                  report.status === "timeout"
                    ? "Typecheck timed out — fix recent edits before <done>."
                    : `Typecheck: ${report.scopedErrorCount} error(s) in changed files — fix before <done>.`,
                agentRole: "verifier",
              });
            } else {
              lastScopedDiagnosticsClean = true;
              // ok / skipped / unavailable with zero scoped errors — drop stale flags
              clearScopedOpenErrors();
              if (report.status === "ok") {
                onProgress({
                  type: "info",
                  message:
                    report.totalErrorCount > 0
                      ? `Typecheck: scoped clean (${report.totalErrorCount} outside scope)`
                      : "Typecheck: clean",
                  agentRole: "verifier",
                });
              }
            }
          } catch (err: any) {
            lastScopedDiagnosticsClean = false;
            onProgress({
              type: "info",
              message: `Typecheck engine failed: ${err.message || String(err)}`,
              agentRole: "verifier",
            });
            toolResultsXml += `<tool_response name="get_diagnostics" status="error">\nERROR: Typecheck engine crashed: ${AIAgent.escapeToolPayload(err.message || String(err))}\n</tool_response>\n`;
          }
        }

        // Circuit-break endless empty-path write loops (true infinite loop)
        if (consecutiveEmptyPathErrors >= 8) {
          exitForInfiniteLoop(
            `write_file path 인자가 ${consecutiveEmptyPathErrors}회 누락되어 무한루프로 판단하고 중단했습니다.`
          );
          break;
        }
        if (consecutiveWireRequiredErrors >= (isEliteImplement ? 16 : 4)) {
          exitForInfiniteLoop(
            `컴포넌트 재작성만 반복하고 App/main 배선을 하지 않아 무한루프로 판단하고 중단했습니다.`
          );
          break;
        }

        // All tool calls for this turn (writes included) have now actually
        // landed on disk (or failed) ? safe to clear the live edit preview.
        // By this point Workspace/tab state already reflects the final
        // content, so the editor's real `value` prop takes over seamlessly
        // instead of the preview snapping back to stale content mid-approval.
        if (onFileEditStream) {
          await discardFilePreview(undefined, context.projectRoot, onFileEditStream);
        }

        if (needsContextUpdate) {
          runContextCache.invalidate(changedFiles);
          context = await ContextBuilder.buildContext(processedRequest, {
            targetFiles: [
              ...new Set([
                findActiveTask(plan, implementPhase)?.filePath || "",
                findWirePath(plan),
                ...triage.target_files,
                ...changedFiles.slice(-4),
              ].filter(Boolean)),
            ],
            tier,
            budgetChars: executionPolicy.activeFileBudgetChars,
            maxContextChars: Math.max(
              16_000,
              executionPolicy.contextBudgetChars - 12_000
            ),
            targetFileChars: executionPolicy.activeFileBudgetChars,
            relatedFileChars: executionPolicy.relatedFileBudgetChars,
            maxRelatedFiles: executionPolicy.maxPlanTasks,
            cache: runContextCache,
          });
        }

        conversationHistory.push({ role: "assistant", content: responseText });
        conversationHistory.push({
          role: "user",
          content: PromptManager.buildToolResultsPrompt(
            toolResultsXml,
            loopCount,
            context,
            {
              ...promptOpts,
              escalateExplore: sawEmptyDirectory,
            }
          ),
        });

        // Keep more history for multi-file implementation while bounding the
        // conversation sent to small local models.
        const histLimit = triage.intent === "implement" ? 20 : 12;
        if (conversationHistory.length > histLimit) {
          const keepPairs = triage.intent === "implement" ? 8 : 4;
          const compressedState =
            `[Compressed Session State]: ` +
            JSON.stringify({
              completed_tasks: [...completedTaskIds],
              changed_files: changedFiles.slice(-20),
              open_errors: openErrors.slice(-5),
              constraints: triage.constraints,
              last_read: lastReadSnippet.slice(0, 800),
            });
          const lastPairs = conversationHistory.slice(-keepPairs);
          conversationHistory.length = 0;
          conversationHistory.push({ role: "user", content: compressedState });
          // Fresh anchor includes up-to-date CHANGED list
          conversationHistory.push({ role: "user", content: getCompactAnchor() });
          conversationHistory.push(...lastPairs);
        }
      }

      if (loopCount >= absoluteMaxLoops) {
        exitForInfiniteLoop(
          `절대 실행 한도(${absoluteMaxLoops}회)에 도달했습니다.`
        );
      }
    } catch (err: any) {
      console.error("[AIAgent] Fatal error:", err);
      telemetry.recordFailure("FATAL", err, false);
      const raw = String(err?.message || err);
      const isConn =
        /연결 실패|error sending request|failed to fetch|ECONNRESET|tunnel/i.test(raw);
      onProgress({
        type: "error",
        message: isConn
          ? LLMProviderService.getConfig().providerType === "genesis"
            ? `${raw}\nColab/ngrok 연결 상태와 터널 실행 여부를 확인해 주세요.`
            : `${raw}\nBase URL / API 키 / 모델명과 네트워크 연결을 확인해 주세요.`
          : `에이전트 실행 오류: ${raw}`,
        changedFiles: [...changedFiles],
      });
    } finally {
      const aborted = this.wasAborted;
      if (!runCompletedCleanly && !aborted && telemetry.getPhase() !== "failed") {
        telemetry.recordFailure(
          "RUN_INCOMPLETE",
          "Agent run ended without a clean completion.",
          true
        );
      }
      const telemetryReport = telemetry.finish(
        aborted ? "aborted" : runCompletedCleanly ? "completed" : "failed"
      );
      // Removed invalid assignments
      // Guarantee the live file-edit preview is closed before persistence or
      // user callbacks can delay or fail finalization.
      if (onFileEditStream) {
        await discardFilePreview(undefined, projectRoot, onFileEditStream);
      }
      const telemetryPersistence = persistRunState
        ? await persistAgentRunTelemetry(projectRoot, telemetryReport)
        : { persisted: false, error: "run state persistence disabled" };
      if (persistRunState && !telemetryPersistence.persisted) {
        console.warn(
          "[AIAgent] telemetry persistence skipped:",
          telemetryPersistence.error
        );
      }
      try {
        options?.onTelemetryComplete?.(telemetryReport);
      } catch (callbackError) {
        console.warn(
          "[AIAgent] telemetry completion callback failed:",
          callbackError
        );
      }
      // Only clear remaining approvals on explicit cancel; normal completion should leave queue empty
      if (aborted) {
        ApprovalManager.abortAll();
      }
      if (persistRunState) {
        void PersistentAgentMemory.saveDialogue(
          projectRoot,
          options?.chatId
        ).catch(() => {});
      }
      if (
        persistRunState &&
        !runCompletedCleanly &&
        !aborted &&
        lastTriage &&
        projectRoot
      ) {
        void PersistentAgentMemory.saveCheckpoint(projectRoot, {
          updatedAt: Date.now(),
          userGoal: lastTriage.user_goal || lastProcessedRequest,
          intent: lastTriage.intent,
          complexity: lastTriage.complexity,
          pendingTasks: lastPlanTasks.map((t) => ({
            id: t.id,
            title: t.title,
            filePath: t.filePath,
            status: t.status,
          })),
          changedFiles: [...new Set(changedFiles)].slice(-30),
          openErrors: lastOpenErrors.slice(-5),
          note: "Unfinished agent run — use 이어하기 / continue to resume.",
        }, options?.chatId).catch(() => {});
      }
      // RunTransaction is committed by the UI (Keep All) or on new goal shift, not here.
      if (this.activeContext === currentContext) {
        this.activeContext = null;
      }
    }
  }

  /** Prevent tool output from injecting fake XML tool_call / tool_response tags into the next prompt */
  private static escapeToolPayload(text: string): string {
    const raw = text ?? "";
    // CDATA cannot contain ]]> ? split if present
    const safe = raw.replace(/]]>/g, "]]]]><![CDATA[>");
    return `<![CDATA[${safe}]]>`;
  }

  private extractHistoryHints(chatHistory: ChatHistoryMessage[]): {
    attachedPaths?: string[];
    changedFiles?: string[];
    mentionedPaths?: string[];
  } {
    const attachedPaths: string[] = [];
    const changedFiles: string[] = [];
    const mentionedPaths: string[] = [];
    const pathRe =
      /([\w./\\-]+\.(?:ts|tsx|js|jsx|py|rs|css|html|json|md|toml|yml|yaml))/gi;
    for (const m of chatHistory.slice(-10)) {
      const attached = m.content.match(/\[Attached paths?:([^\]]+)\]/i);
      if (attached) {
        attachedPaths.push(
          ...attached[1].split(",").map((s) => s.trim()).filter(Boolean)
        );
      }
      const changed = m.content.match(/\[Changed files?:([^\]]+)\]/i);
      if (changed) {
        changedFiles.push(
          ...changed[1].split(",").map((s) => s.trim()).filter(Boolean)
        );
      }
      const injected = m.content.match(/relative path "([^"]+)"/gi);
      if (injected) {
        for (const hit of injected) {
          const mm = hit.match(/"([^"]+)"/);
          if (mm) mentionedPaths.push(mm[1]);
        }
      }
      let pathMatch: RegExpExecArray | null;
      const re = new RegExp(pathRe.source, "gi");
      while ((pathMatch = re.exec(m.content)) !== null) {
        mentionedPaths.push(pathMatch[1]);
      }
    }
    const digest = DialogueMemory.getDigest();
    return {
      attachedPaths: attachedPaths.slice(-8),
      changedFiles: [
        ...changedFiles,
        ...digest.recentChangedFiles,
      ].slice(-12),
      mentionedPaths: [
        ...mentionedPaths,
        ...digest.activeTargets,
      ].slice(-12),
    };
  }
}

export function mutationTargetPaths(
  toolName: string,
  args: Record<string, string>,
  projectRoot: string
): string[] {
  const rawPaths =
    toolName === "rename_file" || toolName === "move_file"
      ? [args.old_path, args.new_path, args.path]
      : [args.path];
  const resolved = rawPaths
    .filter((path): path is string => Boolean(path?.trim()))
    .map((path) => PathResolver.resolvePath(path, projectRoot));
  return [...new Set(resolved)];
}

function abortAwareDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Agent run aborted.", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("Agent run aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
