import React, { useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  AlertCircle,
  Bot,
  Check,
  ChevronRight,
  Copy,
  FileSpreadsheet,
  Loader2,
  UserRound,
} from "lucide-react";
import { MarkdownLite } from "../MarkdownLite";
import { StreamBlockList } from "./stream/StreamBlockList";
import {
  ChatMessage,
  fileBasename,
  formatChatTime,
} from "./chatTypes";

interface ChatMessageViewProps {
  msg: ChatMessage;
  theme: "dark" | "light";
  isGenerating: boolean;
  isLast: boolean;
  copiedMessageId: string | null;
  onCopy: (id: string, text: string) => void;
  onOpenFile: (path: string) => void;
  reasoningOpen?: boolean;
  onReasoningToggle: (id: string, open: boolean) => void;
  onContinue?: (id: string) => void;
}

/** Collapse a possibly multi-line / very long log message into one clean line. */
function toOneLine(message: string, max = 160): string {
  const firstLine = (message || "").split("\n")[0].trim();
  return firstLine.length > max ? firstLine.slice(0, max) + "…" : firstLine;
}

export const ChatMessageView: React.FC<ChatMessageViewProps> = ({
  msg,
  theme,
  isGenerating,
  isLast,
  copiedMessageId,
  onCopy,
  onOpenFile,
  reasoningOpen,
  onReasoningToggle,
  onContinue,
}) => {
  const live =
    isLast &&
    isGenerating &&
    msg.role === "assistant" &&
    !msg.isDone &&
    !msg.isError &&
    !msg.isCancelled;

  const latestActivity = useMemo(() => {
    const logs = msg.toolLogs || [];
    if (!logs.length) return null;
    return logs[logs.length - 1];
  }, [msg.toolLogs]);

  const errorLogs = useMemo(
    () =>
      (msg.toolLogs || []).filter(
        (l) => l.type === "error" || (l.type === "tool_response" && !l.success)
      ),
    [msg.toolLogs]
  );

  const errorDisplay = useMemo(() => {
    const terminalError = (msg.toolLogs || [])
      .filter((l) => l.type === "error")
      .map((l) => l.message)
      .pop();
    const raw = (terminalError || msg.doneMessage || msg.content || errorLogs[0]?.message || "").trim();
    if (!raw) return null;
    const firstLine = raw.split("\n")[0].trim();
    const SUMMARY_MAX = 140;
    const summary =
      firstLine.length > SUMMARY_MAX ? firstLine.slice(0, SUMMARY_MAX) + "…" : firstLine;
    const hasMore = raw.length > summary.length;
    return { summary, full: raw, hasMore };
  }, [msg.content, msg.doneMessage, msg.toolLogs, errorLogs]);

  const activityLine = toOneLine(latestActivity?.message || "Working…");

  // Meta/diff blocks already show Explored/Edited — avoid duplicate live bar noise
  const hasStreamTimeline = !!(msg.blocks && msg.blocks.length > 0);
  const showLiveStatusBar = live && !hasStreamTimeline;

  const liveStatusBar = showLiveStatusBar ? (
    <div className="flex items-center gap-2.5 text-zinc-500 dark:text-zinc-400 pt-1">
      <span className="flex gap-1 shrink-0">
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            className="size-1.5 rounded-full bg-zinc-300 dark:bg-zinc-600 animate-bounce"
            style={{
              animationDelay: `${i * 160}ms`,
              animationDuration: "1.05s",
            }}
          />
        ))}
      </span>
      <span className="text-[12.5px] overflow-hidden min-w-0 flex-1">
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={activityLine}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.22, ease: "easeOut" }}
            className="block truncate"
          >
            {activityLine}
          </motion.span>
        </AnimatePresence>
      </span>
    </div>
  ) : null;

  const hasThink =
    !!(msg.reasoning || msg.intentSummary || (msg.tasks && msg.tasks.length > 0));

    const thinkDefaultOpen =
      reasoningOpen !== undefined
        ? reasoningOpen
        : !!(live && msg.reasoning);

  if (msg.role === "user") {
    return (
      <div className="flex flex-col gap-1.5 w-full items-end animate-in fade-in duration-200">
        <div className="flex items-center gap-2 flex-row-reverse text-[11px] text-zinc-400 dark:text-zinc-500 select-none">
          <span className="flex items-center justify-center size-5 rounded-full bg-zinc-800 dark:bg-zinc-200 text-white dark:text-zinc-900">
            <UserRound size={11} />
          </span>
          <span className="font-medium text-zinc-500 dark:text-zinc-400">You</span>
          <span className="text-zinc-300 dark:text-zinc-600 tabular-nums">
            {formatChatTime(msg.timestamp)}
          </span>
        </div>
        <div className="group relative max-w-[min(92%,36rem)] bg-zinc-100/90 dark:bg-zinc-800/70 text-zinc-800 dark:text-zinc-100 rounded-2xl rounded-tr-md px-3.5 py-2.5 text-[13.5px] leading-[1.55] select-text">
          {msg.contextFiles && msg.contextFiles.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-2.5">
              {msg.contextFiles.map((ctx, i) => (
                <button
                  key={i}
                  type="button"
                  title={ctx.path}
                  onClick={() => onOpenFile(ctx.path)}
                  className="inline-flex items-center gap-1 bg-white/70 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-700/80 px-1.5 py-0.5 rounded-md text-[10.5px] text-zinc-600 dark:text-zinc-300 font-medium hover:border-zinc-300 dark:hover:border-zinc-600 transition-colors"
                >
                  <FileSpreadsheet size={10} className="text-zinc-400" />
                  <span className="truncate max-w-[140px]">{fileBasename(ctx.path)}</span>
                  {ctx.type === "selection" && ctx.lines && (
                    <span className="opacity-50 font-mono text-[9px]">
                      :{ctx.lines[0]}–{ctx.lines[1]}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
          <div className="whitespace-pre-wrap break-words">{msg.content}</div>
        </div>
      </div>
    );
  }

  // Assistant
  return (
    <div className="flex flex-col gap-2 w-full items-start animate-in fade-in duration-200">
      <div className="flex items-center gap-2 text-[11px] text-zinc-400 dark:text-zinc-500 select-none">
        <span className="flex items-center justify-center size-5 rounded-full bg-zinc-200/90 dark:bg-zinc-700/90 text-zinc-700 dark:text-zinc-200">
          <Bot size={11} />
        </span>
        <span className="font-medium text-zinc-600 dark:text-zinc-300">Genesis</span>

        <span className="text-zinc-300 dark:text-zinc-600 tabular-nums">
          {formatChatTime(msg.timestamp)}
        </span>
      </div>

      <div className="flex flex-col gap-2.5 w-full max-w-[min(98%,42rem)]">
        {/* Thinking / Plan — Cursor-style collapsible */}
        {hasThink && (() => {
          const isOpen = thinkDefaultOpen;
          return (
            <div className="rounded-xl border border-zinc-200/70 dark:border-zinc-800/80 bg-zinc-50/60 dark:bg-zinc-900/40 overflow-hidden flex flex-col">
              <button
                type="button"
                onClick={() => onReasoningToggle(msg.id, !isOpen)}
                className="w-full cursor-pointer select-none flex items-center gap-2 px-3 py-2 hover:bg-zinc-100/70 dark:hover:bg-zinc-800/40 transition-colors outline-none"
              >
                <ChevronRight
                  size={12}
                  className={`text-zinc-400 transition-transform duration-200 ${isOpen ? "rotate-90" : ""}`}
                />
                <span className="text-[11.5px] font-medium text-zinc-500 dark:text-zinc-400">
                  {live ? "Thinking" : "Thought"}
                </span>
                {msg.intentSummary && (
                  <span className="text-[10.5px] text-zinc-400 dark:text-zinc-500 truncate max-w-[200px]">
                    · {msg.intentSummary}
                  </span>
                )}
                {msg.tasks && msg.tasks.length > 0 && (
                  <span className="ml-auto text-[10px] tabular-nums text-zinc-400">
                    {msg.tasks.filter((t) => t.status === "done").length}/
                    {msg.tasks.length}
                  </span>
                )}
              </button>
              <AnimatePresence initial={false}>
                {isOpen && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: "auto", opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2, ease: "easeInOut" }}
                    className="overflow-hidden"
                  >
                    <div className="border-t border-zinc-100 dark:border-zinc-800/80 px-3 py-2.5 flex flex-col gap-3">
                      {msg.reasoning && (
                        <div className="text-[12px] text-zinc-500 dark:text-zinc-400 whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed max-h-44 overflow-y-auto select-text custom-scrollbar pr-1 -mr-1">
                          {msg.reasoning}
                        </div>
                      )}
                      {msg.tasks && msg.tasks.length > 0 && (
                        <div className="flex flex-col gap-1.5">
                          {msg.planRationale && (
                            <p className="text-[11px] text-zinc-400 dark:text-zinc-500 leading-snug mb-0.5">
                              {msg.planRationale}
                            </p>
                          )}
                          <AnimatePresence initial={false}>
                            {msg.tasks.map((task, i) => (
                              <motion.div
                                key={task.id}
                                initial={{ opacity: 0, y: 3 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ delay: i * 0.03 }}
                                className="flex items-start gap-2 text-[12px]"
                              >
                                <span className="shrink-0 mt-0.5">
                                  {task.status === "done" ? (
                                    <Check size={12} className="text-emerald-500" />
                                  ) : task.status === "in-progress" ? (
                                    <Loader2 size={12} className="animate-spin text-zinc-400" />
                                  ) : task.status === "failed" || task.status === "blocked" ? (
                                    <AlertCircle size={12} className="text-red-400" />
                                  ) : (
                                    <span className="block size-3 mt-0.5 rounded-full border border-zinc-300 dark:border-zinc-600" />
                                  )}
                                </span>
                                <span
                                  className={
                                    task.status === "done"
                                      ? "text-zinc-400 dark:text-zinc-600 line-through decoration-zinc-300/80"
                                      : "text-zinc-600 dark:text-zinc-300"
                                  }
                                >
                                  {task.title}
                                  {task.filePath && (
                                    <span className="ml-1.5 text-[10px] text-zinc-400 font-mono">
                                      {fileBasename(task.filePath)}
                                    </span>
                                  )}
                                </span>
                              </motion.div>
                            ))}
                          </AnimatePresence>
                        </div>
                      )}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          );
        })()}

        {/* Verification */}
        {msg.verification && (
          <div
            className={`rounded-xl border px-3 py-2 text-[12px] ${
              msg.verification.status === "passed"
                ? "border-emerald-200/80 dark:border-emerald-900/50 bg-emerald-50/50 dark:bg-emerald-950/20 text-emerald-700 dark:text-emerald-300"
                : msg.verification.status === "failed"
                ? "border-red-200/80 dark:border-red-900/50 bg-red-50/50 dark:bg-red-950/20 text-red-600 dark:text-red-300"
                : "border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/40 text-zinc-600 dark:text-zinc-300"
            }`}
          >
            <div className="flex items-center gap-1.5 font-medium text-[11.5px]">
              {msg.verification.status === "running" && (
                <Loader2 size={12} className="animate-spin" />
              )}
              {msg.verification.status === "passed" && <Check size={12} />}
              {msg.verification.status === "failed" && <AlertCircle size={12} />}
              <span>
                {msg.verification.status === "passed"
                  ? "Checks passed"
                  : msg.verification.status === "failed"
                  ? "Checks failed"
                  : "Running checks"}
              </span>
            </div>
            <div className="mt-1 text-[11px] opacity-85 whitespace-pre-wrap [overflow-wrap:anywhere] max-h-20 overflow-y-auto custom-scrollbar">
              {msg.verification.summary}
            </div>
          </div>
        )}

        {/* Body */}
        <div className="group/body relative text-[13.5px] text-zinc-700 dark:text-zinc-300 leading-[1.6]" aria-live="polite">
          {msg.isError ? (
            <div className="flex flex-col gap-2">
              <div
                className="flex items-center gap-1.5 text-[12.5px] text-zinc-500 dark:text-zinc-400"
              >
                <AlertCircle
                  size={13}
                  className="shrink-0 text-zinc-400 dark:text-zinc-500"
                />
                <span>
                  {msg.recoverable
                    ? /무한루프|동일.*반복|정체/.test(
                        // Prefer terminal error log over streamed assistant prose
                        (msg.toolLogs || [])
                          .filter((l) => l.type === "error")
                          .map((l) => l.message)
                          .pop() ||
                          msg.doneMessage ||
                          msg.content ||
                          ""
                      )
                      ? "동일 작업이 반복되어 자동으로 중단했습니다."
                      : /연결|timeout|timed out|network|ECONNRESET|stream stalled|LLM/i.test(
                          (msg.toolLogs || [])
                            .filter((l) => l.type === "error")
                            .map((l) => l.message)
                            .pop() ||
                            msg.doneMessage ||
                            ""
                        )
                      ? "연결이 불안정해 잠시 중단했습니다. 이어하기를 눌러 계속할 수 있습니다."
                      : /안전 실행 한도|절대 실행 한도|연장할 수 없/i.test(
                          (msg.toolLogs || [])
                            .filter((l) => l.type === "error")
                            .map((l) => l.message)
                            .pop() ||
                            msg.doneMessage ||
                            ""
                        )
                      ? "실행 한도에 도달해 일시 중단했습니다. 이어하기를 눌러 계속할 수 있습니다."
                      : "작업이 일시 중단되었습니다. 이어하기를 눌러 계속할 수 있습니다."
                    : "Something went wrong and the agent stopped."}
                </span>
              </div>
              {errorDisplay && (
                <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/60 px-3 py-2">
                  <p className="text-[12px] leading-snug text-zinc-500 dark:text-zinc-400 [overflow-wrap:anywhere]">
                    {errorDisplay.summary}
                  </p>
                  {errorDisplay.hasMore && (
                    <details className="mt-1.5 [&_summary::-webkit-details-marker]:hidden">
                      <summary className="cursor-pointer select-none text-[10.5px] text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 transition-colors">
                        세부 정보
                      </summary>
                      <pre className="mt-1.5 text-[10.5px] font-mono text-zinc-500 dark:text-zinc-500 whitespace-pre-wrap [overflow-wrap:anywhere] max-h-32 overflow-y-auto custom-scrollbar">
                        {errorDisplay.full}
                      </pre>
                    </details>
                  )}
                </div>
              )}
              {msg.recoverable && onContinue && (
                <button
                  type="button"
                  onClick={() => onContinue(msg.id)}
                  disabled={isGenerating}
                  title="미완료 체크포인트가 있으면 이어서 구현합니다"
                  className="self-start inline-flex items-center gap-1.5 text-[11.5px] font-medium px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700/80 bg-white dark:bg-zinc-800/60 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-600 disabled:opacity-40 transition-colors"
                >
                  이어하기
                  <span className="opacity-50 font-normal">· 미완 작업 계속</span>
                </button>
              )}
            </div>
          ) : msg.isCancelled ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-1.5 text-[12.5px] text-orange-600/90 dark:text-orange-400/90">
                <AlertCircle size={13} className="shrink-0" />
                <span>Stopped by you</span>
              </div>
              {msg.blocks && msg.blocks.length > 0 ? (
                <div className="opacity-75">
                  <StreamBlockList
                    blocks={msg.blocks}
                    theme={theme}
                    onOpenFile={onOpenFile}
                  />
                </div>
              ) : msg.content ? (
                <div className="opacity-75">
                  <MarkdownLite text={msg.content} theme={theme} />
                </div>
              ) : null}
            </div>
          ) : msg.blocks && msg.blocks.length > 0 ? (
            <div className="flex flex-col gap-3">
              <button
                type="button"
                onClick={() =>
                  onCopy(
                    msg.id,
                    msg.content ||
                      msg.blocks!
                        .filter((b) => b.kind === "text")
                        .map((b) => (b.kind === "text" ? b.text : ""))
                        .join("\n")
                  )
                }
                className="absolute -top-0.5 right-0 opacity-0 group-hover/body:opacity-100 focus:opacity-100 transition-opacity inline-flex items-center gap-1 text-[10.5px] text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-700 rounded-md px-1.5 py-0.5"
              >
                {copiedMessageId === msg.id ? <Check size={10} /> : <Copy size={10} />}
                {copiedMessageId === msg.id ? "Copied" : "Copy"}
              </button>
              <StreamBlockList
                blocks={msg.blocks}
                theme={theme}
                onOpenFile={onOpenFile}
              />
              {msg.isDone && msg.doneMessage && msg.doneMessage !== msg.content && (
                <p className="text-[11.5px] text-zinc-400 dark:text-zinc-500 border-t border-zinc-100 dark:border-zinc-800/80 pt-2">
                  {msg.doneMessage}
                </p>
              )}
              {liveStatusBar}
            </div>
          ) : msg.content ? (
            <div className="flex flex-col gap-3">
              <button
                type="button"
                onClick={() => onCopy(msg.id, msg.content)}
                className="absolute -top-0.5 right-0 opacity-0 group-hover/body:opacity-100 focus:opacity-100 transition-opacity inline-flex items-center gap-1 text-[10.5px] text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-700 rounded-md px-1.5 py-0.5"
              >
                {copiedMessageId === msg.id ? <Check size={10} /> : <Copy size={10} />}
                {copiedMessageId === msg.id ? "Copied" : "Copy"}
              </button>
              <MarkdownLite text={msg.content} theme={theme} />
              {msg.isDone && msg.doneMessage && msg.doneMessage !== msg.content && (
                <p className="text-[11.5px] text-zinc-400 dark:text-zinc-500 border-t border-zinc-100 dark:border-zinc-800/80 pt-2">
                  {msg.doneMessage}
                </p>
              )}
              {liveStatusBar}
            </div>
          ) : msg.isDone ? (
            <p className="text-[12.5px] text-zinc-500 dark:text-zinc-400 py-0.5">
              {msg.doneMessage || "Done."}
            </p>
          ) : (
            <div className="flex flex-col gap-2 py-0.5">{liveStatusBar}</div>
          )}
        </div>
      </div>
    </div>
  );
};

interface ChatEmptyProps {
  projectRoot: string;
  onSuggest?: (text: string) => void;
}

export const ChatEmptyState: React.FC<ChatEmptyProps> = ({
  projectRoot,
  onSuggest,
}) => {
  const suggestions = projectRoot
    ? [
        "이 프로젝트 구조를 간단히 설명해 줘",
        "방금 연 파일의 버그를 찾아 고쳐 줘",
        "타입 에러 없이 리팩터링해 줘",
      ]
    : [];

  return (
    <div className="flex-1 flex flex-col items-center justify-center select-none px-6 py-10 gap-4">
      <div className="size-11 rounded-2xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 flex items-center justify-center">
        <Bot size={20} className="text-zinc-400 dark:text-zinc-500" />
      </div>
      <div className="text-center max-w-[280px]">
        <p className="text-[13.5px] font-medium text-zinc-700 dark:text-zinc-200 mb-1">
          {projectRoot ? "What should we build?" : "Open a project to start"}
        </p>
        <p className="text-[12px] text-zinc-400 dark:text-zinc-500 leading-relaxed">
          {projectRoot
            ? "Ask Genesis to read, edit, and verify code in this workspace."
            : "Use Open Folder, then describe the change you want."}
        </p>
      </div>
      {suggestions.length > 0 && onSuggest && (
        <div className="flex flex-col gap-1.5 w-full max-w-[300px] mt-1">
          {suggestions.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => onSuggest(s)}
              className="text-left text-[12px] px-3 py-2 rounded-xl border border-zinc-200/90 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-900/80 hover:text-zinc-800 dark:hover:text-zinc-200 transition-colors"
            >
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

