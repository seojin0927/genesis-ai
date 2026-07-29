import React, { useState, useMemo } from "react";
import { Check, Copy } from "lucide-react";
import { tokenize, DARK_THEME, LIGHT_THEME } from "./tokenizer";
import { sanitizeVisibleAgentText } from "../services/stream/sanitizeVisibleText";

interface MarkdownLiteProps {
  text: string;
  theme?: "dark" | "light";
}

interface TextSegment {
  type: "text" | "code-block";
  content: string;
  language?: string;
}

export function cleanSystemTags(text: string): string {
  if (!text) return text;
  return text
    .replace(/<\|im_end\|>/g, "")
    .replace(/<\|eot_id\|>/g, "")
    .replace(/<\|im_start\|>/g, "")
    .replace(/<\/?done>/gi, "")
    .replace(/<\/?tool_call>/gi, "")
    .replace(/<\/?think>/gi, "")
    .replace(/<\/?thought>/gi, "")
    .replace(/<diff_block\b[^>]*>[\s\S]*?<\/diff_block>/gi, "")
    // Catch broken tags at the END of the string like `</done`
    .replace(/<\/?(?:done|tool_call|think|thought|diff_block)[^>]*$/i, "")
    .trim();
}

function splitCodeBlocks(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const codeBlockRegex = /```(\w*)\n?([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = codeBlockRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: "text", content: text.slice(lastIndex, match.index) });
    }
    segments.push({ type: "code-block", content: match[2].replace(/\n$/, ""), language: match[1] || "text" });
    lastIndex = codeBlockRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    segments.push({ type: "text", content: text.slice(lastIndex) });
  }

  return segments;
}

function renderInline(line: string, keyPrefix: string): React.ReactNode[] {
  const inlineRegex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  const parts = line.split(inlineRegex);

  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={`${keyPrefix}-b-${i}`} className="font-semibold">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={`${keyPrefix}-c-${i}`}
          className="px-1 py-0.5 rounded bg-zinc-200/70 dark:bg-zinc-800 font-mono text-[0.92em]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={`${keyPrefix}-t-${i}`}>{part}</React.Fragment>;
  });
}

const CodeBlock: React.FC<{ code: string; language?: string; theme?: "dark" | "light" }> = ({ code, language, theme = "dark" }) => {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard permissions unavailable; silently ignore.
    }
  };

  const tokens = useMemo(() => tokenize(code, `virtual.${language || 'txt'}`), [code, language]);
  const colorMap = theme === "dark" ? DARK_THEME : LIGHT_THEME;
  
  const linesCount = code.split("\n").length;
  const isLong = linesCount > 12;

  return (
    <div className="my-2 rounded-lg border border-zinc-200/80 dark:border-zinc-800/80 overflow-hidden shadow-sm relative group flex flex-col">
      <div className="flex items-center justify-between px-3 py-1.5 bg-zinc-50 dark:bg-zinc-900 border-b border-zinc-200/80 dark:border-zinc-800/80 shrink-0">
        <span className="text-[10px] font-mono font-semibold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider">
          {language || "code"}
        </span>
        <button
          onClick={handleCopy}
          className="flex items-center gap-1.5 text-[10px] font-medium text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200 transition-colors bg-white dark:bg-zinc-800 px-2 py-0.5 rounded border border-zinc-200 dark:border-zinc-700 shadow-sm active:scale-95"
        >
          {copied ? <Check size={11} className="text-emerald-500" /> : <Copy size={11} />}
          <span>{copied ? "복사됨" : "복사"}</span>
        </button>
      </div>
      <div className={`relative ${!expanded && isLong ? "max-h-[220px] overflow-hidden" : ""}`}>
        <pre className="p-3 overflow-x-auto text-[11.5px] leading-relaxed font-mono bg-white dark:bg-[#1e1e1e] scrollbar-thin">
          <code>
            {tokens.map((token, i) => (
              <span key={i} style={{ color: colorMap[token.type] || colorMap.plain }}>
                {token.text}
              </span>
            ))}
          </code>
        </pre>
        {!expanded && isLong && (
          <div className="absolute bottom-0 left-0 right-0 h-16 bg-gradient-to-t from-white dark:from-[#1e1e1e] to-transparent pointer-events-none" />
        )}
      </div>
      {!expanded && isLong && (
        <button
          onClick={() => setExpanded(true)}
          className="w-full py-1.5 bg-zinc-50 dark:bg-zinc-900/50 hover:bg-zinc-100 dark:hover:bg-zinc-800/80 text-[10px] text-zinc-500 dark:text-zinc-400 font-medium border-t border-zinc-200/80 dark:border-zinc-800/80 transition-colors shrink-0"
        >
          ↓ Jump to latest ({linesCount} lines)
        </button>
      )}
      {expanded && isLong && (
        <button
          onClick={() => setExpanded(false)}
          className="w-full py-1.5 bg-zinc-50 dark:bg-zinc-900/50 hover:bg-zinc-100 dark:hover:bg-zinc-800/80 text-[10px] text-zinc-500 dark:text-zinc-400 font-medium border-t border-zinc-200/80 dark:border-zinc-800/80 transition-colors shrink-0"
        >
          ↑ Collapse
        </button>
      )}
    </div>
  );
};

export const MarkdownLite: React.FC<MarkdownLiteProps> = ({ text, theme = "dark" }) => {
  const segments = useMemo(() => {
    const cleanedText = sanitizeVisibleAgentText(cleanSystemTags(text));
    return splitCodeBlocks(cleanedText).filter((segment) => {
      if (segment.type === "code-block") {
        return Boolean(segment.content?.trim());
      }
      return Boolean(segment.content);
    });
  }, [text]);

  return (
    <div className="whitespace-pre-wrap leading-relaxed select-text">
      {segments.map((segment, idx) => {
        if (segment.type === "code-block") {
          return <CodeBlock key={idx} code={segment.content} language={segment.language} theme={theme} />;
        }
        return segment.content.split("\n").map((line, lineIdx) => (
          <React.Fragment key={`${idx}-${lineIdx}`}>
            {renderInline(line, `${idx}-${lineIdx}`)}
            {lineIdx < segment.content.split("\n").length - 1 && <br />}
          </React.Fragment>
        ));
      })}
    </div>
  );
};

