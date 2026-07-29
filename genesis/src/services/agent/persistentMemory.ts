import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { DialogueMemory, DialogueTurnSnapshot } from "./dialogueMemory";
import { ensurePrivateProjectStateDirectory } from "./privateProjectState";

const MEMORY_REL = ".genesis/memory.json";
const CHECKPOINT_REL = ".genesis/checkpoint.json";

export interface AgentCheckpoint {
  updatedAt: number;
  userGoal: string;
  intent: string;
  complexity: string;
  pendingTasks: Array<{ id: string; title: string; filePath?: string; status: string }>;
  changedFiles: string[];
  openErrors: string[];
  note?: string;
}

interface ThreadDialogueBlob {
  turns: unknown[];
  updatedAt?: number;
}

function isLegacyDialogueRoot(parsed: Record<string, unknown>): boolean {
  return Array.isArray(parsed.turns);
}

function isLegacyCheckpointRoot(parsed: Record<string, unknown>): boolean {
  return (
    typeof parsed.updatedAt === "number" &&
    Array.isArray(parsed.pendingTasks) &&
    !Object.keys(parsed).some((k) => k !== "updatedAt" && typeof parsed[k] === "object" && parsed[k] !== null && "pendingTasks" in (parsed[k] as object))
  );
}

/**
 * Persist dialogue memory + run checkpoints under the project `.genesis/` folder
 * so "이어하기" / restart keeps context (Cursor-like memory).
 *
 * Storage is per-chatId only. Legacy root-level `{ turns }` / single-checkpoint
 * shapes are never hydrated into a different thread (cross-chat contamination).
 */
export class PersistentAgentMemory {
  static async loadDialogue(projectRoot: string | null | undefined, chatId?: string): Promise<void> {
    if (!projectRoot || !chatId) {
      DialogueMemory.clear();
      return;
    }
    try {
      const abs = PathResolver.resolvePath(MEMORY_REL, projectRoot);
      const raw = await FileSystemService.readFile(abs);
      const parsed = JSON.parse(raw) as Record<string, unknown>;

      // One-shot migrate: stash orphan legacy under a non-auto-loaded key, never apply to chatId.
      if (isLegacyDialogueRoot(parsed) && !parsed[chatId]) {
        const migrated = {
          _legacy: { turns: parsed.turns, updatedAt: Date.now() },
        };
        await FileSystemService.writeFile(abs, JSON.stringify(migrated, null, 2));
        DialogueMemory.clear();
        return;
      }

      const threadData = parsed[chatId] as ThreadDialogueBlob | undefined;
      if (threadData && Array.isArray(threadData.turns)) {
        DialogueMemory.hydrate(threadData.turns as DialogueTurnSnapshot[]);
      } else {
        DialogueMemory.clear();
      }
    } catch {
      DialogueMemory.clear();
    }
  }

  static async saveDialogue(projectRoot: string | null | undefined, chatId?: string): Promise<void> {
    if (!projectRoot || !chatId) return;
    try {
      await this.ensureDir(projectRoot);
      const abs = PathResolver.resolvePath(MEMORY_REL, projectRoot);
      let parsed: Record<string, unknown> = {};
      try {
        const raw = await FileSystemService.readFile(abs);
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        /* ignore */
      }

      // Strip legacy root fields so they cannot re-contaminate future loads.
      if (isLegacyDialogueRoot(parsed)) {
        const legacyTurns = parsed.turns;
        delete parsed.turns;
        delete parsed.updatedAt;
        if (!parsed._legacy && Array.isArray(legacyTurns)) {
          parsed._legacy = { turns: legacyTurns, updatedAt: Date.now() };
        }
      }

      parsed[chatId] = { turns: DialogueMemory.exportTurns(), updatedAt: Date.now() };
      await FileSystemService.writeFile(abs, JSON.stringify(parsed, null, 2));
    } catch (err) {
      console.warn("[PersistentAgentMemory] saveDialogue failed:", err);
    }
  }

