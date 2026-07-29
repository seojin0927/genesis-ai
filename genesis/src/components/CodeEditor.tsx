/**
 * CodeEditor.tsx — Premium, VS Code / Cursor-quality code editor
 *
 * Architecture:
 *   ┌─ .code-editor-root (flex-col, h-100%) ─────────────────────┐
 *   │  ┌─ breadcrumb bar ──────────────────────────────────────┐  │
 *   │  └───────────────────────────────────────────────────────┘  │
 *   │  ┌─ editor-body (flex-row, flex-1, overflow-hidden) ──────┐ │
 *   │  │  ┌─ line-numbers ─┐  ┌─ editor-pane (relative) ──────┐│ │
 *   │  │  │  22px per line │  │ highlight <pre>  (absolute)   ││ │
 *   │  │  │  scroll-driven │  │ <textarea>       (absolute)   ││ │
 *   │  │  └────────────────┘  └───────────────────────────────┘│ │
 *   │  └───────────────────────────────────────────────────────┘  │
 *   │  ┌─ status bar ──────────────────────────────────────────┐  │
 *   │  └───────────────────────────────────────────────────────┘  │
 *   └─────────────────────────────────────────────────────────────┘
 *
 * Key design decisions:
 *  • ONE single scrollable element (the textarea). Pre + line numbers
 *    are driven by JS sync — no nested overflow containers.
 *  • Strictly-shared CSS custom property --lh (line-height) so every
 *    row always occupies exactly the same vertical space.
 *  • Token colours mirror VS Code Dark+ / One Dark / One Light themes.
 *  • Tab key → 2 spaces. Shift+Tab → dedent.
 *  • Ctrl/Cmd+A → select all.
 *  • Brackets / quotes auto-close.
 *  • Current-line highlight.
 *  • Minimap-style gutter drag hint.
 */

import React, {
  useRef,
  useEffect,
  useState,
  useCallback,
  useMemo,
} from 'react';
import './CodeEditor.css';
import { tokenize, type Token, DARK_THEME, LIGHT_THEME } from './tokenizer';
import { Check, X, Sparkles, Loader2, Globe, Lock } from 'lucide-react';
import { LLMProviderService } from '../services/llmProviderService';
import { useWorkspaceStore, normalizePath } from '../store/workspaceStore';
import { DialogService } from '../services/dialogService';
import { FileSystemService } from '../services/filesystem/fileSystemService';
import { Workspace } from '../services/project/workspace';
import { ProjectManager } from '../services/project/projectManager';

/* ─────────────────────────────────────────────────
   Helper: extension → language label
   ───────────────────────────────────────────────── */
function getLanguageLabel(filepath: string): string {
  const ext = filepath.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'TypeScript', tsx: 'TypeScript React',
    js: 'JavaScript', jsx: 'JavaScript React',
    json: 'JSON', py: 'Python',
    html: 'HTML', htm: 'HTML', xml: 'XML',
    css: 'CSS', scss: 'SCSS', less: 'LESS',
    md: 'Markdown', mdx: 'MDX',
    sh: 'Shell', bash: 'Bash',
    rs: 'Rust', go: 'Go', rb: 'Ruby',
    java: 'Java', kt: 'Kotlin',
    cpp: 'C++', c: 'C', cs: 'C#',
    php: 'PHP', swift: 'Swift',
    yaml: 'YAML', yml: 'YAML', toml: 'TOML',
    sql: 'SQL', graphql: 'GraphQL',
    txt: 'Plain Text',
  };
  return map[ext] ?? (ext ? ext.toUpperCase() : 'Plain Text');
}

/* ─────────────────────────────────────────────────
   Constants
   ───────────────────────────────────────────────── */
const LINE_HEIGHT = 22;   // px — must match CSS --lh
const GUTTER_WIDTH = 52;  // px — must match CSS .editor-line-numbers width
const EDITOR_PADDING_TOP = 12;
const EDITOR_PADDING_LEFT_CONTENT = 16; // padding between gutter border and code

const AUTO_CLOSE: Record<string, string> = {
  '(': ')', '[': ']', '{': '}', '"': '"', "'": "'", '`': '`',
};

/* ─────────────────────────────────────────────────
   Props
   ───────────────────────────────────────────────── */
interface CodeEditorProps {
  theme: 'dark' | 'light';
  selectedModelId?: string;
  sandboxCollapsed?: boolean;
  onToggleSandbox?: () => void;
  onSave?: () => void | Promise<void>;
  onAddToChatContext?: (path: string, startLine: number, endLine: number, text: string) => void;
}

/* ─────────────────────────────────────────────────
   Component
   ───────────────────────────────────────────────── */
export interface CodeEditorRef {
  streamContent: (partialContent: string | null) => void;
  flushPendingChanges: () => string;
}

