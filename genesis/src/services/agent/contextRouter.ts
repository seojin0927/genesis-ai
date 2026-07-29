import { WorkspaceStateMachine } from "./workspaceState";
import { Workspace } from "../project/workspace";
import { ProjectManager } from "../project/projectManager";
import { PathResolver } from "../filesystem/pathResolver";
import { DialogueMemory } from "./dialogueMemory";

export interface ContextRouterHints {
  /** Paths attached on the previous user turn */
  attachedPaths?: string[];
  /** Files changed by the previous assistant turn */
  changedFiles?: string[];
  /** Paths mentioned in recent chat body */
  mentionedPaths?: string[];
}

export interface ResolvedReferent {
  kind: string;
  name: string;
  relativePath: string;
  confidence: "high" | "medium" | "low";
  source: string;
}

/**
 * Resolves coreferences and enriches short follow-ups with dialogue context.
 */
export class ContextRouter {
  /**
   * Processes the raw user request: resolve pronouns, inject dialogue memory,
   * and expand elliptical follow-ups ("계속", "그것도") into explicit goals.
   */
  static processRequest(request: string, hints?: ContextRouterHints): string {
    const trimmed = request.trim();
    const digest = DialogueMemory.getDigest();
    const parts: string[] = [];

    // Always attach compact dialogue memory when prior turns exist
    const memBlock = DialogueMemory.formatForPrompt();
    if (memBlock && (this.detectCoreference(trimmed) || this.isEllipticalFollowUp(trimmed))) {
      parts.push(memBlock);
    }

    if (this.detectCoreference(trimmed) || this.isEllipticalFollowUp(trimmed)) {
      const resolved = this.resolveReferent(trimmed, hints);
      if (resolved) {
        parts.push(
          `[Context Injected: The user is referring to the ${resolved.kind} ` +
            `"${resolved.name}" at relative path "${resolved.relativePath}" ` +
            `(source=${resolved.source}, confidence=${resolved.confidence})]`
        );
      } else if (digest.activeTargets.length) {
        parts.push(
          `[Context Injected: Pronoun unresolved — candidate targets from dialogue: ` +
            `${digest.activeTargets.slice(0, 5).join(", ")}]`
        );
      }

      // Expand ultra-short follow-ups into an explicit goal carry-over
      if (this.isEllipticalFollowUp(trimmed) && digest.lastGoal) {
        parts.push(
          `[Goal Continuity: Continue the previous user goal — "${digest.lastGoal}". ` +
            `Apply this new instruction as a delta: "${trimmed}"]`
        );
      }
    }

    // Implicit "same files" when user names no path but mentions edit verbs
    if (
      !this.hasExplicitPath(trimmed) &&
      this.hasActionVerb(trimmed) &&
      digest.activeTargets.length > 0 &&
      !parts.some((p) => p.includes("Context Injected"))
    ) {
      parts.push(
        `[Implicit Targets: No path in message — prefer recent targets: ` +
          `${digest.activeTargets.slice(0, 4).join(", ")}]`
      );
    }

    if (parts.length === 0) return request;
    return parts.join("\n") + "\n" + request;
  }

  static isCoreference(text: string): boolean {
    return this.detectCoreference(text) || this.isEllipticalFollowUp(text);
  }

  static hasExplicitPath(text: string): boolean {
    return /[\w./\\-]+\.(?:ts|tsx|js|jsx|py|rs|css|html|json|md|toml|yml|yaml)\b/i.test(
      text
    );
  }

  static hasActionVerb(text: string): boolean {
    return /(수정|고쳐|바꿔|변경|추가|삭제|구현|만들어|리팩터|고쳐줘|fix|change|update|add|remove|implement|refactor|delete)/i.test(
      text
    );
  }

  /** Short follow-ups that inherit the previous goal */
  static isEllipticalFollowUp(text: string): boolean {
    const t = text.trim();
    if (t.length > 80) return false;
    return /^(계속|이어서|마저|다시|또|그것?도|그거도|똑같이|same|again|continue|keep going|더|한\s*번\s*더|please|응|ㅇㅇ|어|네)([\s!?.]*|$)/i.test(
      t
    ) || /^(그거|저거|그것|저것|이거)\s*(도|만|부터|을|를|은|는)?\s*(고쳐|수정|바꿔|해|줘|봐)?/i.test(t);
  }