  static async saveCheckpoint(
    projectRoot: string | null | undefined,
    cp: AgentCheckpoint,
    chatId?: string
  ): Promise<void> {
    if (!projectRoot || !chatId) return;
    try {
      await this.ensureDir(projectRoot);
      const abs = PathResolver.resolvePath(CHECKPOINT_REL, projectRoot);
      let parsed: Record<string, unknown> = {};
      try {
        const raw = await FileSystemService.readFile(abs);
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        /* ignore */
      }

      if (isLegacyCheckpointRoot(parsed)) {
        parsed = { _legacy: { ...parsed } };
      }

      parsed[chatId] = cp;
      await FileSystemService.writeFile(abs, JSON.stringify(parsed, null, 2));
    } catch (err) {
      console.warn("[PersistentAgentMemory] saveCheckpoint failed:", err);
    }
  }

  static async loadCheckpoint(
    projectRoot: string | null | undefined,
    chatId?: string
  ): Promise<AgentCheckpoint | null> {
    if (!projectRoot || !chatId) return null;
    try {
      const abs = PathResolver.resolvePath(CHECKPOINT_REL, projectRoot);
      const raw = await FileSystemService.readFile(abs);
      const parsed = JSON.parse(raw) as Record<string, unknown>;

      // Never return legacy whole-file CP for an arbitrary chatId.
      if (isLegacyCheckpointRoot(parsed)) {
        return null;
      }

      const threadCp = parsed[chatId];
      if (
        threadCp &&
        typeof threadCp === "object" &&
        threadCp !== null &&
        typeof (threadCp as AgentCheckpoint).updatedAt === "number"
      ) {
        return threadCp as AgentCheckpoint;
      }
      return null;
    } catch {
      return null;
    }
  }

  static async clearCheckpoint(projectRoot: string | null | undefined, chatId?: string): Promise<void> {
    if (!projectRoot) return;
    try {
      const abs = PathResolver.resolvePath(CHECKPOINT_REL, projectRoot);
      if (chatId) {
        let parsed: Record<string, unknown> = {};
        try {
          const raw = await FileSystemService.readFile(abs);
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }

        if (isLegacyCheckpointRoot(parsed)) {
          // Drop unscoped legacy so it cannot resume into any thread.
          await FileSystemService.writeFile(abs, JSON.stringify({}, null, 2));
          return;
        }

        if (parsed[chatId]) {
          delete parsed[chatId];
          await FileSystemService.writeFile(abs, JSON.stringify(parsed, null, 2));
        }
      } else {
        await FileSystemService.deleteFile(abs);
      }
    } catch {
      /* ignore */
    }
  }

  /** Remove both dialogue + checkpoint entries for a deleted chat thread. */
  static async purgeThread(projectRoot: string | null | undefined, chatId?: string): Promise<void> {
    if (!projectRoot || !chatId) return;
    await this.clearCheckpoint(projectRoot, chatId);
    try {
      const abs = PathResolver.resolvePath(MEMORY_REL, projectRoot);
      const raw = await FileSystemService.readFile(abs);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed[chatId]) {
        delete parsed[chatId];
        await FileSystemService.writeFile(abs, JSON.stringify(parsed, null, 2));
      }
    } catch {
      /* ignore */
    }
  }

  static formatCheckpointForPrompt(cp: AgentCheckpoint): string {
    return [
      "## RESUME CHECKPOINT (continue unfinished work)",
      `- Goal: ${cp.userGoal}`,
      `- Intent/complexity: ${cp.intent} / ${cp.complexity}`,
      `- Changed files: ${cp.changedFiles.join(", ") || "(none)"}`,
      cp.openErrors.length
        ? `- Recent errors: ${cp.openErrors.slice(-3).join(" | ")}`
        : "",
      "### Pending tasks",
      ...cp.pendingTasks.map(
        (t) => `- [${t.status}] ${t.title}${t.filePath ? ` (${t.filePath})` : ""}`
      ),
      cp.note ? `Note: ${cp.note}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private static async ensureDir(projectRoot: string): Promise<void> {
    try {
      await ensurePrivateProjectStateDirectory(projectRoot);
    } catch {
      /* may already exist */
    }
  }
}
