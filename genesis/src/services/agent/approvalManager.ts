import { computeLineDiff, DiffLine } from "../filesystem/diff";
import { FileSystemService } from "../filesystem/fileSystemService";
import { PatchEngine } from "../filesystem/patchEngine";
import { Workspace } from "../project/workspace";
import { assertSafeFileMutation } from "./mutationSafety";
import { RunTransaction } from "./runTransaction";

export interface PendingPatch {
  id: string;
  filePath: string;
  originalContent: string;
  proposedContent: string;
  diffLines: DiffLine[];
  stats: { added: number; removed: number };
  onApprove: (content: string) => void;
  onReject: () => void;
  /** Stop/abort — distinct from user Reject (S7) */
  onAbort?: () => void;
  groupId?: string;
}

export type ApprovalChangeListener = (pendingPatches: PendingPatch[]) => void;

interface DiskState {
  exists: boolean;
  content: string;
}

interface ApprovalOptions {
  allowEmpty?: boolean;
  groupId?: string;
}

interface ApprovedBaseline {
  diskState: DiskState;
  editorContent: string;
  proposedContent: string;
}

async function readDiskState(filePath: string): Promise<DiskState> {
  try {
    return {
      exists: true,
      content: await FileSystemService.readFile(filePath),
    };
  } catch {
    return { exists: false, content: "" };
  }
}

/** Prefer Workspace dirty/open tab content; fall back to disk. */
async function readBaseline(filePath: string): Promise<string> {
  const tab = Workspace.getTab(filePath);
  if (tab) {
    return tab.content;
  }
  try {
    return await FileSystemService.readFile(filePath);
  } catch {
    return "";
  }
}

export class ApprovalManager {
  private static pendingQueue: PendingPatch[] = [];
  private static listeners: Set<ApprovalChangeListener> = new Set();
  private static approvedBaselines: Map<string, ApprovedBaseline[]> = new Map();

  private static baselineKey(filePath: string): string {
    return filePath.replace(/\\/g, "/").toLowerCase();
  }

  private static rememberApprovedBaseline(
    filePath: string,
    diskState: DiskState,
    editorContent: string,
    proposedContent: string
  ): void {
    const key = this.baselineKey(filePath);
    const queue = this.approvedBaselines.get(key) || [];
    queue.push({ diskState, editorContent, proposedContent });
    this.approvedBaselines.set(key, queue.slice(-4));
  }

  static consumeApprovedBaseline(
    filePath: string,
    proposedContent: string
  ): ApprovedBaseline | null {
    const key = this.baselineKey(filePath);
    const queue = this.approvedBaselines.get(key);
    if (!queue?.length) return null;
    const index = queue.findIndex(
      (entry) => entry.proposedContent === proposedContent
    );
    if (index === -1) return null;
    const [entry] = queue.splice(index, 1);
    if (queue.length === 0) this.approvedBaselines.delete(key);
    else this.approvedBaselines.set(key, queue);
    return entry;
  }

  static getQueue(): PendingPatch[] {
    return this.pendingQueue;
  }

