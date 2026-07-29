import { afterEach, describe, expect, it, vi } from "vitest";
import { FileSystemService } from "../../filesystem/fileSystemService";
import { ProjectManager } from "../../project/projectManager";
import { Workspace } from "../../project/workspace";
import { RunTransaction } from "../runTransaction";

function installFileFs(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial));
  vi.spyOn(FileSystemService, "readFile").mockImplementation(async (path) => {
    if (!files.has(path)) throw new Error("not found");
    return files.get(path)!;
  });
  vi.spyOn(FileSystemService, "listDirectory").mockRejectedValue(
    new Error("not a directory")
  );
  vi.spyOn(FileSystemService, "writeFile").mockImplementation(
    async (path, content) => {
      files.set(path, content);
    }
  );
  vi.spyOn(FileSystemService, "deleteFile").mockImplementation(async (path) => {
    files.delete(path);
  });
  vi.spyOn(FileSystemService, "mkdir").mockResolvedValue();
  vi.spyOn(ProjectManager, "refreshProject").mockResolvedValue();
  vi.spyOn(Workspace, "getTab").mockReturnValue(undefined);
  vi.spyOn(Workspace, "closeTabsInPath").mockImplementation(() => undefined);
  return files;
}

describe("RunTransaction", () => {
  afterEach(() => {
    RunTransaction.commit();
    vi.restoreAllMocks();
  });

  it("restores modified, deleted, moved, new, and pre-existing empty files", async () => {
    const files = installFileFs({
      "C:/project/modified.ts": "before",
      "C:/project/empty.ts": "",
      "C:/project/deleted.ts": "deleted-before",
      "C:/project/source.ts": "move-before",
    });
    RunTransaction.start("run-1", "C:/project");
    await RunTransaction.recordMutation("write_file", [
      "C:/project/modified.ts",
      "C:/project/empty.ts",
      "C:/project/new.ts",
    ]);
    await RunTransaction.recordMutation("delete_file", [
      "C:/project/deleted.ts",
    ]);
    await RunTransaction.recordMutation("move_file", [
      "C:/project/source.ts",
      "C:/project/target.ts",
    ]);

    files.set("C:/project/modified.ts", "after");
    files.set("C:/project/empty.ts", "not empty");
    files.set("C:/project/new.ts", "created");
    files.delete("C:/project/deleted.ts");
    files.delete("C:/project/source.ts");
    files.set("C:/project/target.ts", "move-before");

    const report = await RunTransaction.rollback();

    expect(report.failures).toEqual([]);
    expect(files.get("C:/project/modified.ts")).toBe("before");
    expect(files.get("C:/project/empty.ts")).toBe("");
    expect(files.get("C:/project/deleted.ts")).toBe("deleted-before");
    expect(files.get("C:/project/source.ts")).toBe("move-before");
    expect(files.has("C:/project/new.ts")).toBe(false);
    expect(files.has("C:/project/target.ts")).toBe(false);
    expect(RunTransaction.getRunId()).toBeNull();
  });

  it("retains the journal when any rollback path fails", async () => {
    const files = installFileFs({ "C:/project/file.ts": "before" });
    RunTransaction.start("run-retry", "C:/project");
    await RunTransaction.recordMutation("write_file", [
      "C:/project/file.ts",
    ]);
    files.set("C:/project/file.ts", "after");
    vi.mocked(FileSystemService.writeFile).mockRejectedValueOnce(
      new Error("disk locked")
    );

    const report = await RunTransaction.rollback();

    expect(report.failures).toHaveLength(1);
    expect(report.failures[0].path).toBe("C:/project/file.ts");
    expect(RunTransaction.getRunId()).toBe("run-retry");
  });

  it("preserves the first baseline across consecutive unreviewed runs", async () => {
    const files = installFileFs({ "C:/project/file.ts": "baseline" });
    RunTransaction.start("run-first", "C:/project");
    await RunTransaction.recordMutation("write_file", [
      "C:/project/file.ts",
    ]);
    files.set("C:/project/file.ts", "after-first");

    RunTransaction.start("run-second", "C:\\project");
    await RunTransaction.recordMutation("write_file", [
      "C:/project/file.ts",
    ]);
    files.set("C:/project/file.ts", "after-second");

    const report = await RunTransaction.rollback();

    expect(report.runId).toBe("run-first");
    expect(files.get("C:/project/file.ts")).toBe("baseline");
  });
});
