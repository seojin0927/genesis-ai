import { ChatHistoryMessage, LLMProviderService } from "../llmProviderService";
import { Workspace } from "../project/workspace";
import { ProjectManager } from "../project/projectManager";
import { PathResolver } from "../filesystem/pathResolver";
import { ContextRouter } from "./contextRouter";
import { DialogueMemory } from "./dialogueMemory";
import { WorkspaceStateMachine } from "./workspaceState";
import { AgentTier } from "./modelTier";
import { QualityTier, resolveQualityTier, stripEliteIncompatibleConstraints } from "./qualityTier";
import type { ModelCallObserver } from "./observability";
import { shouldUseLlmTriage } from "./executionPolicy";

export type AgentIntent =
  | "chat"
  | "explain"
  | "edit"
  | "implement"
  | "refactor"
  | "debug"
  | "explore";

export type AgentComplexity =
  | "trivial"
  | "single_file"
  | "multi_file"
  | "architectural";

export interface IntentTriageResult {
  intent: AgentIntent;
  complexity: AgentComplexity;
  needs_tools: boolean;
  skip_planner: boolean;
  target_files: string[];
  constraints: string[];
  rationale: string;
  /** Resolved quality tier: elite (default for implement), product (edit/debug), spike (explicit) */
  quality_tier: QualityTier;
  /** Normalized goal for dialogue memory / anchors */
  user_goal?: string;
  /** True if a completely new domain/goal was detected compared to the previous turn */
  shift?: boolean;
}

const CHAT_PATTERNS =
  /^(안녕|안녕하세요|헬로|hello|hi|hey|고마워|감사|thanks|thank you|뭐야|누구|너는|who are you|what can you)[\s!?.]*$/i;

const EXPLAIN_PATTERNS =
  /(설명|알려|뭐지|어떻게 동작|what is|how does|explain|왜|why|무슨 뜻)/i;

const EDIT_PATTERNS =
  /(수정|고쳐|바꿔|변경|고쳐줘|fix|change|update|rename|삭제|지워|delete|remove)/i;

const IMPLEMENT_PATTERNS =
  /(만들|구현|추가|생성|작성|create|implement|add|build|write|새 파일)/i;

/** App / sim / dashboard / from-scratch — architectural. */
const ARCHITECTURAL_PATTERNS =
  /(앱|시뮬레이터|대시보드|게임|프로젝트|고성능|아키텍처|from scratch|처음부터|scaffold)/i;

/** Multi-file feature work that is not necessarily full architecture. */
const FEATURE_BUILD_PATTERNS =
  /(페이지|로그인|회원가입|전체|기능|feature|app|page|simulator|dashboard|from scratch|처음부터)/i;

/** Small UI component scope — multi_file, not architectural. */
const UI_COMPONENT_PATTERNS =
  /(컴포넌트|UI\s*컴포넌트|component|버튼|카드|모달|사이드바|헤더)/i;

const REFACTOR_PATTERNS =
  /(리팩터|리팩토링|정리|개선|최적화|refactor|cleanup|optimize)/i;

const DEBUG_PATTERNS =
  /(버그|오류|에러|안돼|실패|고쳐|debug|error|bug|fix|crash|스택|stack)/i;

const PATH_IN_TEXT =
  /([\w./\\-]+\.(?:ts|tsx|js|jsx|py|rs|css|html|json|md|toml|yml|yaml))/gi;

const CONSTRAINT_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /테스트\s*(는|를)?\s*(건드리지\s*마|유지|깨지\s*않)/i, label: "Do not break existing tests" },
  { re: /기존\s*(API|인터페이스|시그니처).*(유지|바꾸지\s*마)/i, label: "Preserve existing public API/signatures" },
  { re: /(타입스크립트|typescript).*(에러|strict)/i, label: "Keep TypeScript strict / no type errors" },
  { re: /성능|느려지|optimize|perf/i, label: "Prefer performance-conscious changes" },
  { re: /최소|minimal|작게|작은\s*변경/i, label: "Minimal diff — change only what is required" },
  { re: /주석\s*(달지\s*마|없이)|no\s*comments/i, label: "Avoid adding comments" },
  { re: /한국어|korean/i, label: "Respond / UI copy in Korean when applicable" },
  { re: /영어|english/i, label: "Respond / UI copy in English when applicable" },
  { re: /뒤로\s*호환|breaking\s*change\s*(없|no)/i, label: "No breaking changes" },
];