  /**
   * Queues a request for file write/patch, computing the diff first.
   * Baseline matches agent mutations (Workspace tab over disk).
   */
  static async requestApproval(
    filePath: string,
    proposedContent: string,
    options: ApprovalOptions = {}
  ): Promise<string> {
    RunTransaction.assertMutationAllowed();
    const id = crypto.randomUUID();
    let settled = false;
    let originalContent = "";
    try {
      originalContent = await readBaseline(filePath);
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    const diskState = await readDiskState(filePath);
    if (!options.allowEmpty) {
      assertSafeFileMutation(
        filePath,
        originalContent,
        proposedContent,
        "approval"
      );
    }

    const diffLines = computeLineDiff(originalContent, proposedContent);
    const stats = {
      added: diffLines.filter((l) => l.type === "added").length,
      removed: diffLines.filter((l) => l.type === "removed").length,
    };

    return new Promise((resolve, reject) => {
      const beginSettle = (): boolean => {
        if (settled) return false;
        settled = true;
        this.removeFromQueue(id);
        return true;
      };

      const pendingPatch: PendingPatch = {
        id,
        groupId: options.groupId,
        filePath,
        originalContent,
        proposedContent,
        diffLines,
        stats,
        onApprove: (content) => {
          if (!beginSettle()) return;
          void (async () => {
            const currentTab = Workspace.getTab(filePath);
            if (currentTab && currentTab.content !== originalContent) {
              throw new Error(
                `[STALE_APPROVAL] ${filePath} changed in the editor while approval was pending.`
              );
            }
            const currentDisk = await readDiskState(filePath);
            if (
              currentDisk.exists !== diskState.exists ||
              currentDisk.content !== diskState.content
            ) {
              throw new Error(
                `[STALE_APPROVAL] ${filePath} changed on disk while approval was pending.`
              );
            }
            this.rememberApprovedBaseline(
              filePath,
              diskState,
              originalContent,
              content
            );
            resolve(content);
          })().catch(reject);
        },
        onReject: () => {
          if (!beginSettle()) return;
          reject(new Error("사용자가 파일 변경 사항을 거절했습니다."));
        },
        onAbort: () => {
          if (!beginSettle()) return;
          reject(new Error("작업 중단으로 승인 대기가 취소되었습니다."));
        },
      };

      this.pendingQueue.push(pendingPatch);
      this.notifyListeners();
    });
  }

  static async requestPatchApproval(
    filePath: string,
    patchBlocks: string,
    options?: ApprovalOptions
  ): Promise<string> {
    RunTransaction.assertMutationAllowed();
    const id = crypto.randomUUID();
    let settled = false;
    const originalContent = await readBaseline(filePath);
    const diskState = await readDiskState(filePath);

    const patches = PatchEngine.parsePatches(patchBlocks);
    if (patches.length === 0) {
      throw new Error("패치 SEARCH/REPLACE 블록을 파싱하지 못했습니다.");
    }
    const proposedContent = PatchEngine.applyPatches(originalContent, patches);
    assertSafeFileMutation(
      filePath,
      originalContent,
      proposedContent,
      "patch approval"
    );
    const diffLines = computeLineDiff(originalContent, proposedContent);
    const stats = {
      added: diffLines.filter((l) => l.type === "added").length,
      removed: diffLines.filter((l) => l.type === "removed").length,
    };

    return new Promise((resolve, reject) => {
      const beginSettle = (): boolean => {
        if (settled) return false;
        settled = true;
        this.removeFromQueue(id);
        return true;
      };

      const pendingPatch: PendingPatch = {
        id,
        groupId: options?.groupId,
        filePath,
        originalContent,
        proposedContent,
        diffLines,
        stats,
        onApprove: (content) => {
          if (!beginSettle()) return;
          void (async () => {
            const currentTab = Workspace.getTab(filePath);
            if (currentTab && currentTab.content !== originalContent) {
              throw new Error(
                `[STALE_APPROVAL] ${filePath} changed in the editor while approval was pending.`
              );
            }
            const currentDisk = await readDiskState(filePath);
            if (
              currentDisk.exists !== diskState.exists ||
              currentDisk.content !== diskState.content
            ) {
              throw new Error(
                `[STALE_APPROVAL] ${filePath} changed on disk while approval was pending.`
              );
            }
            this.rememberApprovedBaseline(
              filePath,
              diskState,
              originalContent,
              content
            );
            resolve(content);
          })().catch(reject);
        },
        onReject: () => {
          if (!beginSettle()) return;
          reject(new Error("사용자가 패치 변경 사항을 거절했습니다."));
        },
        onAbort: () => {
          if (!beginSettle()) return;
          reject(new Error("작업 중단으로 승인 대기가 취소되었습니다."));
        },
      };

      this.pendingQueue.push(pendingPatch);
      this.notifyListeners();
    });
  }

  private static removeFromQueue(id: string): void {
    this.pendingQueue = this.pendingQueue.filter((p) => p.id !== id);
    this.notifyListeners();
  }

  static abortAll(): void {
    const queue = [...this.pendingQueue];
    this.pendingQueue = [];
    queue.forEach((p) => {
      try {
        (p.onAbort || p.onReject)();
      } catch {
        /* ignore */
      }
    });
    this.notifyListeners();
  }

  static approveAll(): number {
    const queue = [...this.pendingQueue];
    for (const patch of queue) {
      try {
        patch.onApprove(patch.proposedContent);
      } catch {
        // Each request owns its rejection path; continue settling the batch.
      }
    }
    return queue.length;
  }

  static rejectAll(mode: "reject" | "abort" = "reject"): number {
    const queue = [...this.pendingQueue];
    for (const patch of queue) {
      try {
        if (mode === "abort") (patch.onAbort || patch.onReject)();
        else patch.onReject();
      } catch {
        // Continue so one stale callback cannot leave the rest pending.
      }
    }
    return queue.length;
  }

  static approveGroup(groupId: string): number {
    if (!groupId) return 0;
    const group = this.pendingQueue.filter(p => p.groupId === groupId);
    for (const patch of group) {
      try {
        patch.onApprove(patch.proposedContent);
      } catch {
        // Ignore individual failures
      }
    }
    return group.length;
  }

  static rejectGroup(groupId: string, mode: "reject" | "abort" = "reject"): number {
    if (!groupId) return 0;
    const group = this.pendingQueue.filter(p => p.groupId === groupId);
    for (const patch of group) {
      try {
        if (mode === "abort") (patch.onAbort || patch.onReject)();
        else patch.onReject();
      } catch {
        // Ignore individual failures
      }
    }
    return group.length;
  }

  static addChangeListener(listener: ApprovalChangeListener): () => void {
    this.listeners.add(listener);
    listener(this.pendingQueue);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private static notifyListeners(): void {
    this.listeners.forEach((listener) => {
      try {
        listener(this.pendingQueue);
      } catch (err) {
        console.error("Error in approval manager listener:", err);
      }
    });
  }
}