export const CodeEditor = React.forwardRef<CodeEditorRef, CodeEditorProps>(({
  theme,
  selectedModelId,
  sandboxCollapsed = true,
  onToggleSandbox,
  onSave: onSaveProp,
  onAddToChatContext,
}, ref) => {
  const activeTabPath = useWorkspaceStore(state => state.activeTabPath);
  const tabs = useWorkspaceStore(state => state.tabs);
  const activeNorm = normalizePath(activeTabPath);
  const activeTab = tabs.find(t => normalizePath(t.path) === activeNorm);
  
  const value = activeTab?.content ?? '';
  const filepath = activeTab?.path ?? '';
  const isDirty = activeTab?.isDirty ?? false;

  const onChange = useCallback((newVal: string) => {
    if (filepath) {
      useWorkspaceStore.getState().updateTabContent(filepath, newVal);
    }
  }, [filepath]);

  const [streamedValue, setStreamedValue] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number, y: number, text: string, startLine: number, endLine: number, hasSelection: boolean } | null>(null);
  const streamQueueRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const [localValue, setLocalValue] = useState(value);
  const [highlightValue, setHighlightValue] = useState(value);
  const localValueRef = useRef(value);
  const lastPushedValue = useRef(value);
  const debouncerRef = useRef<number | null>(null);
  const highlightDebounceRef = useRef<number | null>(null);

  const flushPendingChanges = useCallback((): string => {
    if (debouncerRef.current) {
      clearTimeout(debouncerRef.current);
      debouncerRef.current = null;
    }
    const latest = localValueRef.current;
    lastPushedValue.current = latest;
    if (filepath) {
      useWorkspaceStore.getState().updateTabContent(filepath, latest);
    }
    return latest;
  }, [filepath]);

  const onSave = useCallback(async () => {
    if (!filepath) return;
    const content = flushPendingChanges();
    if (onSaveProp) {
      await onSaveProp();
      return;
    }
    try {
      await FileSystemService.writeFile(filepath, content);
      Workspace.saveTab(filepath);
      ProjectManager.refreshProject();
    } catch (err: any) {
      DialogService.alert(`저장 실패: ${err?.message || err}`, "오류");
    }
  }, [filepath, flushPendingChanges, onSaveProp]);

  React.useImperativeHandle(ref, () => ({
    streamContent: (partialContent: string | null) => {
      if (partialContent === null) {
        setStreamedValue(null);
        streamQueueRef.current = null;
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
        return;
      }
      streamQueueRef.current = partialContent;
      if (!rafRef.current) {
        rafRef.current = requestAnimationFrame(() => {
          setStreamedValue(streamQueueRef.current);
          rafRef.current = null;
          const ta = textareaRef.current;
          if (ta) {
             ta.scrollTop = ta.scrollHeight;
          }
        });
      }
    },
    flushPendingChanges,
  }));

  // File Locking State
  const isAgentEditing = useWorkspaceStore(state => {
    const p = filepath ? filepath.replace(/\\/g, '/').toLowerCase() : "";
    return state.isAgentEditing[p] || false;
  });

  // Sync prop value -> local value if changed externally (e.g. tab switch)
  useEffect(() => {
    if (value !== lastPushedValue.current && streamedValue === null) {
      setLocalValue(value);
      setHighlightValue(value);
      localValueRef.current = value;
      lastPushedValue.current = value;
    }
  }, [value, streamedValue]);

  // Reset context menu on file switch
  useEffect(() => {
    setContextMenu(null);
  }, [filepath]);

  useEffect(() => {
    if (!contextMenu) return;
    const handleGlobalClick = (e: MouseEvent) => {
      const menuEl = document.getElementById('custom-context-menu');
      if (menuEl && menuEl.contains(e.target as Node)) {
        return;
      }
      setContextMenu(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('mousedown', handleGlobalClick);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handleGlobalClick);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [contextMenu]);

  const triggerChange = useCallback((newVal: string, instant = false) => {
    setLocalValue(newVal);
    localValueRef.current = newVal;
    
    if (highlightDebounceRef.current) clearTimeout(highlightDebounceRef.current);
    highlightDebounceRef.current = setTimeout(() => {
      setHighlightValue(newVal);
    }, 30) as any;

    if (instant) {
      if (debouncerRef.current) clearTimeout(debouncerRef.current);
      lastPushedValue.current = newVal;
      onChange(newVal);
      return;
    }

    if (debouncerRef.current) clearTimeout(debouncerRef.current);
    debouncerRef.current = setTimeout(() => {
      lastPushedValue.current = newVal;
      onChange(newVal);
    }, 250) as any;
  }, [onChange]);

  const displayValue = streamedValue !== null ? streamedValue : localValue;
  const tokenizeValue = streamedValue !== null ? streamedValue : highlightValue;
  
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const lineNumRef   = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Cursor position (1-based)
  const [cursorLine, setCursorLine] = useState(1);
  const [cursorCol,  setCursorCol]  = useState(1);

  // Active (cursor) line index (0-based) for highlight
  const [activeLine, setActiveLine] = useState(0);

  const [inlinePrompt, setInlinePrompt] = useState<{
    isOpen: boolean;
    selectionStart: number;
    selectionEnd: number;
    selectedText: string;
    cursorY: number;
    prompt: string;
    isGenerating: boolean;
    proposedCode: string | null;
  } | null>(null);

  const handleAcceptChange = useCallback(() => {
    if (!inlinePrompt || inlinePrompt.proposedCode === null) return;
    const before = value.slice(0, inlinePrompt.selectionStart);
    const after = value.slice(inlinePrompt.selectionEnd);
    const newValue = before + inlinePrompt.proposedCode + after;
    triggerChange(newValue, true);
    setInlinePrompt(null);
    setTimeout(() => {
      const ta = textareaRef.current;
      if (ta) {
        ta.focus();
        ta.selectionStart = inlinePrompt.selectionStart;
        ta.selectionEnd = inlinePrompt.selectionStart + inlinePrompt.proposedCode!.length;
      }
    }, 50);
  }, [inlinePrompt, value, onChange]);

  const handleRejectChange = useCallback(() => {
    setInlinePrompt(null);
    setTimeout(() => textareaRef.current?.focus(), 50);
  }, []);

  const triggerInlineAI = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    let selStart = start;
    let selEnd = end;
    let selectedText = localValue.slice(selStart, selEnd);
    
    if (selStart === selEnd) {
      const textBefore = localValue.slice(0, selStart);
      const lineStart = textBefore.lastIndexOf('\n') + 1;
      const textAfter = localValue.slice(selStart);
      let lineEnd = textAfter.indexOf('\n');
      if (lineEnd === -1) {
        lineEnd = localValue.length;
      } else {
        lineEnd = selStart + lineEnd;
      }
      selStart = lineStart;
      selEnd = lineEnd;
      selectedText = localValue.slice(selStart, selEnd);
      ta.setSelectionRange(selStart, selEnd);
    }
    
    const y = EDITOR_PADDING_TOP + activeLine * LINE_HEIGHT - ta.scrollTop;
    setInlinePrompt({
      isOpen: true,
      selectionStart: selStart,
      selectionEnd: selEnd,
      selectedText,
      cursorY: y,
      prompt: "",
      isGenerating: false,
      proposedCode: null
    });
  }, [value, activeLine]);

  const handleInlineAISubmit = useCallback(async () => {
    if (!inlinePrompt || !inlinePrompt.prompt.trim() || inlinePrompt.isGenerating) return;
    setInlinePrompt(prev => prev ? { ...prev, isGenerating: true } : null);
    try {
      const model = selectedModelId || LLMProviderService.getConfig().model;
      const systemPrompt = `You are a senior developer's AI assistant. Your task is to modify the provided code segment based on the user's instructions.
IMPORTANT: You must return ONLY the raw modified code segment. Do NOT wrap it in markdown code fences (like \`\`\`), and do NOT provide any explanation, preamble, or notes. If you add imports or other functions, include them inside the code output.`;
      const userPrompt = `File Path: ${filepath}

Original Code Segment:
${inlinePrompt.selectedText}

Instruction:
${inlinePrompt.prompt}`;

      const responseText = await LLMProviderService.chat(userPrompt, systemPrompt, model);
      
      let cleaned = responseText;
      if (cleaned.includes("<think>")) {
        cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/g, "");
      }
      if (cleaned.includes("```")) {
        const matches = cleaned.match(/```[a-zA-Z]*\n([\s\S]*?)\n```/);
        if (matches && matches[1]) {
          cleaned = matches[1];
        } else {
          cleaned = cleaned.replace(/```[a-zA-Z]*/g, "").replace(/```/g, "");
        }
      }
      cleaned = cleaned.trim();
      setInlinePrompt(prev => prev ? { ...prev, isGenerating: false, proposedCode: cleaned } : null);
    } catch (err: any) {
      console.error("AI Generation failed:", err);
      setInlinePrompt(prev => prev ? { ...prev, isGenerating: false, proposedCode: `오류: ${err.message || err}` } : null);
    }
  }, [inlinePrompt, selectedModelId, filepath]);

  useEffect(() => {
    if (!inlinePrompt || !inlinePrompt.isOpen) return;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        handleRejectChange();
      } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && inlinePrompt.proposedCode !== null) {
        e.preventDefault();
        handleAcceptChange();
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", handleGlobalKeyDown, { capture: true });
    };
  }, [inlinePrompt, handleAcceptChange, handleRejectChange]);

  // Total lines
  const lines = useMemo(() => displayValue.split('\n'), [displayValue]);
  const lineCount = lines.length;

  // Colour map
  const colors = theme === 'dark' ? DARK_THEME : LIGHT_THEME;

  /* ── Syntax tokens (memoised) ── */
  const tokens = useMemo<Token[]>(() => {
    // Optimization: Skip expensive full tokenization and React DOM node generation 
    // for large files during active streaming to maintain 60fps
    if (streamedValue !== null && tokenizeValue.length > 5000) {
      return [{ text: tokenizeValue, type: 'plain' }];
    }
    return tokenize(tokenizeValue, filepath);
  }, [tokenizeValue, filepath, streamedValue]);

  /* ── Rendered highlighted spans ── */
  const renderedHighlight = useMemo(() => {
    const spans = tokens.map((token, i) => (
      <span
        key={i}
        style={{
          color: colors[token.type] ?? colors.plain,
          fontWeight:
            token.type === 'keyword' || token.type === 'md_heading' ? 600 : undefined,
          fontStyle: token.type === 'comment' || token.type === 'md_italic' ? 'italic' : undefined,
          textDecoration: token.type === 'md_link' ? 'underline' : undefined,
        }}
      >
        {token.text}
      </span>
    ));

    // Append ghost block cursor if actively streaming
    if (streamedValue !== null) {
      spans.push(
        <span 
          key="ghost-cursor" 
          className="inline-block w-2.5 h-[18px] bg-purple-500/80 animate-pulse align-text-bottom ml-[1px] shadow-[0_0_8px_rgba(168,85,247,0.6)]" 
          style={{ borderRadius: '1px' }} 
        />
      );
    }

    return spans;
  }, [tokens, colors, streamedValue]);

  /* ── Scroll sync ── */
  const syncScroll = useCallback(() => {
    const ta = textareaRef.current;
    const hl = highlightRef.current;
    const ln = lineNumRef.current;
    if (!ta) return;
    if (hl) { hl.scrollTop = ta.scrollTop; hl.scrollLeft = ta.scrollLeft; }
    if (ln) { ln.scrollTop = ta.scrollTop; }
  }, []);

  /* ── Cursor position tracking ── */
  const updateCursor = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const pos = ta.selectionStart;
    const textUpToCursor = ta.value.slice(0, pos);
    const lineNum = textUpToCursor.split('\n').length;
    const lastNewline = textUpToCursor.lastIndexOf('\n');
    const col = pos - lastNewline; // 1-based
    setCursorLine(lineNum);
    setCursorCol(col);
    setActiveLine(lineNum - 1);
  }, []);

  /* ── Keyboard handler ── */
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      const ta = e.currentTarget;
      const start = ta.selectionStart;
      const end   = ta.selectionEnd;

      /* Ctrl/Cmd+K → inline AI edit */
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        triggerInlineAI();
        return;
      }

      /* Ctrl/Cmd+S → save */
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        e.stopPropagation();
        onSave?.();
        return;
      }

      /* Tab → indent */
      if (e.key === 'Tab') {
        e.preventDefault();
        const indent = '  '; // 2 spaces
        if (start === end) {
          // No selection – insert indent
          const next = displayValue.slice(0, start) + indent + displayValue.slice(end);
          triggerChange(next);
          requestAnimationFrame(() => {
            ta.selectionStart = ta.selectionEnd = start + indent.length;
          });
        } else {
          // Selection: indent each selected line
          const before = localValue.slice(0, start);
          const selected = localValue.slice(start, end);
          const after = localValue.slice(end);
          if (e.shiftKey) {
            // dedent
            const dedented = selected.replace(/^  /gm, '');
            triggerChange(before + dedented + after);
            requestAnimationFrame(() => {
              ta.selectionStart = start;
              ta.selectionEnd   = start + dedented.length;
            });
          } else {
            const indented = selected.replace(/^/gm, indent);
            triggerChange(before + indented + after);
            requestAnimationFrame(() => {
              ta.selectionStart = start;
              ta.selectionEnd   = start + indented.length;
            });
          }
        }
        return;
      }

      /* Auto-close brackets / quotes */
      if (AUTO_CLOSE[e.key] && start === end) {
        e.preventDefault();
        const close = AUTO_CLOSE[e.key];
        const next = localValue.slice(0, start) + e.key + close + localValue.slice(end);
        triggerChange(next);
        requestAnimationFrame(() => {
          ta.selectionStart = ta.selectionEnd = start + 1;
        });
        return;
      }

      /* Backspace – remove paired closer if present */
      if (e.key === 'Backspace' && start === end && start > 0) {
        const prev = localValue[start - 1];
        const next = localValue[start];
        if (AUTO_CLOSE[prev] && AUTO_CLOSE[prev] === next) {
          e.preventDefault();
          const newVal = localValue.slice(0, start - 1) + localValue.slice(start + 1);
          triggerChange(newVal);
          requestAnimationFrame(() => {
            ta.selectionStart = ta.selectionEnd = start - 1;
          });
          return;
        }
      }

      /* Enter – auto-indent to match current line */
      if (e.key === 'Enter') {
        e.preventDefault();
        const textBefore = localValue.slice(0, start);
        const lineStart  = textBefore.lastIndexOf('\n') + 1;
        const currentLine = textBefore.slice(lineStart);
        const indent = currentLine.match(/^(\s*)/)?.[1] ?? '';

        // Extra indent if line ends with opening bracket
        const lastChar = textBefore.trimEnd().slice(-1);
        const extraIndent = ['{', '(', '['].includes(lastChar) ? '  ' : '';

        // If cursor is between opener/closer, split into two lines
        const closer = localValue[end];
        if (extraIndent && ['}', ')', ']'].includes(closer)) {
          const newVal =
            localValue.slice(0, start)
            + '\n' + indent + extraIndent
            + '\n' + indent
            + localValue.slice(end);
          triggerChange(newVal);
          requestAnimationFrame(() => {
            ta.selectionStart = ta.selectionEnd =
              start + 1 + indent.length + extraIndent.length;
          });
        } else {
          const newVal =
            localValue.slice(0, start)
            + '\n' + indent + extraIndent
            + localValue.slice(end);
          triggerChange(newVal);
          requestAnimationFrame(() => {
            ta.selectionStart = ta.selectionEnd =
              start + 1 + indent.length + extraIndent.length;
          });
        }
      }
    },
    [localValue, triggerChange, onSave]
  );

  /* ── Re-sync when value changes externally ── */
  useEffect(() => {
    syncScroll();
  }, [value, syncScroll]);

  /* ── Theme colours ── */
  const bg       = theme === 'dark' ? '#0d0d0e' : '#ffffff';
  const gutterBg = theme === 'dark' ? '#111113' : '#f8f8f8';
  const gutterBorder = theme === 'dark' ? '#27272a' : '#e4e4e7';
  const lineNumColor = theme === 'dark' ? '#4b5563' : '#aaaaaa';
  const lineNumActiveColor = theme === 'dark' ? '#9ca3af' : '#555555';
  const activeLineBg = theme === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.04)';
  const statusBg = theme === 'dark' ? '#18181b' : '#f4f4f5';
  const statusColor = theme === 'dark' ? '#71717a' : '#71717a';
  const statusBorderColor = theme === 'dark' ? '#27272a' : '#e4e4e7';

  /* ── Line number width (dynamic based on digit count) ── */
  const digits = Math.max(2, String(lineCount).length);
  const gutterW = Math.max(GUTTER_WIDTH, digits * 9 + 24);

  return (
    <div
      className={`code-editor-root theme-${theme}`}
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        overflow: 'hidden',
        background: bg,
        minHeight: 0,
      }}
    >
      {/* ── Breadcrumb bar ── */}
      <div
        className="editor-breadcrumb flex items-center justify-between"
        style={{
          background: gutterBg,
          borderBottom: `1px solid ${gutterBorder}`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'between',
          paddingRight: '8px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: 1 }}>
          {/* Compact path — always visible, truncates naturally */}
          <span
            className="editor-breadcrumb-path md:hidden"
            style={{ color: theme === 'dark' ? '#d4d4d4' : '#1a1a1a' }}
            title={filepath}
          >
            {filepath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || filepath}
          </span>
          {/* Full breadcrumb on wider editors */}
          <div className="editor-breadcrumb-segments hidden md:flex" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            {filepath
              .replace(/\\/g, '/')
              .split('/')
              .filter(Boolean)
              .map((seg, i, arr) => (
                <React.Fragment key={i}>
                  <span
                    style={{
                      fontSize: 11,
                      color: i === arr.length - 1
                        ? (theme === 'dark' ? '#d4d4d4' : '#1a1a1a')
                        : (theme === 'dark' ? '#6b7280' : '#9ca3af'),
                      fontFamily: 'inherit',
                      whiteSpace: 'nowrap',
                      maxWidth: i === arr.length - 1 ? 180 : 72,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      fontWeight: i === arr.length - 1 ? 500 : 400,
                      flexShrink: i === arr.length - 1 ? 1 : 0,
                      minWidth: 0,
                    }}
                    title={seg}
                  >
                    {seg}
                  </span>
                  {i < arr.length - 1 && (
                    <span style={{ fontSize: 10, color: theme === 'dark' ? '#4b5563' : '#d1d5db', userSelect: 'none', flexShrink: 0 }}>›</span>
                  )}
                </React.Fragment>
              ))}
          </div>
          {isDirty && (
            <span
              title="Unsaved changes (Ctrl+S to save)"
              style={{
                marginLeft: 6,
                width: 7,
                height: 7,
                borderRadius: '50%',
                background: theme === 'dark' ? '#f59e0b' : '#d97706',
                display: 'inline-block',
                flexShrink: 0,
              }}
            />
          )}
        </div>

        {/* Toolbar Buttons */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
          {/* Toggle Sandbox Preview button */}
          <button
            onClick={onToggleSandbox}
            title={sandboxCollapsed ? "미리보기 열기" : "미리보기 닫기"}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              padding: '2px 8px',
              borderRadius: '4px',
              fontSize: '10.5px',
              fontWeight: 600,
              color: sandboxCollapsed 
                ? (theme === 'dark' ? '#71717a' : '#a1a1aa') 
                : (theme === 'dark' ? '#10b981' : '#059669'), // Green when active
              background: 'transparent',
              border: 'none',
              cursor: 'default',
              outline: 'none',
              transition: 'color 150ms ease',
            }}
          >
            <Globe size={11.5} className={sandboxCollapsed ? "" : "animate-pulse"} />
            <span>Preview</span>
          </button>

          {/* Premium AI Sparkles edit trigger */}
          <button
            onClick={triggerInlineAI}
            title="인라인 AI 코드 편집 (Ctrl+K)"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              padding: '2px 8px',
              borderRadius: '4px',
              fontSize: '10.5px',
              fontWeight: 600,
              color: '#a855f7',
              background: 'transparent',
              border: 'none',
              cursor: 'default',
              outline: 'none',
            }}
            className="hover-ai-button"
          >
            <Sparkles size={11.5} className="animate-pulse" />
            <span>Edit with AI</span>
          </button>
        </div>
      </div>

      {/* ── Editor body ── */}
      <div
        className="editor-body"
        ref={containerRef}
        onContextMenu={(e) => {
          e.preventDefault();
          const ta = textareaRef.current;
          if (!ta) return;
          const selStart = ta.selectionStart;
          const selEnd = ta.selectionEnd;
          const startLine = displayValue.substring(0, selStart).split('\n').length;
          const endLine = displayValue.substring(0, selEnd).split('\n').length;
          const selectedText = selStart !== selEnd ? displayValue.substring(selStart, selEnd) : "";
          
          setContextMenu({ 
            x: e.clientX, 
            y: e.clientY, 
            text: selectedText, 
            startLine, 
            endLine,
            hasSelection: selStart !== selEnd
          });
        }}
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'row',
          overflow: 'hidden',
          minHeight: 0,
          position: 'relative',
        }}
      >
        {/* Line numbers gutter */}
        <div
          className="editor-line-numbers"
          ref={lineNumRef}
          style={{
            width: gutterW,
            minWidth: gutterW,
            background: theme === 'dark' ? '#1E1E1E' : '#F3F3F3',
            borderRight: `1px solid ${theme === 'dark' ? '#333' : '#ddd'}`,
            paddingTop: EDITOR_PADDING_TOP,
            overflowY: 'hidden',
            overflowX: 'hidden',
          }}
        >
          {Array.from({ length: Math.max(1, lineCount) }).map((_, i) => (
            <div
              key={i}
              className={`line-number ${i === activeLine && streamedValue === null ? 'active' : ''}`}
              style={{
                color: i === activeLine ? lineNumActiveColor : lineNumColor,
                fontWeight: i === activeLine ? 500 : 400,
                paddingRight: 12,
                paddingLeft: 8,
              }}
            >
              {i + 1}
            </div>
          ))}
        </div>

        {/* Editor core container */}
        <div className="editor-pane" ref={containerRef} style={{ flex: 1, position: 'relative', overflow: 'hidden' }}>
          {/* Active line highlight */}
          {streamedValue === null && (
            <div
              className="active-line-highlight"
              style={{
                position: 'absolute',
                left: 0,
                right: 0,
                top: `${EDITOR_PADDING_TOP + activeLine * LINE_HEIGHT}px`,
                height: `${LINE_HEIGHT}px`,
                background: activeLineBg,
                pointerEvents: 'none',
                zIndex: 1,
              }}
            />
          )}

          {/* Syntax highlight layer */}
          <pre
            ref={highlightRef}
            aria-hidden="true"
            className="editor-highlight-layer"
            style={{
              paddingTop: EDITOR_PADDING_TOP,
              paddingBottom: 32,
              paddingLeft: EDITOR_PADDING_LEFT_CONTENT,
              color: colors.plain,
              zIndex: 2,
            }}
          >
            {renderedHighlight}
            {streamedValue !== null && (
              <span className="ghost-cursor" style={{ background: theme === 'dark' ? '#aeafb0' : '#1a1a2e', opacity: 0.5, animation: 'blink 1s infinite' }}>&nbsp;</span>
            )}
            {'\n\n'}
          </pre>

          {/* Editable textarea */}
          {isAgentEditing && (
            <div className="absolute top-0 right-4 z-50 mt-3 mr-3 bg-[#1e1e1e]/80 backdrop-blur-sm border border-orange-500/30 rounded px-3 py-1.5 flex items-center gap-2 text-xs text-orange-400 font-sans shadow-lg animate-pulse">
              <Lock size={12} />
              <span>AI Agent가 편집 중입니다 (읽기 전용)</span>
            </div>
          )}
          <textarea
            ref={textareaRef}
            className="editor-textarea"
            value={displayValue}
            onChange={(e) => triggerChange(e.target.value)}
            onScroll={syncScroll}
            onSelect={updateCursor}
            onKeyDown={handleKeyDown}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            readOnly={streamedValue !== null || isAgentEditing}
            style={{
              paddingTop: EDITOR_PADDING_TOP,
              paddingBottom: 32,
              paddingLeft: EDITOR_PADDING_LEFT_CONTENT,
              paddingRight: 16,
              caretColor: theme === 'dark' ? '#aeafb0' : '#1a1a2e',
              zIndex: 3,
            }}
          />

          {/* Context Menu */}
          {contextMenu && (
            <div
              id="custom-context-menu"
              style={{ top: contextMenu.y, left: contextMenu.x, zIndex: 9999 }}
              className="fixed min-w-[220px] bg-[#2d2d2d] dark:bg-[#1e1e1e] border border-zinc-700/50 dark:border-zinc-800 rounded-md shadow-2xl py-1.5 text-[13px] text-zinc-300 font-sans"
            >
              {contextMenu.hasSelection && onAddToChatContext && (
                <>
                  <button
                    onClick={() => {
                      onAddToChatContext(filepath, contextMenu.startLine, contextMenu.endLine, contextMenu.text);
                      setContextMenu(null);
                    }}
                    className="w-full flex items-center justify-between px-4 py-1.5 hover:bg-[#3e3e42] dark:hover:bg-[#2a2d2e] text-left transition-colors text-blue-400"
                  >
                    <span>선택 영역 채팅에 추가</span>
                  </button>
                  <div className="h-[1px] bg-zinc-700/50 dark:bg-zinc-800 my-1.5" />
                </>
              )}

              <button
                onClick={() => { document.execCommand('undo'); setContextMenu(null); }}
                className="w-full flex items-center justify-between px-4 py-1.5 hover:bg-[#3e3e42] dark:hover:bg-[#2a2d2e] text-left transition-colors"
              >
                <span>실행 취소</span>
                <span className="text-[11px] opacity-50 font-sans tracking-wide">Ctrl+Z</span>
              </button>

              <div className="h-[1px] bg-zinc-700/50 dark:bg-zinc-800 my-1.5" />

              <button
                onClick={() => { document.execCommand('cut'); setContextMenu(null); }}
                disabled={!contextMenu.hasSelection}
                className={`w-full flex items-center justify-between px-4 py-1.5 text-left transition-colors ${contextMenu.hasSelection ? 'hover:bg-[#3e3e42] dark:hover:bg-[#2a2d2e]' : 'opacity-40 cursor-not-allowed'}`}
              >
                <span>잘라내기</span>
                <span className="text-[11px] opacity-50 font-sans tracking-wide">Ctrl+X</span>
              </button>

              <button
                onClick={() => { document.execCommand('copy'); setContextMenu(null); }}
                disabled={!contextMenu.hasSelection}
                className={`w-full flex items-center justify-between px-4 py-1.5 text-left transition-colors ${contextMenu.hasSelection ? 'hover:bg-[#3e3e42] dark:hover:bg-[#2a2d2e]' : 'opacity-40 cursor-not-allowed'}`}
              >
                <span>복사</span>
                <span className="text-[11px] opacity-50 font-sans tracking-wide">Ctrl+C</span>
              </button>

              <button
                onClick={async () => {
                  try {
                    const text = await navigator.clipboard.readText();
                    textareaRef.current?.focus();
                    document.execCommand('insertText', false, text);
                  } catch (err) {
                    console.error('Failed to paste:', err);
                  }
                  setContextMenu(null);
                }}
                className="w-full flex items-center justify-between px-4 py-1.5 hover:bg-[#3e3e42] dark:hover:bg-[#2a2d2e] text-left transition-colors"
              >
                <span>붙여넣기</span>
                <span className="text-[11px] opacity-50 font-sans tracking-wide">Ctrl+V</span>
              </button>
              
              <button
                onClick={async () => {
                  try {
                    const text = await navigator.clipboard.readText();
                    textareaRef.current?.focus();
                    document.execCommand('insertText', false, text);
                  } catch (err) {
                    console.error('Failed to paste plain text:', err);
                  }
                  setContextMenu(null);
                }}
                className="w-full flex items-center justify-between px-4 py-1.5 hover:bg-[#3e3e42] dark:hover:bg-[#2a2d2e] text-left transition-colors"
              >
                <span>일반 텍스트로 붙여넣기</span>
                <span className="text-[11px] opacity-50 font-sans tracking-wide">Ctrl+Shift+V</span>
              </button>

              <div className="h-[1px] bg-zinc-700/50 dark:bg-zinc-800 my-1.5" />

              <button
                onClick={() => {
                  textareaRef.current?.select();
                  setContextMenu(null);
                }}
                className="w-full flex items-center justify-between px-4 py-1.5 hover:bg-[#3e3e42] dark:hover:bg-[#2a2d2e] text-left transition-colors"
              >
                <span>모두 선택</span>
                <span className="text-[11px] opacity-50 font-sans tracking-wide">Ctrl+A</span>
              </button>
            </div>
          )}

          {/* Floating Inline AI Box (Ctrl+K) */}
          {inlinePrompt?.isOpen && (
            <div
              style={{
                position: "absolute",
                left: "60px",
                right: "16px",
                top: `${Math.max(12, Math.min(inlinePrompt.cursorY + LINE_HEIGHT, (textareaRef.current?.clientHeight || 400) - 180))}px`,
                zIndex: 100,
              }}
              className="flex justify-center"
            >
              <div className="w-full max-w-[500px] bg-zinc-50 dark:bg-zinc-900 border border-zinc-250 dark:border-zinc-800 rounded-xl shadow-2xl p-3 flex flex-col gap-2.5 text-zinc-800 dark:text-zinc-200">
                {/* Header */}
                <div className="flex items-center gap-1.5 text-[10px] font-semibold text-zinc-450 dark:text-zinc-550 uppercase tracking-wider select-none">
                  <Sparkles size={11} className="text-purple-500 animate-pulse" />
                  <span>Inline AI Assistant ({getLanguageLabel(filepath)})</span>
                  <button
                    onClick={handleRejectChange}
                    className="ml-auto p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-800"
                  >
                    <X size={12} />
                  </button>
                </div>

                {/* Input Prompt */}
                {inlinePrompt.proposedCode === null ? (
                  <div className="flex gap-2">
                    <input
                      autoFocus
                      type="text"
                      value={inlinePrompt.prompt}
                      onChange={(e) =>
                        setInlinePrompt((prev) =>
                          prev ? { ...prev, prompt: e.target.value } : null
                        )
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          handleInlineAISubmit();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          handleRejectChange();
                        }
                      }}
                      disabled={inlinePrompt.isGenerating}
                      placeholder="AI에게 코드 수정/추가 요청사항을 입력하세요..."
                      className="flex-1 h-8 px-2.5 rounded-lg border border-zinc-250 dark:border-zinc-750 bg-white dark:bg-zinc-950 text-xs outline-none focus:border-purple-500 dark:focus:border-purple-500 text-zinc-900 dark:text-zinc-100 disabled:opacity-60"
                    />
                    <button
                      onClick={handleInlineAISubmit}
                      disabled={inlinePrompt.isGenerating || !inlinePrompt.prompt.trim()}
                      className="h-8 px-3.5 rounded-lg text-xs font-semibold bg-zinc-900 dark:bg-zinc-100 hover:bg-zinc-800 dark:hover:bg-zinc-200 text-white dark:text-zinc-950 transition-colors shadow-sm disabled:opacity-55 cursor-default flex items-center justify-center gap-1.5"
                    >
                      {inlinePrompt.isGenerating ? (
                        <>
                          <Loader2 size={12} className="animate-spin" />
                          <span>생성 중</span>
                        </>
                      ) : (
                        <span>실행</span>
                      )}
                    </button>
                  </div>
                ) : (
                  /* Diff view and Accept/Reject buttons */
                  <div className="flex flex-col gap-2.5">
                    <div className="flex flex-col gap-1.5">
                      <div className="flex flex-col gap-1">
                        <span className="text-[9px] font-semibold text-red-500 uppercase tracking-wider select-none">기존 코드 (Original)</span>
                        <div className="bg-red-500/10 border border-red-500/20 rounded-lg p-2 font-mono text-[10px] text-red-650 dark:text-red-400 max-h-[100px] overflow-y-auto whitespace-pre-wrap select-text">
                          {inlinePrompt.selectedText}
                        </div>
                      </div>
                      <div className="flex flex-col gap-1">
                        <span className="text-[9px] font-semibold text-emerald-500 uppercase tracking-wider select-none">수정안 (Proposed)</span>
                        <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-lg p-2 font-mono text-[10px] text-emerald-650 dark:text-emerald-400 max-h-[100px] overflow-y-auto whitespace-pre-wrap select-text">
                          {inlinePrompt.proposedCode}
                        </div>
                      </div>
                    </div>

                    {/* Actions */}
                    <div className="flex items-center justify-end gap-2 mt-1">
                      <button
                        onClick={handleRejectChange}
                        className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-zinc-150 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300 border border-zinc-200/10 transition-colors cursor-default"
                      >
                        거절 (Esc)
                      </button>
                      <button
                        onClick={handleAcceptChange}
                        className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-blue-600 hover:bg-blue-500 text-white shadow-sm shadow-blue-500/10 hover:shadow-blue-500/20 transition-all cursor-default flex items-center gap-1"
                      >
                        <Check size={12} className="stroke-[2.5]" />
                        <span>적용 (Ctrl+Enter)</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Status bar ── */}
      <div
        className="editor-statusbar"
        style={{
          background: statusBg,
          color: statusColor,
          borderTopColor: statusBorderColor,
        }}
      >
        <span>Ln {cursorLine}, Col {cursorCol}</span>
        <span className="statusbar-hide-narrow">{lineCount} lines</span>
        <span
          className="statusbar-filename statusbar-hide-xs"
          title={filepath}
        >
          {filepath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || filepath}
        </span>
        <span className="statusbar-secondary statusbar-hide-narrow">{getLanguageLabel(filepath)}</span>
        <span className="statusbar-secondary statusbar-hide-xs">UTF-8</span>
        <span className="statusbar-secondary statusbar-hide-narrow">Spaces: 2</span>
        {isDirty && (
          <span className="statusbar-secondary" style={{ color: theme === 'dark' ? '#f59e0b' : '#d97706', fontWeight: 500 }}>
            ● Unsaved
          </span>
        )}
      </div>
    </div>
  );
});
