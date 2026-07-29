import { afterEach, describe, expect, it, vi } from "vitest";
import { FileSystemService } from "../../filesystem/fileSystemService";
import { Workspace } from "../../project/workspace";
import { ApprovalManager } from "../approvalManager";

describe("ApprovalManager batch settlement", () => {
  afterEach(() => {
    ApprovalManager.abortAll();
    vi.restoreAllMocks();
  });

  it("rejectAll settles the entire queue exactly once", async () => {
    vi.spyOn(Workspace, "getTab").mockReturnValue(undefined);
    vi.spyOn(FileSystemService, "readFile").mockResolvedValue("before");
    const first = ApprovalManager.requestApproval(
      "C:/project/a.ts",
      "export const a = 1;"
    );
    const second = ApprovalManager.requestApproval(
      "C:/project/b.ts",
      "export const b = 2;"
    );
    await vi.waitFor(() => expect(ApprovalManager.getQueue()).toHaveLength(2));

    expect(ApprovalManager.rejectAll()).toBe(2);
    await expect(first).rejects.toThrow("거절");
    await expect(second).rejects.toThrow("거절");
    expect(ApprovalManager.getQueue()).toEqual([]);
    expect(ApprovalManager.rejectAll()).toBe(0);
  });
});
