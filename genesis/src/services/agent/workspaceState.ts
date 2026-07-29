

export interface EntityState {
  entity_type: "directory" | "file";
  name: string;
  absolute_path: string;
  status: "created" | "modified" | "read" | "deleted";
  timestamp: number;
}

/**
 * Workspace State Machine (구조적 상태 메모리)
 * Tracks the state of files and folders manipulated by the agent to maintain context
 * and resolve coreferences (e.g., "that folder", "the file I just created").
 */
export class WorkspaceStateMachine {
  private static states: Map<string, EntityState> = new Map();
  private static lastInteractedPath: string | null = null;
  private static saveTimeout: any = null;

  /**
   * Records an interaction with an entity (file or directory).
   */
  static recordState(
    type: "directory" | "file",
    absolutePath: string,
    status: "created" | "modified" | "read" | "deleted"
  ) {
    // Normalize path for consistent keys
    const normalizedPath = absolutePath.replace(/\\/g, "/");
    const name = normalizedPath.split("/").pop() || "";

    const state: EntityState = {
      entity_type: type,
      name,
      absolute_path: normalizedPath,
      status,
      timestamp: Date.now(),
    };

    // [T1-05] Map 크기 200개 제한
    if (this.states.size >= 200) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of this.states.entries()) {
        if (v.timestamp < oldestTime) {
          oldestTime = v.timestamp;
          oldestKey = k;
        }
      }
      if (oldestKey) this.states.delete(oldestKey);
    }

    this.states.set(normalizedPath, state);
    
    if (status !== "deleted") {
      this.lastInteractedPath = normalizedPath;
    } else if (this.lastInteractedPath === normalizedPath) {
      this.lastInteractedPath = null;
    }
    this.saveStateToLocal();
  }

  /**
   * Retrieves the most recently interacted entity (never deleted ones).
   * [결함 11] 삭제된 엔티티를 코어퍼런스로 주입하는 버그 수정
   */
  static getMostRecentEntity(): EntityState | null {
    if (this.lastInteractedPath) {
      const state = this.states.get(this.lastInteractedPath);
      // Only return if it's alive (not deleted)
      if (state && state.status !== "deleted") {
        return state;
      }
    }

    // Fallback: find the most recently touched live entity
    let latest: EntityState | null = null;
    for (const state of this.states.values()) {
      if (state.status === "deleted") continue; // 유령 경로 완전 배제
      if (!latest || state.timestamp > latest.timestamp) {
        latest = state;
      }
    }
    return latest;
  }

  /** Most recent live entities (files/dirs), newest first */
  static getRecentEntities(limit: number = 5): EntityState[] {
    return this.getAllStates()
      .filter((s) => s.status !== "deleted")
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  /**
   * Retrieves all tracked entities in the current session.
   */
  static getAllStates(): EntityState[] {
    return Array.from(this.states.values());
  }

  /**
   * Clears the state (e.g., on hard session reset).
   */
  static clear() {
    this.states.clear();
    this.lastInteractedPath = null;
    this.saveStateToLocal();
  }

  /**
   * Soft reset: keep recent live entities for coreference across turns,
   * drop only very old / deleted entries.
   */
  static softReset() {
    const cutoff = Date.now() - 1000 * 60 * 60; // 1 hour
    for (const [k, v] of this.states.entries()) {
      if (v.status === "deleted" || v.timestamp < cutoff) {
        this.states.delete(k);
      }
    }
    if (this.lastInteractedPath && !this.states.has(this.lastInteractedPath)) {
      this.lastInteractedPath = null;
    }
    this.saveStateToLocal();
  }

  static saveStateToLocal() {
    // [T1-05] 디바운스를 통해 저장 부하 최소화
    if (this.saveTimeout) return;
    this.saveTimeout = setTimeout(() => {
      try {
        const data = {
          states: Array.from(this.states.entries()),
          lastInteractedPath: this.lastInteractedPath
        };
        localStorage.setItem("genesis-workspace-state", JSON.stringify(data));
      } catch (e) {
        console.warn("Failed to save workspace state", e);
      }
      this.saveTimeout = null;
    }, 1000);
  }

  static loadStateFromLocal() {
    try {
      const dataStr = localStorage.getItem("genesis-workspace-state");
      if (dataStr) {
        const data = JSON.parse(dataStr);
        if (data && Array.isArray(data.states)) {
          this.states.clear();
          // [T4-04] XSS 방어를 위한 스키마 및 태그 필터링
          for (const [k, v] of data.states) {
            if (typeof k === "string" && v && typeof v.name === "string" && typeof v.absolute_path === "string" && typeof v.timestamp === "number") {
              const cleanName = v.name.replace(/<[^>]*>?/gm, '');
              const cleanPath = v.absolute_path.replace(/<[^>]*>?/gm, '');
              this.states.set(k, {
                entity_type: v.entity_type === "directory" ? "directory" : "file",
                name: cleanName,
                absolute_path: cleanPath,
                status: ["created", "modified", "read", "deleted"].includes(v.status) ? v.status : "read",
                timestamp: v.timestamp
              });
            }
          }
          this.lastInteractedPath = typeof data.lastInteractedPath === "string" ? data.lastInteractedPath.replace(/<[^>]*>?/gm, '') : null;
        }
      }
    } catch (e) {
      console.warn("Failed to load workspace state", e);
    }
  }

  /**
   * Helper to dump state as JSON for LLM context injection.
   */
  static dumpStateJson(limit: number = 10): string {
    const states = this.getAllStates()
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
    return JSON.stringify(states, null, 2);
  }
}
