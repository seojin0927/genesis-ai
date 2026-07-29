/** Project-scoped chat threads with localStorage persistence (A1). */

export interface PersistedChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** Compact stream timeline (done diffs + text/meta). Streaming lines stripped on save. */
  blocks?: Array<Record<string, unknown>>;
  contextFiles?: Array<{
    path: string;
    type: "file" | "selection";
    content?: string;
    lines?: [number, number];
  }>;
  reasoning?: string;
  toolLogs?: Array<{
    type: string;
    message: string;
    toolName?: string;
    success?: boolean;
    agentRole?: string;
    timestamp: number;
  }>;
  tasks?: Array<{ id: string; title: string; status: string }>;
  planRationale?: string;
  intentSummary?: string;
  isDone?: boolean;
  isError?: boolean;
  isCancelled?: boolean;
  doneMessage?: string;
  verification?: {
    status: "running" | "passed" | "failed";
    summary: string;
    log?: string;
  };
  timestamp: number;
}

export interface ChatThread {
  id: string;
  title: string;
  isCustomTitle?: boolean;
  messages: PersistedChatMessage[];
  createdAt: number;
  updatedAt: number;
}

interface ChatStore {
  activeThreadId: string;
  threads: ChatThread[];
}

const MAX_THREADS = 30;
const MAX_MSG_CONTENT = 8000;
const MAX_TOOL_LOGS = 40;
const MAX_CTX_CONTENT = 2000;
const MAX_DIFF_LINES_PERSIST = 120;
const MAX_BLOCKS_PERSIST = 40;

function storageKey(projectRoot: string): string {
  return `genesis-chat-threads:${projectRoot.replace(/\\/g, "/")}`;
}

function compactBlocks(
  blocks: Array<Record<string, unknown>> | undefined
): Array<Record<string, unknown>> | undefined {
  if (!blocks?.length) return undefined;
  const out: Array<Record<string, unknown>> = [];
  for (const b of blocks.slice(-MAX_BLOCKS_PERSIST)) {
    if (b.kind === "diff") {
      const status = b.status === "streaming" ? "done" : b.status;
      const lines = Array.isArray(b.lines)
        ? (b.lines as unknown[]).slice(0, MAX_DIFF_LINES_PERSIST)
        : [];
      out.push({
        id: b.id,
        kind: "diff",
        rev: b.rev,
        file: b.file,
        language: b.language,
        lines,
        added: b.added,
        removed: b.removed,
        totalLines: b.totalLines,
        status,
        contentEpoch: b.contentEpoch,
        collapsed: false,
      });
    } else if (b.kind === "text") {
      out.push({
        ...b,
        text: String(b.text || "").slice(0, MAX_MSG_CONTENT),
        partial: false,
      });
    } else if (b.kind === "meta" || b.kind === "think") {
      out.push({ ...b, partial: false });
    }
  }
  return out.length ? out : undefined;
}

function truncateMessage(m: PersistedChatMessage): PersistedChatMessage {
  const blocks = compactBlocks(m.blocks as Array<Record<string, unknown>> | undefined);
  let content = (m.content || "").slice(0, MAX_MSG_CONTENT);
  // Diff-only turns: keep a short placeholder so history filters don't drop the message
  if (!content.trim() && blocks?.some((b) => b.kind === "diff")) {
    const files = blocks
      .filter((b) => b.kind === "diff")
      .map((b) => String(b.file || "").split(/[/\\]/).pop())
      .filter(Boolean)
      .slice(0, 4);
    content = files.length ? `[Edited: ${files.join(", ")}]` : "[Code changes]";
  }
  return {
    ...m,
    content,
    blocks,
    reasoning: m.reasoning?.slice(0, 4000),
    toolLogs: (m.toolLogs || []).slice(-MAX_TOOL_LOGS).map((l) => ({
      ...l,
      message: (l.message || "").slice(0, 500),
    })),
    contextFiles: (m.contextFiles || []).map((c) => ({
      ...c,
      content: c.content?.slice(0, MAX_CTX_CONTENT),
    })),
    verification: m.verification
      ? {
          ...m.verification,
          log: m.verification.log?.slice(0, 2000),
        }
      : undefined,
  };
}

function titleFromMessages(messages: PersistedChatMessage[]): string {
  const safeMessages = Array.isArray(messages) ? messages : [];
  const firstUser = safeMessages.find((m) => m.role === "user");
  const raw = (firstUser?.content || "새 대화").replace(/\s+/g, " ").trim();
  return raw.slice(0, 40) || "새 대화";
}

export class ChatSessionService {
  static load(projectRoot: string): ChatStore {
    if (!projectRoot) {
      return this.emptyStore();
    }
    try {
      const raw = localStorage.getItem(storageKey(projectRoot));
      if (!raw) return this.emptyStore();
      const parsed = JSON.parse(raw) as ChatStore;
      if (!parsed?.threads?.length) return this.emptyStore();
      const active =
        parsed.threads.find((t) => t.id === parsed.activeThreadId)?.id ||
        parsed.threads[0].id;
      return { activeThreadId: active, threads: parsed.threads };
    } catch {
      return this.emptyStore();
    }
  }

  static save(projectRoot: string, store: ChatStore): void {
    if (!projectRoot) return;
    try {
      const trimmed: ChatStore = {
        activeThreadId: store.activeThreadId,
        threads: store.threads
          .slice(0, MAX_THREADS)
          .map((t) => ({
            ...t,
            messages: t.messages.map(truncateMessage),
          })),
      };
      localStorage.setItem(storageKey(projectRoot), JSON.stringify(trimmed));
    } catch (err) {
      console.warn("[ChatSessionService] save failed:", err);
    }
  }

  static emptyStore(): ChatStore {
    const id = crypto.randomUUID();
    const now = Date.now();
    return {
      activeThreadId: id,
      threads: [
        {
          id,
          title: "새 대화",
          messages: [],
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
  }

  static createThread(store: ChatStore): ChatStore {
    const id = crypto.randomUUID();
    const now = Date.now();
    const thread: ChatThread = {
      id,
      title: "새 대화",
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    return {
      activeThreadId: id,
      threads: [thread, ...store.threads].slice(0, MAX_THREADS),
    };
  }

  static deleteThread(store: ChatStore, threadId: string): ChatStore {
    const remaining = store.threads.filter((t) => t.id !== threadId);
    if (remaining.length === 0) return this.emptyStore();
    const active =
      store.activeThreadId === threadId
        ? remaining[0].id
        : store.activeThreadId;
    return { activeThreadId: active, threads: remaining };
  }

  static setActive(store: ChatStore, threadId: string): ChatStore {
    if (!store.threads.some((t) => t.id === threadId)) return store;
    return { ...store, activeThreadId: threadId };
  }

  static renameThread(store: ChatStore, threadId: string, newTitle: string): ChatStore {
    const now = Date.now();
    return {
      ...store,
      threads: store.threads.map((t) =>
        t.id === threadId
          ? { ...t, title: newTitle, isCustomTitle: true, updatedAt: now }
          : t
      ),
    };
  }

  static updateActiveMessages(
    store: ChatStore,
    messages: PersistedChatMessage[]
  ): ChatStore {
    const now = Date.now();
    return {
      ...store,
      threads: store.threads.map((t) =>
        t.id === store.activeThreadId
          ? {
              ...t,
              messages,
              title: t.isCustomTitle ? t.title : titleFromMessages(messages),
              updatedAt: now,
            }
          : t
      ),
    };
  }

  static getActive(store: ChatStore): ChatThread {
    return (
      store.threads.find((t) => t.id === store.activeThreadId) ||
      store.threads[0]
    );
  }
}
