import React, { useState, useRef, useEffect, useCallback } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow, type Window } from '@tauri-apps/api/window';
import { Minus, X, Settings, Cpu } from 'lucide-react';

function getAppWindow(): Window | null {
  if (!isTauri()) return null;
  return getCurrentWindow();
}

function MaximizeIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 11 11" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" rx="0.3" />
    </svg>
  );
}

function RestoreIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 11 11" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
      <rect x="2.5" y="0.5" width="6" height="6" rx="0.3" />
      <rect x="0.5" y="2.5" width="6" height="6" rx="0.3" />
    </svg>
  );
}

interface TitlebarProps {
  projectName?: string;
  dropdownContent?: React.ReactNode;
  surgeryContent?: React.ReactNode;
}

export const Titlebar: React.FC<TitlebarProps> = ({
  projectName,
  dropdownContent,
  surgeryContent
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [isSurgeryOpen, setIsSurgeryOpen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const surgeryRef = useRef<HTMLDivElement>(null);

  const syncMaximizedState = useCallback(async () => {
    const appWindow = getAppWindow();
    if (!appWindow) return;
    try {
      const maximized = await appWindow.isMaximized();
      setIsMaximized(maximized);
    } catch (error) {
      console.error("Failed to read maximized state:", error);
    }
  }, []);

  const handleMinimize = () => {
    getAppWindow()?.minimize();
  };

  const handleMaximize = async () => {
    const appWindow = getAppWindow();
    if (!appWindow) return;
    try {
      const maximized = await appWindow.isMaximized();
      if (maximized) {
        await appWindow.unmaximize();
      } else {
        await appWindow.maximize();
      }
      setIsMaximized(!maximized);
    } catch (error) {
      console.error("Failed to toggle maximize:", error);
    }
  };

  const handleClose = () => {
    getAppWindow()?.close();
  };

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
      if (surgeryRef.current && !surgeryRef.current.contains(event.target as Node)) {
        setIsSurgeryOpen(false);
      }
    };
    if (isOpen || isSurgeryOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen, isSurgeryOpen]);

  // Track maximized state (title bar double-click, OS snap, etc.)
  useEffect(() => {
    const appWindow = getAppWindow();
    if (!appWindow) return;

    let active = true;
    let unlistenFn: (() => void) | undefined;

    const init = async () => {
      try {
        if (active) {
          await syncMaximizedState();
        }

        const unlisten = await appWindow.onResized(async () => {
          if (active) {
            await syncMaximizedState();
          }
        });

        if (active) {
          unlistenFn = unlisten;
        } else {
          unlisten();
        }
      } catch (error) {
        console.error("Error initializing window listeners:", error);
      }
    };

    init();

    return () => {
      active = false;
      if (unlistenFn) {
        unlistenFn();
      }
    };
  }, [syncMaximizedState]);

  return (
    <div 
      className="flex items-center justify-between h-12 bg-white dark:bg-zinc-950 border-b border-zinc-200 dark:border-zinc-800 select-none px-4 shrink-0 relative z-50"
    >
      {/* Left: Logo */}
      <div className="flex items-center space-x-2.5" data-tauri-drag-region>
        <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100 tracking-tight" data-tauri-drag-region>
          Genesis AI
        </span>
        <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500 font-mono select-none" data-tauri-drag-region>
          v1.0
        </span>
      </div>

      {/* Draggable spacer — fills gap without blocking window controls */}
      <div className="flex-1 h-full min-w-0" data-tauri-drag-region />

      {/* Center: Folder Name */}
      <div 
        className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 flex items-center space-x-2 text-xs md:text-sm text-zinc-850 dark:text-zinc-200 font-semibold select-none pointer-events-none"
        data-tauri-drag-region
      >
        <span data-tauri-drag-region>{projectName || "Untitled"}</span>
      </div>

      {/* Right: Actions & Window controls */}
      <div className="flex items-center space-x-1 relative">


        {/* Surgery Button */}
        <div ref={surgeryRef} className="relative flex items-center">
          <button
            onClick={() => setIsSurgeryOpen(!isSurgeryOpen)}
            className={`p-1.5 rounded-md transition-colors ${isSurgeryOpen ? 'bg-zinc-100 dark:bg-zinc-900 text-zinc-800 dark:text-zinc-100' : 'hover:bg-zinc-100 dark:hover:bg-zinc-900 text-zinc-400 hover:text-zinc-900 dark:text-zinc-500 dark:hover:text-zinc-100'}`}
            title="Genesis Surgery & Training"
          >
            <Cpu size={15} />
          </button>

          {/* Surgery Dropdown Popup */}
          {isSurgeryOpen && surgeryContent && (
            <div className="absolute right-0 top-9 w-[940px] max-h-[85vh] overflow-y-auto bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg shadow-xl p-4 z-50 animate-in fade-in slide-in-from-top-2 duration-150 scrollbar-thin">
              {surgeryContent}
            </div>
          )}
        </div>

        {/* Settings Button */}
        <div ref={dropdownRef} className="relative flex items-center">
          <button
            onClick={() => setIsOpen(!isOpen)}
            className={`p-1.5 rounded-md transition-colors ${isOpen ? 'bg-zinc-100 dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100' : 'hover:bg-zinc-100 dark:hover:bg-zinc-900 text-zinc-400 hover:text-zinc-900 dark:text-zinc-500 dark:hover:text-zinc-100'}`}
            title="Settings"
          >
            <Settings size={15} className={isOpen ? 'animate-spin-once' : ''} />
          </button>

          {/* Settings Dropdown Dropdown Popup */}
          {isOpen && dropdownContent && (
            <div className="absolute right-0 top-9 w-96 max-h-[80vh] overflow-y-auto bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg shadow-xl py-1 z-50 animate-in fade-in slide-in-from-top-2 duration-150">
              {dropdownContent}
            </div>
          )}
        </div>

        {/* Vertical divider */}
        <div className="h-4 w-[1px] bg-zinc-200 dark:bg-zinc-800 mx-1.5"></div>

        {/* Window control buttons — no drag region so clicks always work */}
        <button 
          type="button"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={handleMinimize}
          className="flex items-center justify-center w-8 h-8 rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-900 text-zinc-400 hover:text-zinc-900 dark:text-zinc-500 dark:hover:text-zinc-100 transition-colors"
          title="Minimize"
        >
          <Minus size={14} />
        </button>
        <button 
          type="button"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={handleMaximize}
          className="flex items-center justify-center w-8 h-8 rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-900 text-zinc-400 hover:text-zinc-900 dark:text-zinc-500 dark:hover:text-zinc-100 transition-colors"
          title={isMaximized ? "Restore Down" : "Maximize"}
        >
          {isMaximized ? <RestoreIcon /> : <MaximizeIcon />}
        </button>
        <button 
          type="button"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={handleClose}
          className="flex items-center justify-center w-8 h-8 rounded-md hover:bg-red-50 dark:hover:bg-red-950/20 text-zinc-400 hover:text-red-600 dark:text-zinc-500 dark:hover:text-red-500 transition-colors"
          title="Close"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
};

