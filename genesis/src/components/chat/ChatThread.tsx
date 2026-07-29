import React, { RefObject } from "react";
import { ArrowDown } from "lucide-react";
import { ChatEmptyState, ChatMessageView } from "./ChatMessageView";
import type { ChatMessage } from "./chatTypes";

interface ChatThreadProps {
  messages: ChatMessage[];
  theme: "dark" | "light";
  isGenerating: boolean;
  projectRoot: string;
  copiedMessageId: string | null;
  isAtBottom: boolean;
  reasoningOpen: Record<string, boolean>;
  chatScrollRef: RefObject<HTMLDivElement | null>;
  chatEndRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  onScrollToBottom: () => void;
  onCopy: (id: string, text: string) => void;
  onOpenFile: (path: string) => void;
  onReasoningToggle: (id: string, open: boolean) => void;
  onContinue?: (id: string) => void;
  onSuggest?: (text: string) => void;
}

export const ChatThread: React.FC<ChatThreadProps> = ({
  messages,
  theme,
  isGenerating,
  projectRoot,
  copiedMessageId,
  isAtBottom,
  reasoningOpen,
  chatScrollRef,
  chatEndRef,
  onScroll,
  onScrollToBottom,
  onCopy,
  onOpenFile,
  onReasoningToggle,
  onContinue,
  onSuggest,
}) => {
  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={chatScrollRef}
        onScroll={onScroll}
        className="flex-1 overflow-y-auto px-4 sm:px-5 py-5 flex flex-col gap-6 scroll-smooth custom-scrollbar"
        style={{ fontFamily: "var(--chat-font)" }}
      >
        {messages.length > 0 ? (
          messages.map((msg, i) => (
            <ChatMessageView
              key={msg.id}
              msg={msg}
              theme={theme}
              isGenerating={isGenerating}
              isLast={i === messages.length - 1}
              copiedMessageId={copiedMessageId}
              onCopy={onCopy}
              onOpenFile={onOpenFile}
              reasoningOpen={reasoningOpen[msg.id]}
              onReasoningToggle={onReasoningToggle}
              onContinue={onContinue}
            />
          ))
        ) : (
          <ChatEmptyState projectRoot={projectRoot} onSuggest={onSuggest} />
        )}
        <div ref={chatEndRef} className="h-px shrink-0" />
      </div>

      {!isAtBottom && messages.length > 0 && (
        <button
          type="button"
          onClick={onScrollToBottom}
          className="absolute right-4 bottom-3 z-20 inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 rounded-full border border-zinc-800 dark:border-zinc-200"
        >
          <ArrowDown size={11} />
          Jump to latest
        </button>
      )}
    </div>
  );
};

