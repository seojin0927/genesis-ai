import { create } from "zustand";
import type { ChatMessage, ToolLogEntry } from "../components/chat/chatTypes";
import type { StreamBlockPatch } from "../services/stream/streamProtocol";

import { ChatSessionService } from "../services/chat/chatSessionService";

type Updater<T> = T | ((prev: T) => T);

interface ChatState {
  messages: ChatMessage[];
  chatThreads: any;
  showThreadList: boolean;
  editingThreadId: string | null;
  editThreadTitle: string;

  setMessages: (messages: Updater<ChatMessage[]>) => void;
  patchAssistantMessage: (id: string, patch: StreamBlockPatch) => void;
  appendToolLog: (
    id: string,
    entry: ToolLogEntry,
    extras?: Partial<ChatMessage>
  ) => void;
  setChatThreads: (threads: Updater<any>) => void;
  setShowThreadList: (show: Updater<boolean>) => void;
  setEditingThreadId: (id: string | null) => void;
  setEditThreadTitle: (title: string) => void;
}

export const useChatStore = create<ChatState>((set) => ({
  messages: [],
  chatThreads: ChatSessionService.emptyStore(),
  showThreadList: false,
  editingThreadId: null,
  editThreadTitle: "",

  setMessages: (messages) =>
    set((state) => ({
      messages:
        typeof messages === "function" ? messages(state.messages) : messages,
    })),
  patchAssistantMessage: (id, patch) =>
    set((state) => {
      const idx = state.messages.findIndex((m) => m.id === id);
      if (idx === -1) return state;
      const prev = state.messages[idx];
      const nextMsg: ChatMessage = {
        ...prev,
        ...(patch.content !== undefined ? { content: patch.content } : null),
        ...(patch.blocks !== undefined ? { blocks: patch.blocks } : null),
        ...(patch.reasoning !== undefined
          ? { reasoning: patch.reasoning }
          : null),
      };
      if (
        nextMsg.content === prev.content &&
        nextMsg.blocks === prev.blocks &&
        nextMsg.reasoning === prev.reasoning
      ) {
        return state;
      }
      const messages = state.messages.slice();
      messages[idx] = nextMsg;
      return { messages };
    }),
  appendToolLog: (id, entry, extras) =>
    set((state) => {
      const idx = state.messages.findIndex((m) => m.id === id);
      if (idx === -1) return state;
      const prev = state.messages[idx];
      const messages = state.messages.slice();
      messages[idx] = {
        ...prev,
        ...extras,
        toolLogs: [...(prev.toolLogs || []), entry],
      };
      return { messages };
    }),
  setChatThreads: (chatThreads) =>
    set((state) => ({
      chatThreads:
        typeof chatThreads === "function"
          ? chatThreads(state.chatThreads)
          : chatThreads,
    })),
  setShowThreadList: (showThreadList) =>
    set((state) => ({
      showThreadList:
        typeof showThreadList === "function"
          ? showThreadList(state.showThreadList)
          : showThreadList,
    })),
  setEditingThreadId: (editingThreadId) => set({ editingThreadId }),
  setEditThreadTitle: (editThreadTitle) => set({ editThreadTitle }),
}));
