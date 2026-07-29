/**
 * terminal.ts — Terminal service
 *
 * User commands: handled by PremiumTerminal (streaming UI).
 * AI commands: delegated to PremiumTerminal when available, otherwise sync fallback.
 */

import { isTauri, invoke } from "@tauri-apps/api/core";

export interface TerminalLog {
  command: string;
  cwd: string;
  output: string;
  error?: string;
  timestamp: number;
  executor: "user" | "ai";
}

export type TerminalChangeListener = (logs: TerminalLog[]) => void;

declare global {
  interface Window {
    __genesisTerminalRunAI?: (command: string, cwd?: string) => Promise<string>;
  }
}

export class TerminalService {
  private static logs: TerminalLog[] = [];
  private static listeners: Set<TerminalChangeListener> = new Set();

  static getLogs(): TerminalLog[] {
    return this.logs;
  }

  static recordLog(log: TerminalLog): void {
    this.addLog(log);
  }

  /**
   * Executes a terminal command (primarily for AI agent tool calls).
   */
  static async runCommand(
    command: string,
    cwd: string,
    executor: "user" | "ai" = "user"
  ): Promise<string> {
    const timestamp = Date.now();

    if (!isTauri()) {
      throw new Error("터미널 명령은 Tauri 데스크톱 앱에서만 실행할 수 있습니다.");
    }

    try {
      const output = await invoke<string>("run_command_sync", { command, cwd });
      this.addLog({ command, cwd, output, timestamp, executor });
      return output;
    } catch (error: unknown) {
      const errStr = error instanceof Error ? error.message : String(error);
      this.addLog({ command, cwd, output: "", error: errStr, timestamp, executor });
      throw error;
    }
  }

  private static addLog(log: TerminalLog): void {
    this.logs.push(log);
    if (this.logs.length > 500) {
      this.logs.shift();
    }
    this.notifyListeners();
  }

  static addChangeListener(listener: TerminalChangeListener): () => void {
    this.listeners.add(listener);
    listener(this.logs);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private static notifyListeners(): void {
    this.listeners.forEach(listener => {
      try {
        listener(this.logs);
      } catch (err) {
        console.error("Error in terminal change listener:", err);
      }
    });
  }

  static clear(): void {
    this.logs = [];
    this.notifyListeners();
  }
}
