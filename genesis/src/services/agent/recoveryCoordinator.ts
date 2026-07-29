import { PathResolver } from "../filesystem/pathResolver";

export type RecoveryState = "detected" | "read_required" | "repair_allowed" | "verify_required" | "resolved" | "terminal";

export interface RecoverySession {
  key: string;
  path: string;
  code: string;
  state: RecoveryState;
  attempts: number;
}

export class RecoveryCoordinator {
  private static activeSessions = new Map<string, RecoverySession>();

  static generateKey(path: string, code: string, projectRoot: string): string {
    const canonical = PathResolver.resolvePath(path, projectRoot).toLowerCase();
    return `${canonical}::${code}`;
  }

  static registerIssue(path: string, code: string, projectRoot: string): RecoverySession {
    const key = this.generateKey(path, code, projectRoot);
    if (!this.activeSessions.has(key)) {
      this.activeSessions.set(key, {
        key,
        path,
        code,
        state: "detected",
        attempts: 0,
      });
    }
    return this.activeSessions.get(key)!;
  }

  static requireRead(path: string, code: string, projectRoot: string) {
    const key = this.generateKey(path, code, projectRoot);
    const session = this.activeSessions.get(key);
    if (session && session.state === "detected") {
      session.state = "read_required";
    }
  }

  static markRead(path: string, projectRoot: string) {
    const canonical = PathResolver.resolvePath(path, projectRoot).toLowerCase();
    for (const session of this.activeSessions.values()) {
      if (session.key.startsWith(canonical + "::") && session.state === "read_required") {
        session.state = "repair_allowed";
      }
    }
  }

  static markRepairAttempt(path: string, projectRoot: string) {
    const canonical = PathResolver.resolvePath(path, projectRoot).toLowerCase();
    for (const session of this.activeSessions.values()) {
      if (session.key.startsWith(canonical + "::")) {
        if (session.state === "repair_allowed") {
          session.state = "verify_required";
          session.attempts++;
        } else if (session.state === "verify_required") {
          if (session.attempts > 3) {
            session.state = "terminal";
          } else {
            session.state = "repair_allowed"; // allow another attempt
          }
        }
      }
    }
  }

  static getRequiredReads(projectRoot: string): string[] {
    const reads = new Set<string>();
    const prefix = projectRoot.replace(/\\/g, "/").toLowerCase();
    for (const session of this.activeSessions.values()) {
      if (session.key.startsWith(prefix) || session.path.toLowerCase().startsWith(prefix) || session.key.includes("::")) {
        // The key is usually canonicalPath::code, so if projectRoot matches canonical prefix, it's valid.
        // Actually, just check if the session.key starts with the canonical projectRoot or if we can resolve it.
        const canonicalSessionPath = PathResolver.resolvePath(session.path, projectRoot).toLowerCase();
        if (!canonicalSessionPath.startsWith(prefix)) {
          continue;
        }
      }
      
      if (session.state === "read_required" || session.state === "detected") {
        // Automatically move detected to read_required if they need a read
        session.state = "read_required";
        reads.add(session.path);
      }
    }
    return Array.from(reads);
  }

  static checkRepairAllowed(path: string, projectRoot: string): boolean {
    const canonical = PathResolver.resolvePath(path, projectRoot).toLowerCase();
    for (const session of this.activeSessions.values()) {
      if (session.key.startsWith(canonical + "::")) {
        if (session.state === "read_required" || session.state === "detected") {
          return false; // MUST read first
        }
      }
    }
    return true; // No active block
  }

  static resolveIssues(projectRoot: string) {
    const prefix = projectRoot.replace(/\\/g, "/").toLowerCase();
    for (const [key, session] of this.activeSessions.entries()) {
      if (key.startsWith(prefix) || session.path.toLowerCase().startsWith(prefix)) {
        this.activeSessions.delete(key);
      }
    }
  }

  static getTerminalIssues(): RecoverySession[] {
    return Array.from(this.activeSessions.values()).filter(s => s.state === "terminal" || s.attempts > 3);
  }
}
