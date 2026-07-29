import React, { useEffect, useState } from 'react';
import { SessionManager, SessionFileChange } from '../services/agent/sessionManager';
import { FileCode, ChevronDown, ChevronRight, FileJson, FileText, Terminal, Code2 } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';

interface ComposerReviewPanelProps {
  onSelectFile: (path: string) => void;
  onUndoAll: () => void;
  onKeepAll: () => void;
}

export const ComposerReviewPanel: React.FC<ComposerReviewPanelProps> = ({
  onSelectFile,
  onUndoAll,
  onKeepAll,
}) => {
  const [changes, setChanges] = useState<SessionFileChange[]>([]);
  const [isExpanded, setIsExpanded] = useState(true);

  useEffect(() => {
    const unsubscribe = SessionManager.addObserver((newChanges) => {
      setChanges(newChanges);
    });
    return unsubscribe;
  }, []);

  if (changes.length === 0) return null;

  const getFileIcon = (path: string) => {
    if (path.endsWith('.ts') || path.endsWith('.tsx')) return <Code2 size={13} className="text-blue-400" />;
    if (path.endsWith('.js') || path.endsWith('.jsx')) return <FileCode size={13} className="text-yellow-400" />;
    if (path.endsWith('.json')) return <FileJson size={13} className="text-green-400" />;
    if (path.endsWith('.py')) return <Code2 size={13} className="text-yellow-500" />;
    if (path.endsWith('.rs')) return <Code2 size={13} className="text-orange-500" />;
    if (path.endsWith('.sh') || path.endsWith('.ps1')) return <Terminal size={13} className="text-gray-400" />;
    return <FileText size={13} className="text-gray-400" />;
  };

  return (
    <AnimatePresence>
      <motion.div 
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: 10 }}
        transition={{ type: "spring", bounce: 0, duration: 0.3 }}
        className="w-[calc(100%-16px)] ml-2 mb-[-1px] z-0 rounded-t-xl bg-zinc-50 dark:bg-zinc-900 border border-b-0 border-zinc-250/60 dark:border-zinc-800/80 overflow-hidden flex flex-col font-sans"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-3 py-1 bg-zinc-100/50 dark:bg-zinc-800/30">
          <div 
            className="flex items-center gap-1.5 cursor-pointer hover:text-zinc-900 dark:hover:text-white text-zinc-600 dark:text-zinc-400"
            onClick={() => setIsExpanded(!isExpanded)}
          >
            {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span className="text-[11.5px] font-medium">{changes.length} Files</span>
          </div>
          <div className="flex items-center gap-3 text-[11.5px] font-medium">
            <button 
              onClick={onUndoAll}
              className="text-zinc-500 hover:text-red-500 transition-colors"
            >
              Undo All
            </button>
            <button 
              onClick={onKeepAll}
              className="text-blue-500 hover:text-blue-600 dark:text-[#6cb2ff] dark:hover:text-blue-400 transition-colors"
            >
              Keep All
            </button>
          </div>
        </div>

        {/* File List */}
        <AnimatePresence initial={false}>
          {isExpanded && (
            <motion.div 
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ type: "spring", bounce: 0, duration: 0.2 }}
              className="overflow-hidden border-t border-zinc-200/50 dark:border-zinc-800/50"
            >
              <div className="max-h-40 overflow-y-auto custom-scrollbar flex flex-col py-1">
                <AnimatePresence>
                  {changes.map((change, index) => {
                    const fileName = change.path.split(/[/\\]/).pop() || change.path;
                    return (
                      <motion.div 
                        key={change.path}
                        initial={{ opacity: 0, x: -5 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, scale: 0.95 }}
                        transition={{ delay: index * 0.03 }}
                        className="group flex items-center justify-between px-3 py-0.5 hover:bg-zinc-100 dark:hover:bg-zinc-800/50 cursor-pointer"
                        onClick={() => onSelectFile(change.path)}
                      >
                        <div className="flex items-center gap-2 overflow-hidden">
                          {getFileIcon(fileName)}
                          <span className="text-zinc-700 dark:text-zinc-300 truncate text-[11px] font-medium">{fileName}</span>
                        </div>
                        <div className="flex items-center gap-2 text-[10.5px] font-mono">
                          {change.addedLines > 0 && (
                            <span className="text-green-500 dark:text-green-400">+{change.addedLines}</span>
                          )}
                          {change.removedLines > 0 && (
                            <span className="text-red-500 dark:text-red-400">-{change.removedLines}</span>
                          )}
                          <button 
                            className="whitespace-nowrap opacity-0 group-hover:opacity-100 bg-white dark:bg-zinc-700 border border-zinc-200 dark:border-zinc-600 text-zinc-600 dark:text-zinc-200 px-1.5 py-0 text-[10px] rounded ml-1 hover:bg-zinc-50 dark:hover:bg-zinc-600 transition-all shadow-sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectFile(change.path);
                            }}
                          >
                            리뷰
                          </button>
                        </div>
                      </motion.div>
                    );
                  })}
                </AnimatePresence>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </AnimatePresence>
  );
};