  private static resolveReferent(
    request: string,
    hints?: ContextRouterHints
  ): ResolvedReferent | null {
    const root = ProjectManager.getActiveRoot() || "";
    const toRel = (p: string) => {
      const norm = p.replace(/\\/g, "/");
      if (!root) return norm;
      try {
        return PathResolver.makeRelative(norm, root).replace(/\\/g, "/");
      } catch {
        return norm;
      }
    };

    const candidates: Array<ResolvedReferent & { score: number }> = [];
    const push = (
      path: string,
      source: string,
      score: number,
      confidence: ResolvedReferent["confidence"]
    ) => {
      if (!path) return;
      const relativePath = toRel(path);
      candidates.push({
        kind: "file",
        name: relativePath.split("/").pop() || relativePath,
        relativePath,
        confidence,
        source,
        score,
      });
    };

    // Ranked sources: explicit "이 파일" → attachments → changed → dialogue → WSM → active tab
    if (/이 파일|this file|현재 파일|current file|열린 파일/i.test(request)) {
      const active = Workspace.getActiveTab()?.path;
      if (active) push(active, "active_tab_explicit", 100, "high");
    }

    for (const p of hints?.attachedPaths || []) push(p, "attached", 90, "high");
    for (const p of hints?.changedFiles || []) push(p, "changed", 85, "high");

    const digest = DialogueMemory.getDigest();
    for (const p of digest.recentChangedFiles) push(p, "dialogue_changed", 80, "high");
    for (const p of digest.activeTargets) push(p, "dialogue_target", 70, "medium");

    for (const p of hints?.mentionedPaths || []) push(p, "mentioned", 60, "medium");

    const recentEntities = WorkspaceStateMachine.getRecentEntities(5);
    for (const e of recentEntities) {
      push(
        e.absolute_path,
        `wsm_${e.status}`,
        e.status === "modified" || e.status === "created" ? 75 : 55,
        e.status === "modified" || e.status === "created" ? "high" : "medium"
      );
    }

    // Folder-specific deixis
    if (/그 폴더|저 폴더|that folder|this folder|그 디렉토리/i.test(request)) {
      const dir = recentEntities.find((e) => e.entity_type === "directory");
      if (dir) {
        return {
          kind: "directory",
          name: dir.name,
          relativePath: toRel(dir.absolute_path),
          confidence: "high",
          source: "wsm_directory",
        };
      }
    }

    if (candidates.length === 0) {
      const recent = WorkspaceStateMachine.getMostRecentEntity();
      if (recent) {
        return {
          kind: recent.entity_type,
          name: recent.name,
          relativePath: toRel(recent.absolute_path),
          confidence: "medium",
          source: "wsm_latest",
        };
      }
      return null;
    }

    // Prefer path mentioned by basename in the request
    const lower = request.toLowerCase();
    for (const c of candidates) {
      if (c.name && lower.includes(c.name.toLowerCase())) c.score += 25;
    }

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    return {
      kind: best.kind,
      name: best.name,
      relativePath: best.relativePath,
      confidence: best.confidence,
      source: best.source,
    };
  }

  private static detectCoreference(text: string): boolean {
    const corefPatterns = [
      /그 폴더/i,
      /저 폴더/i,
      /그 디렉토리/i,
      /이 디렉토리/i,
      /그 파일/i,
      /저 파일/i,
      /이 파일/i,
      /열린 파일/i,
      /현재 파일/i,
      /거기에/i,
      /그곳에/i,
      /이곳에/i,
      /거기/i,
      /그거/i,
      /저거/i,
      /그것/i,
      /저것/i,
      /이거/i,
      /전에/i,
      /위에 말한/i,
      /위에서/i,
      /계속해/i,
      /계속\s/i,
      /이어서/i,
      /마저/i,
      /방금 수정한/i,
      /방금 고친/i,
      /방금 만든/i,
      /방금 생성한/i,
      /방금 그거/i,
      /아까 그거/i,
      /아까\s/i,
      /이전(에|의)?/i,
      /직전/i,
      /같은\s*(파일|곳|거)/i,
      /동일/i,
      /that folder/i,
      /this folder/i,
      /that directory/i,
      /that file/i,
      /this file/i,
      /the same/i,
      /in it/i,
      /\b(?:go|edit|look|open|navigate|check|fix|in|over|right|start|from)\s+there\b/i,
      /\bthere\s+(?:in it|inside|in the file|in that)\b/i,
      /continue\b/i,
      /keep going/i,
      /\bit\b/i,
      /\bthem\b/i,
      /\bthose\b/i,
    ];

    return corefPatterns.some((pattern) => pattern.test(text));
  }
}
