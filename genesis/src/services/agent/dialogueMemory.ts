/**
 * Cross-turn dialogue memory for the coding agent.
 * Captures goals, targets, and action summaries so short follow-ups
 * ("그거 고쳐", "계속", "아까 그 파일") resolve with high fidelity.
 */

export interface DialogueTurnSnapshot {
  userGoal: string;
  intent: string;
  targetFiles: string[];
  constraints: string[];
  assistantSummary?: string;
  changedFiles: string[];
  timestamp: number;
}

export interface DialogueDigest {
  lastGoal: string;
  lastIntent: string;
  activeTargets: string[];
  recentConstraints: string[];
  recentChangedFiles: string[];
  recentGoals: string[];
  threadSummary: string;
}

const MAX_TURNS = 12;

export class DialogueMemory {
  private static turns: DialogueTurnSnapshot[] = [];
  private static projectRoot: string | null = null;

  static bindProject(root: string | null) {
    const next = root || null;
    if (this.projectRoot && next && this.projectRoot !== next) {
      this.turns = [];
    }
    this.projectRoot = next;
  }

  static clear() {
    this.turns = [];
  }

  /** Restore turns from disk (project `.genesis/memory.json`). */
  static hydrate(turns: DialogueTurnSnapshot[]) {
    if (!Array.isArray(turns)) return;
    this.turns = turns
      .filter((t) => t && typeof t.userGoal === "string")
      .slice(-MAX_TURNS)
      .map((t) => ({
        userGoal: String(t.userGoal).slice(0, 800),
        intent: String(t.intent || "chat"),
        targetFiles: Array.isArray(t.targetFiles)
          ? t.targetFiles.filter(Boolean).slice(0, 12)
          : [],
        constraints: Array.isArray(t.constraints)
          ? t.constraints.slice(0, 8)
          : [],
        assistantSummary: t.assistantSummary
          ? String(t.assistantSummary).slice(0, 600)
          : undefined,
        changedFiles: Array.isArray(t.changedFiles)
          ? t.changedFiles.filter(Boolean).slice(0, 20)
          : [],
        timestamp: typeof t.timestamp === "number" ? t.timestamp : Date.now(),
      }));
  }

  static exportTurns(): DialogueTurnSnapshot[] {
    return this.turns.map((t) => ({ ...t, targetFiles: [...t.targetFiles], constraints: [...t.constraints], changedFiles: [...t.changedFiles] }));
  }

  static recordUserTurn(input: {
    userGoal: string;
    intent: string;
    targetFiles: string[];
    constraints?: string[];
  }) {
    const goal = (input.userGoal || "").trim().slice(0, 800);
    if (!goal) return;
    this.turns.push({
      userGoal: goal,
      intent: input.intent,
      targetFiles: [...new Set(input.targetFiles.filter(Boolean))].slice(0, 12),
      constraints: (input.constraints || []).slice(0, 8),
      changedFiles: [],
      timestamp: Date.now(),
    });
    if (this.turns.length > MAX_TURNS) {
      this.turns = this.turns.slice(-MAX_TURNS);
    }
  }

  static recordAssistantOutcome(input: {
    summary?: string;
    changedFiles?: string[];
  }) {
    const last = this.turns[this.turns.length - 1];
    if (!last) return;
    if (input.summary) last.assistantSummary = input.summary.slice(0, 600);
    if (input.changedFiles?.length) {
      last.changedFiles = [
        ...new Set([...last.changedFiles, ...input.changedFiles]),
      ].slice(0, 20);
    }
  }

  static getDigest(): DialogueDigest {
    const recent = this.turns.slice(-6);
    const activeTargets: string[] = [];
    const seen = new Set<string>();
    for (const t of [...recent].reverse()) {
      for (const f of [...t.changedFiles, ...t.targetFiles]) {
        const key = f.replace(/\\/g, "/");
        if (!seen.has(key)) {
          seen.add(key);
          activeTargets.push(key);
        }
      }
    }
    const recentConstraints = [
      ...new Set(recent.flatMap((t) => t.constraints)),
    ].slice(0, 10);
    const recentChangedFiles = [
      ...new Set(recent.flatMap((t) => t.changedFiles)),
    ].slice(0, 12);
    const recentGoals = recent.map((t) => t.userGoal).filter(Boolean);
    const last = recent[recent.length - 1];

    const threadSummary = recent
      .map((t, i) => {
        const files = [...t.targetFiles, ...t.changedFiles]
          .slice(0, 4)
          .join(", ");
        const asst = t.assistantSummary
          ? ` → ${t.assistantSummary.slice(0, 120)}`
          : "";
        return `${i + 1}. [${t.intent}] ${t.userGoal.slice(0, 160)}${
          files ? ` {${files}}` : ""
        }${asst}`;
      })
      .join("\n");

    return {
      lastGoal: last?.userGoal || "",
      lastIntent: last?.intent || "",
      activeTargets: activeTargets.slice(0, 10),
      recentConstraints,
      recentChangedFiles,
      recentGoals: recentGoals.slice(-4),
      threadSummary: threadSummary || "(no prior turns)",
    };
  }

  /** Compact block for system/user prompts */
  static formatForPrompt(): string {
    const d = this.getDigest();
    if (!d.lastGoal && !d.activeTargets.length) return "";
    return [
      "## DIALOGUE MEMORY (cross-turn — treat as ground truth for pronouns)",
      `- Last user goal: ${d.lastGoal || "(none)"}`,
      `- Last intent: ${d.lastIntent || "(none)"}`,
      `- Active targets: ${d.activeTargets.join(", ") || "(none)"}`,
      `- Recent changed files: ${d.recentChangedFiles.join(", ") || "(none)"}`,
      d.recentConstraints.length
        ? `- Carry-over constraints: ${d.recentConstraints.join("; ")}`
        : "",
      "### Thread",
      d.threadSummary,
    ]
      .filter(Boolean)
      .join("\n");
  }
}