/**
 * Fast intent triage: rule-based first, LLM JSON for ambiguous / coref / elliptical.
 */
export class IntentRouter {
  static async triage(
    request: string,
    chatHistory: ChatHistoryMessage[] = [],
    model?: string,
    _tier?: AgentTier,
    observeModelCall?: ModelCallObserver
  ): Promise<IntentTriageResult> {
    // Strip injected context headers for raw-intent signals, keep full text for LLM
    const rawUserLine = request
      .split("\n")
      .filter((l) => !l.startsWith("[") && !l.startsWith("## "))
      .join("\n")
      .trim() || request.trim();
    const trimmed = request.trim();
    const activePath = Workspace.getActiveTab()?.path;
    const digest = DialogueMemory.getDigest();
    const isCoref = ContextRouter.isCoreference(rawUserLine) || ContextRouter.isCoreference(trimmed);
    const isElliptical = ContextRouter.isEllipticalFollowUp(rawUserLine);

    let shift = false;
    if (!isCoref && !isElliptical && digest.lastGoal) {
      const tokensReq = rawUserLine.toLowerCase().split(/[\s?!.,]+/).filter(t => t.length > 1);
      const tokensGoal = digest.lastGoal.toLowerCase().split(/[\s?!.,]+/).filter(t => t.length > 1);
      if (tokensReq.length > 0 && tokensGoal.length > 0) {
        let shared = 0;
        for (const t of tokensReq) {
          if (tokensGoal.some(g => g.includes(t) || t.includes(g))) shared++;
        }
        if (shared / tokensReq.length < 0.25) shift = true;
      }
    }

    // On goal shift, do not reuse prior chat/memory/active-tab paths.
    const historyTargets = shift ? [] : this.extractTargetsFromHistory(chatHistory);
    const memoryTargets = shift ? [] : [
      ...digest.recentChangedFiles,
      ...digest.activeTargets,
    ];
    const activeFallback = activePath && !shift ? [activePath] : [];

    const ruleResult = this.ruleBasedTriage(
      rawUserLine,
      activePath,
      [...memoryTargets, ...historyTargets],
      isCoref || isElliptical
    );
    const rawConstraints = [
      ...new Set([
        ...ruleResult.constraints,
        ...this.extractConstraints(rawUserLine),
        ...(shift ? [] : digest.recentConstraints.slice(0, 4)),
      ]),
    ];
    const qualityTier = resolveQualityTier(rawUserLine, ruleResult.intent);
    ruleResult.quality_tier = qualityTier;
    ruleResult.constraints = stripEliteIncompatibleConstraints(rawConstraints, qualityTier);
    ruleResult.user_goal = this.normalizeGoal(rawUserLine, shift ? "" : digest.lastGoal, isElliptical);
    ruleResult.shift = shift;

    const mergeTargets = (primary: string[], fallback: string[]) =>
      this.normalizeTargets(
        primary.length ? primary : fallback.length ? fallback : ruleResult.target_files
      );

    // Coreference / elliptical follow-ups: prefer LLM with dialogue memory
    if (isCoref || isElliptical) {
      try {
        const llm = await this.llmTriage(
          trimmed,
          chatHistory,
          activePath,
          model,
          ruleResult.user_goal,
          observeModelCall
        );
        const result: IntentTriageResult = {
          ...llm,
          needs_tools: llm.intent === "chat" && !isCoref ? llm.needs_tools : true,
          target_files: mergeTargets(llm.target_files, [
            ...ruleResult.target_files,
            ...memoryTargets,
          ]),
          constraints: stripEliteIncompatibleConstraints(
            [...new Set([...ruleResult.constraints, ...llm.constraints])],
            ruleResult.quality_tier
          ),
          quality_tier: ruleResult.quality_tier,
          user_goal: ruleResult.user_goal,
          rationale: `문맥 triage: ${llm.rationale}`,
          shift: ruleResult.shift,
        };
        if (result.intent === "chat" && (isCoref || isElliptical)) {
          result.intent = ruleResult.intent === "chat" ? "edit" : ruleResult.intent;
          result.needs_tools = true;
        }
        return this.hardenAgainstDemotion(ruleResult, result, rawUserLine);
      } catch {
        return {
          ...ruleResult,
          needs_tools: true,
          intent: ruleResult.intent === "chat" ? "edit" : ruleResult.intent,
          rationale: "문맥 — 규칙 폴백 (도구 필요)",
        };
      }
    }

    // Clear greeting only
    if (
      (ruleResult.intent === "chat" || ruleResult.intent === "explain") &&
      !ruleResult.needs_tools &&
      CHAT_PATTERNS.test(rawUserLine)
    ) {
      return {
        ...ruleResult,
        target_files: this.normalizeTargets(ruleResult.target_files),
      };
    }

    // Explain without mutation verbs — may skip LLM
    if (
      ruleResult.intent === "explain" &&
      !ruleResult.needs_tools &&
      !EDIT_PATTERNS.test(rawUserLine) &&
      !IMPLEMENT_PATTERNS.test(rawUserLine)
    ) {
      return {
        ...ruleResult,
        target_files: this.normalizeTargets(ruleResult.target_files),
      };
    }

    const useLlmTriage = shouldUseLlmTriage({
      intent: ruleResult.intent,
      complexity: ruleResult.complexity,
      isCoreference: isCoref,
      isElliptical,
      hasExplicitPath: ContextRouter.hasExplicitPath(rawUserLine),
      hasPriorGoal: !!digest.lastGoal,
      goalShift: shift,
      requestLength: rawUserLine.length,
    });
    if (!useLlmTriage) {
      return {
        ...ruleResult,
        target_files: this.normalizeTargets(ruleResult.target_files),
        rationale: `${ruleResult.rationale} | deterministic triage`,
      };
    }

    // Short / underspecified requests with prior dialogue → always LLM
    const underspecified =
      rawUserLine.length < 100 &&
      !ContextRouter.hasExplicitPath(rawUserLine) &&
      !!digest.lastGoal;

    if (
      !underspecified &&
      (ruleResult.complexity === "trivial" ||
        (ruleResult.complexity === "single_file" &&
          ruleResult.needs_tools &&
          ContextRouter.hasExplicitPath(rawUserLine)))
    ) {
      return {
        ...ruleResult,
        target_files: this.normalizeTargets(ruleResult.target_files),
      };
    }

    // Clear "구현/만들" verbs: trust rule intent; LLM may still enrich targets
    // but must not demote implement → edit/single_file (seen in post-fix logs).
    if (
      ruleResult.intent === "implement" &&
      IMPLEMENT_PATTERNS.test(rawUserLine) &&
      !isCoref &&
      !isElliptical
    ) {
      try {
        const llm = await this.llmTriage(
          trimmed,
          chatHistory,
          activePath,
          model,
          ruleResult.user_goal,
          observeModelCall
        );
        const merged: IntentTriageResult = {
          ...llm,
          target_files: mergeTargets(llm.target_files, [
            ...historyTargets,
            ...memoryTargets,
            ...activeFallback,
          ]),
          constraints: stripEliteIncompatibleConstraints(
            [...new Set([...ruleResult.constraints, ...llm.constraints])],
            ruleResult.quality_tier
          ),
          quality_tier: ruleResult.quality_tier,
          user_goal: ruleResult.user_goal || llm.user_goal,
          shift: ruleResult.shift,
        };
        return this.hardenAgainstDemotion(ruleResult, merged, rawUserLine);
      } catch {
        return {
          ...ruleResult,
          target_files: this.normalizeTargets(ruleResult.target_files),
        };
      }
    }

    try {
      const llm = await this.llmTriage(
        trimmed,
        chatHistory,
        activePath,
        model,
        ruleResult.user_goal,
        observeModelCall
      );
      const merged: IntentTriageResult = {
        ...llm,
        target_files: mergeTargets(llm.target_files, [
          ...historyTargets,
          ...memoryTargets,
          ...activeFallback,
        ]),
        constraints: stripEliteIncompatibleConstraints(
          [...new Set([...ruleResult.constraints, ...llm.constraints])],
          ruleResult.quality_tier
        ),
        quality_tier: ruleResult.quality_tier,
        user_goal: ruleResult.user_goal || llm.user_goal,
        shift: ruleResult.shift,
      };
      return this.hardenAgainstDemotion(ruleResult, merged, rawUserLine);
    } catch (err) {
      console.warn("[IntentRouter] LLM triage failed, using rules:", err);
      return {
        ...ruleResult,
        target_files: this.normalizeTargets(ruleResult.target_files),
      };
    }
  }

