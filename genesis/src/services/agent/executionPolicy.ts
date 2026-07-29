import type { AgentComplexity, AgentIntent } from "./intentRouter";
import type { AgentTier } from "./modelTier";
import type { QualityTier } from "./qualityTier";

export interface TriageDecisionInput {
  intent: AgentIntent;
  complexity: AgentComplexity;
  isCoreference: boolean;
  isElliptical: boolean;
  hasExplicitPath: boolean;
  hasPriorGoal: boolean;
  goalShift: boolean;
  requestLength: number;
}

export interface ExecutionPolicy {
  useLlmPlanner: boolean;
  planningMode: "deterministic" | "model";
  maxPlanTasks: number;
  roleTaskCaps: {
    create: number;
    wire: number;
    verify: number;
  };
  softLoopLimit: number;
  hardLoopLimit: number;
  maxStagnantTurns: number;
  maxNoToolRetries: number;
  maxConnectionRetries: number;
  maxTruncationContinues: number;
  maxRepairRounds: number;
  gateRetryBudgets: {
    static_contract: number;
    diagnostics: number;
    build_test: number;
    final_contract: number;
  };
  contextBudgetChars: number;
  activeFileBudgetChars: number;
  relatedFileBudgetChars: number;
}

export interface ExecutionPolicyInput {
  tier: AgentTier;
  qualityTier: QualityTier;
  intent: AgentIntent;
  complexity: AgentComplexity;
  taskCount?: number;
  contextWindowTokens: number;
}

export function shouldUseLlmTriage(input: TriageDecisionInput): boolean {
  if (input.isCoreference || input.isElliptical) return true;
  if (input.goalShift) return false;
  if (
    input.intent === "implement" ||
    input.intent === "edit" ||
    input.intent === "debug" ||
    input.intent === "refactor"
  ) {
    return false;
  }
  if (input.hasExplicitPath) return false;
  return input.hasPriorGoal && input.requestLength < 100;
}

export function resolveExecutionPolicy(
  input: ExecutionPolicyInput
): ExecutionPolicy {
  const tasks = Math.max(1, input.taskCount ?? 1);
  const isSlm = input.tier === "slm";
  const mutating =
    input.intent === "implement" ||
    input.intent === "edit" ||
    input.intent === "debug" ||
    input.intent === "refactor";
  const architectural = input.complexity === "architectural";
  const useLlmPlanner = architectural || (input.tier === "full" && input.complexity === "multi_file");
  const planningMode = useLlmPlanner ? "model" : "deterministic";
  const maxPlanTasks = architectural ? (isSlm ? 10 : 14) : isSlm ? 7 : 10;
  
  const roleTaskCaps = {
    create: isSlm ? 10 : 15,
    wire: 2,
    verify: 1,
  };

  const estimatedWorkTurns = mutating ? tasks * 2 + 4 : 4;
  const softLoopLimit = Math.min(
    architectural ? 48 : 32,
    Math.max(10, estimatedWorkTurns)
  );
  const hardLoopLimit = Math.min(64, Math.max(softLoopLimit + 8, tasks * 3 + 10));

  const gateRetryBudgets = {
    static_contract: input.qualityTier === "elite" ? 2 : 1,
    diagnostics: input.qualityTier === "elite" ? 3 : 2,
    build_test: input.qualityTier === "elite" ? 2 : 0,
    final_contract: input.qualityTier === "elite" ? 1 : 0,
  };

  return {
    useLlmPlanner,
    planningMode,
    maxPlanTasks,
    roleTaskCaps,
    softLoopLimit,
    hardLoopLimit,
    maxStagnantTurns: 5,
    maxNoToolRetries: isSlm ? 2 : 3,
    maxConnectionRetries: 3,
    maxTruncationContinues: isSlm ? 2 : 3,
    // Elite needs more repair rounds for multi-file wire/create; continuity
    // still suppresses false FILE_MISSING terminals independently.
    maxRepairRounds: input.qualityTier === "elite" ? 3 : input.qualityTier === "product" ? 2 : 1,
    gateRetryBudgets,
    // Unified budget based on limits.contextWindowTokens (assuming 1 char ~ 0.3 tokens)
    // Convert token limit to roughly safe character count. E.g. 128k tokens -> ~380k chars.
    // Clamp to reasonable upper bounds.
    contextBudgetChars: Math.min(input.contextWindowTokens * 3, 300_000),
    activeFileBudgetChars: Math.min(input.contextWindowTokens * 1.5, 150_000),
    relatedFileBudgetChars: isSlm ? 1_200 : 2_500,
  };
}
