import { useEffect, useRef, useCallback } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import { getXtermOptions } from "./xtermTheme";
import { subscribePtyOutput, getSessionOutputBuffer } from "./hooks/useTerminalPty";

interface TerminalXtermProps {
  sessionId: string;
  cwd: string;
  isActive: boolean;
  theme?: "light" | "dark";
  onReady?: (cols: number, rows: number) => void | Promise<void>;
  onData?: (data: string) => void;
  onResize?: (cols: number, rows: number) => void;
  onOpenPath?: (path: string, line?: number) => void;
}

export function TerminalXterm({
  sessionId,
  cwd,
  isActive,
  theme = "dark",
  onReady,
  onData,
  onResize,
  onOpenPath,
}: TerminalXtermProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);

  const handlePathClick = useCallback(
    (event: MouseEvent, uri: string) => {
      if (!onOpenPath) return;
      const match = uri.match(/^(.+?)(?::(\d+))?(?::(\d+))?$/);
      if (match) {
        event.preventDefault();
        onOpenPath(match[1], match[2] ? parseInt(match[2], 10) : undefined);
      }
    },
    [onOpenPath]
  );

  useEffect(() => {
    if (!containerRef.current) return;

    const term = new Terminal(getXtermOptions(theme));
    const fit = new FitAddon();
    const search = new SearchAddon();
    const webLinks = new WebLinksAddon((event, uri) => handlePathClick(event, uri));

    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(webLinks);
    term.open(containerRef.current);

    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    const unsubOutput = subscribePtyOutput((sid, data) => {
      if (sid === sessionId && termRef.current) {
        termRef.current.write(data);
      }
    });

    const dataDisposable = term.onData((data) => {
      onData?.(data);
    });

    const resizeObserver = new ResizeObserver(() => {
      if (!fitRef.current || !termRef.current) return;
      fitRef.current.fit();
      onResize?.(term.cols, term.rows);
    });
    resizeObserver.observe(containerRef.current);

    requestAnimationFrame(async () => {
      fit.fit();
      
      // Prevent overlapping text by recalculating metrics after fonts load
      document.fonts.ready.then(() => {
        if (!termRef.current || !fitRef.current) return;
        // Force xterm to recalculate character widths
        termRef.current.options.fontFamily = termRef.current.options.fontFamily;
        fitRef.current.fit();
      });

      const { cols, rows } = term;
      await onReady?.(cols, rows);
      const buf = getSessionOutputBuffer(sessionId);
      if (buf) term.write(buf);
      if (isActive) term.focus();
    });

    return () => {
      dataDisposable.dispose();
      resizeObserver.disconnect();
      unsubOutput();
      term.dispose();
      termRef.current = null;
    };
  }, [sessionId, theme]);

  useEffect(() => {
    if (!isActive || !termRef.current) return;
    requestAnimationFrame(() => {
      fitRef.current?.fit();
      const term = termRef.current;
      if (!term) return;
      const buf = getSessionOutputBuffer(sessionId);
      if (buf) {
        term.reset();
        term.write(buf);
      }
      term.focus();
    });
  }, [isActive, sessionId]);

  const handleContainerClick = useCallback(() => {
    termRef.current?.focus();
  }, []);

  useEffect(() => {
    (window as unknown as Record<string, SearchAddon>)[`__xtermSearch_${sessionId}`] =
      searchRef.current!;
    return () => {
      delete (window as unknown as Record<string, unknown>)[`__xtermSearch_${sessionId}`];
    };
  }, [sessionId]);

  return (
    <div
      ref={containerRef}
      className="h-full w-full min-h-0 p-1"
      data-session-id={sessionId}
      data-cwd={cwd}
      onClick={handleContainerClick}
    />
  );
}