  /**
   * LLM triage often demotes "구현해줘" → edit/single_file when prior dialogue
   * left a lastGoal. Keep generative verbs as implement + multi_file.
   */
  private static hardenAgainstDemotion(
    rule: IntentTriageResult,
    llm: IntentTriageResult,
    rawUserLine: string
  ): IntentTriageResult {
    const withShift = (r: IntentTriageResult): IntentTriageResult => ({
      ...r,
      shift: rule.shift ?? r.shift,
    });

    const ruleSaysImplement =
      rule.intent === "implement" || IMPLEMENT_PATTERNS.test(rawUserLine);
    if (!ruleSaysImplement) return withShift(llm);

    const archDemoted =
      rule.complexity === "architectural" && llm.complexity !== "architectural";
    const demoted =
      llm.intent !== "implement" ||
      llm.complexity === "single_file" ||
      llm.complexity === "trivial" ||
      llm.skip_planner === true ||
      archDemoted;

    if (!demoted) {
      // Preserve rule architectural even when LLM already looks healthy
      if (rule.complexity === "architectural") {
        return withShift({
          ...llm,
          intent: "implement",
          complexity: "architectural",
          skip_planner: false,
          needs_tools: true,
        });
      }
      return withShift(llm);
    }

    return withShift({
      ...llm,
      intent: "implement",
      complexity: rule.complexity === "architectural" ? "architectural" : "multi_file",
      skip_planner: false,
      needs_tools: true,
      quality_tier: rule.quality_tier,
      constraints: stripEliteIncompatibleConstraints(llm.constraints, rule.quality_tier),
      rationale: `${llm.rationale || ""} | hardened: rule implement beats LLM demotion`.trim(),
    });
  }

