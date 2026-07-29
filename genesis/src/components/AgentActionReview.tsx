import React, { useState } from "react";
import { 
  ChevronDown, ChevronRight, X, Check, 
  FileText, Settings, FileJson, Terminal, 
  FileCode2, LayoutTemplate, Hexagon, FileCode
} from "lucide-react";
import { PendingPatch } from "../services/agent/approvalManager";

interface AgentActionReviewProps {
  pendingPatches: PendingPatch[];
  onFileClick?: (filePath: string) => void;
  onUndoAll?: () => void;
  onKeepAll?: () => void;
}

export const AgentActionReview: React.FC<AgentActionReviewProps> = ({ 
  pendingPatches, 
  onFileClick,
  onUndoAll,
  onKeepAll
}) => {
  const [isExpanded, setIsExpanded] = useState(true);
  const [selectedPatchId, setSelectedPatchId] = useState<string | null>(
    pendingPatches.length > 0 ? pendingPatches[0].id : null
  );

  if (pendingPatches.length === 0) return null;

  const handleToggleExpand = () => setIsExpanded(!isExpanded);

  const getFileIcon = (filename: string) => {
    const ext = filename.split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'txt':
      case 'md':
        return <FileText size={12} className="text-zinc-400 shrink-0" />;
      case 'toml':
      case 'ini':
      case 'yaml':
      case 'yml':
        return <Settings size={12} className="text-zinc-400 shrink-0" />;
      case 'json':
        return <FileJson size={12} className="text-yellow-500 shrink-0" />;
      case 'tsx':
      case 'jsx':
        return <LayoutTemplate size={12} className="text-cyan-500 shrink-0" />;
      case 'ts':
        return <FileCode2 size={12} className="text-blue-500 shrink-0" />;
      case 'py':
        return <FileCode size={12} className="text-yellow-600 shrink-0" />;
      case 'ps1':
      case 'sh':
      case 'bat':
        return <Terminal size={12} className="text-green-500 shrink-0" />;
      case 'rs':
        return <Hexagon size={12} className="text-orange-600 shrink-0" />;
      default:
        return <FileCode size={12} className="text-zinc-500 shrink-0" />;
    }
  };

  // Render individual file item in the list
  const renderFileItem = (patch: PendingPatch) => {
    const filename = patch.filePath.split(/[/\\]/).pop() || patch.filePath;
    const isSelected = patch.id === selectedPatchId;
    const added = patch.stats?.added || 0;
    const removed = patch.stats?.removed || 0;
    
    return (
      <div 
        key={patch.id}
        onClick={() => {
          setSelectedPatchId(patch.id);
          onFileClick?.(patch.filePath);
        }}
        className={`group flex items-center justify-between px-3 py-1 cursor-pointer text-[12px] font-sans select-none rounded-md transition-colors ${
          isSelected 
            ? "bg-zinc-200/50 dark:bg-zinc-800/80" 
            : "hover:bg-zinc-100 dark:hover:bg-zinc-800/40"
        }`}
      >
        <div className="flex items-center gap-2 overflow-hidden flex-1">
          {getFileIcon(filename)}
          <span className="truncate text-zinc-700 dark:text-zinc-300 font-medium">
            {filename}
          </span>
          <div className="flex items-center gap-1.5 ml-1 shrink-0 text-[10.5px] font-mono">
            {added > 0 && <span className="text-emerald-500">+{added}</span>}
            {removed > 0 && <span className="text-red-500">-{removed}</span>}
          </div>
        </div>
        
        {/* Inline Undo/Keep icons on hover */}
        <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
          <button 
            onClick={(e) => { e.stopPropagation(); patch.onReject(); }}
            className="p-0.5 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-700 transition-colors"
            title="Undo"
          >
            <X size={12} strokeWidth={2.5} />
          </button>
          <button 
            onClick={(e) => { e.stopPropagation(); patch.onApprove(patch.proposedContent); }}
            className="p-0.5 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-700 transition-colors"
            title="Keep"
          >
            <Check size={12} strokeWidth={2.5} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="ml-2 mb-[-1px] z-0 rounded-t-xl rounded-b-none bg-zinc-50 dark:bg-[#1e1e1e] border border-b-0 border-zinc-200/80 dark:border-zinc-800/80 overflow-hidden flex flex-col font-sans transition-all duration-300">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-transparent">
        <div 
          onClick={handleToggleExpand}
          className="flex items-center gap-1 cursor-pointer text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200 transition-colors"
        >
          {isExpanded ? <ChevronDown size={14} className="opacity-70" /> : <ChevronRight size={14} className="opacity-70" />}
          <span className="text-[12px] font-medium">{pendingPatches.length} Files</span>
        </div>
        
        <div className="flex items-center gap-3 text-[11.5px] font-medium text-zinc-600 dark:text-zinc-300">
          <button 
            onClick={onUndoAll}
            className="hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
          >
            Undo All
          </button>
          <button 
            onClick={onKeepAll}
            className="hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
          >
            Keep All
          </button>
          <button 
            onClick={() => onFileClick?.(pendingPatches[0].filePath)}
            className="bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 hover:opacity-90 px-2.5 py-0.5 rounded-md transition-opacity ml-1 text-[11px]"
          >
            Review
          </button>
        </div>
      </div>

      {/* File List */}
      {isExpanded && (
        <div className="flex flex-col p-1 pt-0 max-h-[200px] overflow-y-auto scrollbar-thin">
          {pendingPatches.map(renderFileItem)}
        </div>
      )}
    </div>
  );
};
