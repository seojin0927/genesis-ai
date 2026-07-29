import React, { useMemo, useEffect } from 'react';
import { tokenize, DARK_THEME } from './tokenizer';
import { computeLineDiff } from '../services/filesystem/diff';
import { groupDiffHunks } from '../services/stream/diff/hunkCollapse';
import { SessionFileChange, SessionManager } from '../services/agent/sessionManager';
import { Check, X, Sparkles, Code2, Undo } from 'lucide-react';
import { FileSystemService } from '../services/filesystem/fileSystemService';
import { Workspace } from '../services/project/workspace';

interface DiffEditorProps {
  change: SessionFileChange;
  onAccept: () => void;
  onReject: () => void;
}

export const DiffEditor: React.FC<DiffEditorProps> = ({ change, onAccept, onReject }) => {
  const diffLines = useMemo(() => {
    return computeLineDiff(change.originalContent, change.currentContent);
  }, [change.originalContent, change.currentContent]);

  // Group diffLines into hunks
  const hunks = useMemo(() => groupDiffHunks(diffLines), [diffLines]);

  const handleAcceptHunk = async (hunkLines: typeof diffLines) => {
    // To accept a hunk, we apply its changes to originalContent.
    // Meaning we update originalContent to have the 'added' lines and not have 'removed' lines.
    // Easiest way: Reconstruct originalContent by taking current originalContent, 
    // but for this hunk, we use what's in currentContent.
    // Wait, simpler: SessionManager has no "updateOriginalContent" API directly.
    // Let's reconstruct both contents.
    const newOriginalLines: string[] = [];
    
    // We iterate diffLines. If a line is in this hunk, we treat it as accepted (meaning we keep 'added' in original, and omit 'removed' from original).
    // If it's NOT in this hunk, we keep its old behavior (keep 'removed' in original, omit 'added' from original).
    const hunkSet = new Set(hunkLines);
    
    diffLines.forEach(line => {
      if (line.content === '···') return;
      if (hunkSet.has(line)) {
        if (line.type === 'added' || line.type === 'normal') {
          newOriginalLines.push(line.content);
        }
      } else {
        if (line.type === 'removed' || line.type === 'normal') {
          newOriginalLines.push(line.content);
        }
      }
    });

    const newOriginal = newOriginalLines.join('\n');
    SessionManager.recordFileChange(change.path, newOriginal, change.currentContent);
  };

  const handleRejectHunk = async (hunkLines: typeof diffLines) => {
    // To reject a hunk, we revert currentContent to match originalContent for this hunk.
    const newCurrentLines: string[] = [];
    const hunkSet = new Set(hunkLines);

    diffLines.forEach(line => {
      if (line.content === '···') return;
      if (hunkSet.has(line)) {
        if (line.type === 'removed' || line.type === 'normal') {
          newCurrentLines.push(line.content);
        }
      } else {
        if (line.type === 'added' || line.type === 'normal') {
          newCurrentLines.push(line.content);
        }
      }
    });

    const newCurrent = newCurrentLines.join('\n');
    await FileSystemService.writeFile(change.path, newCurrent);
    Workspace.updateTabContent(change.path, newCurrent);
    Workspace.saveTab(change.path);
    SessionManager.recordFileChange(change.path, change.originalContent, newCurrent);
  };

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        onAccept();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        onReject();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onAccept, onReject]);

  const renderLine = (line: typeof diffLines[0], index: number) => {
    const isAdded = line.type === 'added';
    const isRemoved = line.type === 'removed';
    
    let bgColor = 'bg-transparent';
    if (isAdded) bgColor = 'bg-green-500/20';
    if (isRemoved) bgColor = 'bg-red-500/20';

    const tokens = tokenize(line.content || ' ', change.path);
    const renderedText = tokens.map((t, index) => (
      <span key={index} style={{ color: DARK_THEME[t.type as keyof typeof DARK_THEME] || DARK_THEME.plain }}>
        {t.text}
      </span>
    ));

    return (
      <div key={index} className={`flex font-mono text-[13px] leading-[20px] whitespace-pre ${bgColor} ${isRemoved ? 'line-through opacity-80' : ''}`}>
        <div className="w-12 shrink-0 border-r border-[#444] text-right pr-2 text-gray-500 select-none bg-[#1e1e1e]">
          {line.oldLineNumber || ' '}
        </div>
        <div className="w-12 shrink-0 border-r border-[#444] text-right pr-2 text-gray-500 select-none bg-[#1e1e1e]">
          {line.newLineNumber || ' '}
        </div>
        <div className="w-6 shrink-0 text-center select-none">
          {isAdded ? <span className="text-green-500">+</span> : isRemoved ? <span className="text-red-500">-</span> : ' '}
        </div>
        <div className="flex-1 pl-2 overflow-visible">
          {renderedText}
        </div>
      </div>
    );
  };

  const renderHunk = (hunk: typeof hunks[0], index: number) => {
    if (hunk.type === 'normal') {
      return (
        <div key={`hunk-${index}`}>
          {hunk.lines.map((line, i) => renderLine(line, hunk.startIndex + i))}
        </div>
      );
    }

    return (
      <div key={`hunk-${index}`} className="relative group border-y border-[#3c3c3c] bg-[#252526] my-2">
        <div className="sticky top-0 z-10 flex items-center justify-end px-4 py-1 bg-[#252526] border-b border-[#3c3c3c] shadow-sm">
          <div className="flex gap-2">
            <button 
              onClick={() => handleRejectHunk(hunk.lines)}
              className="flex items-center gap-1 px-2 py-0.5 text-xs text-red-400 hover:text-white hover:bg-red-500 rounded transition-colors"
            >
              <Undo size={12} /> Reject Block
            </button>
            <button 
              onClick={() => handleAcceptHunk(hunk.lines)}
              className="flex items-center gap-1 px-2 py-0.5 text-xs text-green-400 hover:text-white hover:bg-green-600 rounded transition-colors"
            >
              <Check size={12} /> Accept Block
            </button>
          </div>
        </div>
        <div>
          {hunk.lines.map((line, i) => renderLine(line, hunk.startIndex + i))}
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col h-full w-full bg-[#1e1e1e] overflow-hidden text-gray-300">
      {/* Diff Toolbar */}
      <div className="flex items-center justify-between px-4 py-2 bg-[#252526] border-b border-[#3c3c3c]">
        <div className="flex items-center gap-2">
          <Code2 size={16} className="text-blue-400" />
          <span className="font-semibold text-sm">{change.path.split(/[/\\]/).pop()}</span>
          <span className="text-xs text-gray-500 ml-2">(Previewing Changes)</span>
        </div>
        <div className="flex items-center gap-2">
          <button 
            onClick={onReject}
            className="flex items-center gap-1 text-xs px-3 py-1.5 rounded bg-[#3c3c3c] hover:bg-red-500/80 hover:text-white transition-colors"
          >
            <X size={14} /> Reject
          </button>
          <button 
            onClick={onAccept}
            className="flex items-center gap-1 text-xs px-3 py-1.5 rounded bg-green-600 hover:bg-green-500 text-white transition-colors"
          >
            <Check size={14} /> Accept
          </button>
          <button className="flex items-center gap-1 text-xs px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-white transition-colors ml-2">
            <Sparkles size={14} /> Edit with AI
          </button>
        </div>
      </div>

      {/* Diff Content & Minimap */}
      <div className="flex-1 overflow-hidden flex relative">
        <div className="flex-1 overflow-auto custom-scrollbar bg-[#1e1e1e]">
          <div className="py-2 inline-block min-w-full">
            {hunks.map((hunk, index) => renderHunk(hunk, index))}
          </div>
        </div>

        {/* Diff Minimap */}
        <div className="w-2 shrink-0 bg-[#252526] border-l border-[#3c3c3c] relative">
          {diffLines.map((line, index) => {
            if (line.type === 'normal') return null;
            const topPercent = (index / diffLines.length) * 100;
            return (
              <div 
                key={index}
                className={`absolute w-full h-[2px] ${line.type === 'added' ? 'bg-green-500' : 'bg-red-500'}`}
                style={{ top: `${topPercent}%` }}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
};