  private static normalizeGoal(
    request: string,
    lastGoal: string,
    isElliptical: boolean
  ): string {
    if (isElliptical && lastGoal) {
      return `${lastGoal} | delta: ${request}`.slice(0, 800);
    }
    return request.slice(0, 800);
  }

  private static extractConstraints(request: string): string[] {
    const out: string[] = [];
    for (const { re, label } of CONSTRAINT_PATTERNS) {
      if (re.test(request)) out.push(label);
    }
    // Quoted must-keep phrases
    const quoted = request.match(/"([^"]{3,80})"|'([^']{3,80})'|「([^」]{3,80})」/g);
    if (quoted) {
      for (const q of quoted.slice(0, 3)) {
        out.push(`Honor quoted requirement: ${q}`);
      }
    }
    return out;
  }

  private static extractTargetsFromHistory(
    chatHistory: ChatHistoryMessage[]
  ): string[] {
    const found: string[] = [];
    const seen = new Set<string>();
    const push = (p: string) => {
      const key = p.replace(/\\/g, "/");
      if (!key || seen.has(key)) return;
      seen.add(key);
      found.push(key);
    };

    for (const m of chatHistory.slice(-10).reverse()) {
      const attached = m.content.match(/\[Attached paths?:([^\]]+)\]/i);
      if (attached) {
        for (const p of attached[1].split(",").map((s) => s.trim()).filter(Boolean)) {
          push(p);
        }
      }
      const changed = m.content.match(/\[Changed files?:([^\]]+)\]/i);
      if (changed) {
        for (const p of changed[1].split(",").map((s) => s.trim()).filter(Boolean)) {
          push(p);
        }
      }
      // Injected context paths from prior turns
      const injected = m.content.match(/relative path "([^"]+)"/gi);
      if (injected) {
        for (const hit of injected) {
          const m2 = hit.match(/"([^"]+)"/);
          if (m2) push(m2[1]);
        }
      }
      let pathMatch: RegExpExecArray | null;
      const re = new RegExp(PATH_IN_TEXT.source, "gi");
      while ((pathMatch = re.exec(m.content)) !== null) {
        push(pathMatch[1]);
      }
    }

    for (const e of WorkspaceStateMachine.getRecentEntities(6)) {
      push(e.absolute_path);
    }
    for (const p of DialogueMemory.getDigest().activeTargets) {
      push(p);
    }

    return found.slice(0, 12);
  }

  private static normalizeTargets(paths: string[]): string[] {
    const root = ProjectManager.getActiveRoot();
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of paths) {
      if (!raw) continue;
      let p = raw.replace(/\\/g, "/");
      if (root) {
        try {
          p = PathResolver.makeRelative(p, root).replace(/\\/g, "/");
        } catch {
          /* keep as-is */
        }
      }
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  }

  private static ruleBasedTriage(
    request: string,
    activePath: string | undefined,
    historyTargets: string[],
    isCoref: boolean
  ): IntentTriageResult {
    const target_files = [
      ...historyTargets,
      ...(activePath ? [activePath] : []),
    ].filter((v, i, a) => a.indexOf(v) === i);

    if (CHAT_PATTERNS.test(request) && !isCoref) {
      return {
        intent: "chat",
        complexity: "trivial",
        needs_tools: false,
        skip_planner: true,
        target_files,
        constraints: [],
        rationale: "단순 인사/대화",
        quality_tier: resolveQualityTier(request, "chat"),
      };
    }

    if (isCoref) {
      const dig = DialogueMemory.getDigest();
      const implCoref =
        IMPLEMENT_PATTERNS.test(request) ||
        (IMPLEMENT_PATTERNS.test(dig.lastGoal || "") &&
          /구현|만들|계속|이어서|마저/i.test(request));
      const resolvedIntent = implCoref
        ? "implement"
        : EDIT_PATTERNS.test(request)
          ? "edit"
          : dig.lastIntent === "implement"
            ? "implement"
            : "edit";
      return {
        intent: resolvedIntent,
        complexity:
          implCoref || target_files.length > 1 ? "multi_file" : "single_file",
        needs_tools: true,
        skip_planner: !implCoref && target_files.length <= 1,
        target_files,
        constraints: [],
        rationale: "코어퍼런스 follow-up — 도구 필요",
        quality_tier: resolveQualityTier(request, resolvedIntent),
      };
    }

    if (
      EXPLAIN_PATTERNS.test(request) &&
      !EDIT_PATTERNS.test(request) &&
      !IMPLEMENT_PATTERNS.test(request)
    ) {
      return {
        intent: "explain",
        complexity: "trivial",
        needs_tools: /파일|코드|이 함수|this file|this code|함수|컴포넌트/i.test(
          request
        ),
        skip_planner: true,
        target_files,
        constraints: [],
        rationale: "설명 요청",
        quality_tier: resolveQualityTier(request, "explain"),
      };
    }

    let intent: AgentIntent = "edit";
    const digest = DialogueMemory.getDigest();
    // "구현해줘" / "만들어줘" beats debug/fix heuristics when both appear
    if (IMPLEMENT_PATTERNS.test(request)) intent = "implement";
    else if (DEBUG_PATTERNS.test(request)) intent = "debug";
    else if (REFACTOR_PATTERNS.test(request)) intent = "refactor";
    else if (EDIT_PATTERNS.test(request)) intent = "edit";
    else if (/찾아|검색|어디|where|find|search|explore/i.test(request))
      intent = "explore";
    else if (/계속|이어서|마저|continue|keep going/i.test(request)) {
      // Resume unfinished implement goal from dialogue memory
      intent =
        digest.lastIntent === "implement" ||
        IMPLEMENT_PATTERNS.test(digest.lastGoal || "")
          ? "implement"
          : "edit";
    }

    const multiHint =
      /(여러|전체|프로젝트|모든|across|multiple|architecture|아키텍처|리팩터링 전체)/i.test(
        request
      );
    // Only treat an explicit path IN THE REQUEST as a single-file hint.
    // An open editor tab must NOT collapse "만들어줘" into single_file.
    const pathInRequest =
      /[\w./\\-]+\.(ts|tsx|js|jsx|py|rs|css|html|json)/i.test(request);
    const featureBuild =
      intent === "implement" &&
      (ARCHITECTURAL_PATTERNS.test(request) ||
        FEATURE_BUILD_PATTERNS.test(request) ||
        UI_COMPONENT_PATTERNS.test(request));

    const isTrivialEdit =
      !multiHint &&
      !featureBuild &&
      pathInRequest &&
      request.length < 120 &&
      /(고쳐|수정|바꿔|변경|fix|change|update|rename)/i.test(request);

    const quality_tier = resolveQualityTier(request, intent);

    let complexity: AgentComplexity = "multi_file";
    
    complexity = (multiHint || featureBuild || (intent === "implement" && ARCHITECTURAL_PATTERNS.test(request)))
      ? "multi_file"
      : isTrivialEdit
        ? "trivial"
        : pathInRequest && intent !== "implement"
          ? "single_file"
          : intent === "implement"
            ? "multi_file"
            : pathInRequest
              ? "single_file"
              : "multi_file";
    
    // Explicit architecture check
    if (intent === "implement" && ARCHITECTURAL_PATTERNS.test(request)) {
      complexity = "architectural";
    }

    return {
      intent,
      complexity,
      needs_tools: true,
      skip_planner: complexity === "trivial" || complexity === "single_file",
      target_files,
      constraints: [],
      quality_tier,
      rationale: `규칙 기반: ${intent}/${complexity}`,
    };
  }

  private static async llmTriage(
    request: string,
    chatHistory: ChatHistoryMessage[],
    activePath: string | undefined,
    model?: string,
    userGoal?: string,
    observeModelCall?: ModelCallObserver
  ): Promise<IntentTriageResult> {
    const digest = DialogueMemory.getDigest();
    const recent = chatHistory
      .slice(-8)
      .map((m) => {
        const role = m.role;
        // Prefer substance over huge tool dumps
        let body = m.content;
        if (body.length > 600) {
          body = body.slice(0, 400) + "\n…\n" + body.slice(-150);
        }
        return `${role}: ${body}`;
      })
      .join("\n");

    const wsm = WorkspaceStateMachine.getRecentEntities(5)
      .map((e) => `${e.status}:${e.name}`)
      .join(", ");

    const prompt = `You classify a coding-agent user turn. Reply ONLY with JSON (no markdown):
{
  "intent": "chat|explain|edit|implement|refactor|debug|explore",
  "complexity": "trivial|single_file|multi_file|architectural",
  "needs_tools": true,
  "skip_planner": true,
  "target_files": [],
  "constraints": [],
  "user_goal": "one sentence: what the user ultimately wants",
  "rationale": "one short sentence"
}
Rules:
- PROACTIVE ACTION MODE: If the user's conversation implies they want something built, fixed, modified, or added (e.g., "여기에 로그인 페이지가 있으면 좋겠는데?"), you MUST set needs_tools=true and intent=implement or edit. Do not just chat back.
- IMPLEMENT DEPTH: New features, apps, pages, simulators, UI modules → intent=implement, complexity=multi_file (or architectural), skip_planner=false. Do NOT collapse these to single_file.
- Resolve pronouns using DIALOGUE MEMORY and recent chat (그거/아까/이 파일/continue/it).
- Elliptical follow-ups inherit lastGoal; set needs_tools=true unless pure greeting.
- chat/explain without code changes: needs_tools=false, skip_planner=true, complexity=trivial
- single file tweak only ("이 파일만 고쳐", rename, small fix): skip_planner=true, complexity=single_file
- multi-file or architecture or any non-trivial implement: skip_planner=false, complexity=multi_file|architectural
- Active file being open does NOT mean single_file — ignore it unless the user names that path for a small edit
- target_files: project-relative paths only; prefer memory targets when user omits paths; for new features list every file that must be created
- constraints: extract ONLY constraints the user explicitly stated (do not invent "minimal diff")
Active file: ${activePath || "(none)"}
Normalized goal hint: ${userGoal || "(none)"}
DIALOGUE MEMORY:
- lastGoal: ${digest.lastGoal || "(none)"}
- lastIntent: ${digest.lastIntent || "(none)"}
- activeTargets: ${digest.activeTargets.join(", ") || "(none)"}
- recentChanged: ${digest.recentChangedFiles.join(", ") || "(none)"}
Workspace recent: ${wsm || "(none)"}
Thread:
${digest.threadSummary}
Recent chat:
${recent || "(none)"}
User request: ${JSON.stringify(request)}`;

    const systemPrompt = "Output valid JSON only. No markdown fences.";
    const startedAt = Date.now();
    let raw = "";
    try {
      const llmProvider = LLMProviderService;
      raw = await llmProvider.chat(prompt, systemPrompt, model, { profile: "triage" });
      observeModelCall?.({
        stage: "intent_router",
        startedAt,
        prompt: `${systemPrompt}\n${prompt}`,
        completion: raw,
        success: true,
      });
    } catch (error) {
      observeModelCall?.({
        stage: "intent_router",
        startedAt,
        prompt: `${systemPrompt}\n${prompt}`,
        completion: raw,
        success: false,
        error,
      });
      throw error;
    }

    let clean = raw.trim();
    if (clean.startsWith("```")) {
      clean = clean.replace(/^```(?:json)?/, "").replace(/```$/, "").trim();
    }
    // Extract first JSON object if model added prose
    const brace = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (brace >= 0 && end > brace) clean = clean.slice(brace, end + 1);
    const parsed = JSON.parse(clean);

    const intent = (parsed.intent || "edit") as AgentIntent;
    let complexity = (parsed.complexity ||
      (intent === "implement" ? "multi_file" : "single_file")) as AgentComplexity;

    const quality_tier = resolveQualityTier(request, intent);

    // Upgrade shallow triage for generative feature requests
    if (intent === "implement") {
      if (ARCHITECTURAL_PATTERNS.test(request)) {
        complexity = "architectural";
      } else if (
        (complexity === "single_file" || complexity === "trivial") &&
        (FEATURE_BUILD_PATTERNS.test(request) ||
          UI_COMPONENT_PATTERNS.test(request) ||
          IMPLEMENT_PATTERNS.test(request))
      ) {
        complexity = "multi_file";
      }
    }

    // Force needs_tools=true if the intent is implement/edit/refactor/debug, to prevent SLM mistakes
    let needs_tools = parsed.needs_tools;
    if (["implement", "edit", "refactor", "debug"].includes(intent)) {
      needs_tools = true;
    } else if (intent === "chat") {
      needs_tools = false;
    }
    if (needs_tools === undefined) needs_tools = true;

    // Never force-skip planner just because intent is implement/edit.
    // Only skip for trivial/single_file/multi_file tools-needed work (or chat-only).
    let skip_planner =
      !needs_tools ||
      complexity === "trivial" ||
      complexity === "single_file" ||
      complexity === "multi_file";
    if (complexity === "architectural") {
      skip_planner = false;
    }

    return {
      intent,
      complexity,
      needs_tools,
      skip_planner,
      target_files: Array.isArray(parsed.target_files)
        ? parsed.target_files.map(String)
        : activePath
          ? [activePath]
          : [],
      constraints: Array.isArray(parsed.constraints)
        ? parsed.constraints.map(String)
        : [],
      quality_tier,
      user_goal: String(parsed.user_goal || userGoal || ""),
      rationale: String(parsed.rationale || "LLM triage"),
    };
  }
}
