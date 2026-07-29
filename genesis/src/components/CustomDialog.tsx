import React, { useState, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { AlertCircle, HelpCircle, X } from "lucide-react";
import { DialogService, DialogOptions } from "../services/dialogService";

export const CustomDialog: React.FC = () => {
  const [activeDialog, setActiveDialog] = useState<DialogOptions | null>(null);

  useEffect(() => {
    // Subscribe to DialogService events
    const unsubscribe = DialogService.subscribe((dialog) => {
      setActiveDialog(dialog);
    });
    return unsubscribe;
  }, []);

  // Handle keyboard events when modal is open
  useEffect(() => {
    if (!activeDialog) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        handleResolve(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        handleResolve(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  }, [activeDialog]);

  const handleResolve = (value: boolean) => {
    if (activeDialog) {
      activeDialog.resolve(value);
      setActiveDialog(null);
    }
  };

  return (
    <AnimatePresence>
      {activeDialog && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center overflow-hidden">
          {/* Backdrop Overlay */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="absolute inset-0 bg-zinc-950/40 dark:bg-black/60 backdrop-blur-[2px]"
            onClick={() => {
              // Click backdrop cancels confirm dialogs, or does nothing for alerts
              if (activeDialog.type === "confirm") {
                handleResolve(false);
              }
            }}
          />

          {/* Modal Container */}
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 10 }}
            transition={{ type: "spring", duration: 0.25, bounce: 0.1 }}
            className="relative w-full max-w-[420px] mx-4 bg-white dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800/80 rounded-2xl shadow-2xl p-5 select-none z-10 overflow-hidden"
          >
            {/* Top decorative line */}
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-blue-500 to-indigo-500" />

            {/* Close button */}
            <button
              onClick={() => handleResolve(false)}
              className="absolute top-3.5 right-3.5 p-1 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
            >
              <X size={15} />
            </button>

            {/* Content Body */}
            <div className="flex gap-4 items-start mt-2">
              <div className="shrink-0 mt-0.5">
                {activeDialog.type === "confirm" ? (
                  <div className="flex items-center justify-center w-10 h-10 rounded-full bg-blue-50 dark:bg-blue-950/30 text-blue-500 dark:text-blue-400">
                    <HelpCircle size={22} className="stroke-[2]" />
                  </div>
                ) : (
                  <div className="flex items-center justify-center w-10 h-10 rounded-full bg-amber-50 dark:bg-amber-950/30 text-amber-500 dark:text-amber-400">
                    <AlertCircle size={22} className="stroke-[2]" />
                  </div>
                )}
              </div>

              <div className="flex-1 min-w-0">
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 mb-1 leading-snug">
                  {activeDialog.title}
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 whitespace-pre-wrap leading-relaxed break-all select-text">
                  {activeDialog.message}
                </p>
              </div>
            </div>

            {/* Actions Footer */}
            <div className="flex items-center justify-end gap-2 mt-6">
              {activeDialog.type === "confirm" && (
                <button
                  onClick={() => handleResolve(false)}
                  className="px-4 py-1.5 text-xs font-semibold rounded-lg bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300 border border-zinc-200/10 transition-colors cursor-default"
                >
                  취소
                </button>
              )}
              <button
                onClick={() => handleResolve(true)}
                className="px-4 py-1.5 text-xs font-semibold rounded-lg bg-blue-600 hover:bg-blue-500 text-white shadow-sm shadow-blue-500/10 hover:shadow-blue-500/20 transition-all cursor-default"
              >
                확인
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
