import { useEffect, useRef, useCallback } from "react";
import { isTauri, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface PtyOutputEvent {
  session_id: string;
  data: string;
}

const outputBuffers = new Map<string, string>();
const globalListeners = new Set<(sessionId: string, data: string) => void>();
const exitListeners = new Set<(sessionId: string) => void>();

export function subscribePtyExit(listener: (sessionId: string) => void): () => void {
  exitListeners.add(listener);
  return () => exitListeners.delete(listener);
}

export function getSessionOutputBuffer(sessionId: string): string {
  return outputBuffers.get(sessionId) || "";
}

export function subscribePtyOutput(listener: (sessionId: string, data: string) => void): () => void {
  globalListeners.add(listener);
  return () => globalListeners.delete(listener);
}

export function useTerminalPty() {
  const spawnedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!isTauri()) return;

    let unlistenOut: (() => void) | undefined;
    let unlistenExit: (() => void) | undefined;

    const setup = async () => {
      unlistenOut = await listen<PtyOutputEvent>("terminal_pty_output", (event) => {
        const { session_id, data } = event.payload;
        const prev = outputBuffers.get(session_id) || "";
        const next = prev + data;
        const trimmed = next.length > 500_000 ? next.slice(-500_000) : next;
        outputBuffers.set(session_id, trimmed);
        globalListeners.forEach((fn) => fn(session_id, data));
      });

      unlistenExit = await listen<{ session_id: string }>("terminal_pty_exit", (event) => {
        exitListeners.forEach((fn) => fn(event.payload.session_id));
      });
    };

    setup();
    return () => {
      unlistenOut?.();
      unlistenExit?.();
    };
  }, []);

  const spawn = useCallback(
    async (sessionId: string, cwd: string, cols: number, rows: number, shell?: string) => {
      if (!isTauri()) return;
      if (spawnedRef.current.has(sessionId)) return;
      await invoke("spawn_pty_session", {
        sessionId,
        cwd,
        shell: shell || null,
        cols,
        rows,
      });
      spawnedRef.current.add(sessionId);
      outputBuffers.set(sessionId, "");
    },
    []
  );

  const write = useCallback(async (sessionId: string, data: string) => {
    if (!isTauri()) return;
    await invoke("write_pty", { sessionId, data });
  }, []);

  const resize = useCallback(async (sessionId: string, cols: number, rows: number) => {
    if (!isTauri()) return;
    await invoke("resize_pty", { sessionId, cols, rows });
  }, []);

  const kill = useCallback(async (sessionId: string) => {
    if (!isTauri()) return;
    await invoke("kill_pty", { sessionId });
    spawnedRef.current.delete(sessionId);
    outputBuffers.delete(sessionId);
  }, []);

  return { spawn, write, resize, kill };
}
