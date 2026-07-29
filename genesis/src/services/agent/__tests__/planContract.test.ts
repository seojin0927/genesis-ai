import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectManager } from "../../project/projectManager";
import {
  buildManifest,
  mergeManifestAsContract,
} from "../fileManifest";
import {
  activeTaskInstruction,
  findActiveTask,
} from "../implementPhase";
import { Planner, type ExecutionPlan, type TaskItem } from "../planner";

describe("manifest-first execution contract", () => {
  afterEach(() => vi.restoreAllMocks());

  it("uses planned extensions before request inference for an empty project", () => {
    vi.spyOn(ProjectManager, "getFileTree").mockReturnValue({
      name: "empty-project",
      path: "C:/empty-project",
      is_dir: true,
      children: [],
    });

    expect(
      Planner.detectStack("Build an interactive 3D experience", [
        "src/App.tsx",
      ])
    ).toBe("react");
    expect(Planner.detectStack("Create a Python API", [])).toBe("python");
  });

  it("does not append off-contract LLM tasks and preserves dependency order", () => {
    const noisyTasks: TaskItem[] = Array.from({ length: 25 }, (_, index) => ({
      id: `llm-${index}`,
      title: `Untrusted extra task ${index}`,
      status: "pending",
      filePath: `src/generated-${index}.tsx`,
      role: "create",
    }));
    const manifest = buildManifest(
      "Build a complete interactive 3D simulation engine",
      "architectural",
      "react"
    );
    const tasks = mergeManifestAsContract(noisyTasks, manifest, { create: 20, wire: 2, verify: 1 });
    const plan: ExecutionPlan = {
      rationale: "contract",
      files_to_modify: tasks.map((task) => task.filePath!).filter(Boolean),
      tasks,
    };

    expect(tasks.length).toBeLessThanOrEqual(20);
    expect(tasks.some((task) => task.filePath?.includes("generated-"))).toBe(
      false
    );
    expect(
      new Set(tasks.map((task) => `${task.filePath}:${task.role}`)).size
    ).toBe(tasks.length);
    expect(tasks.findIndex((task) => task.role === "create")).toBeLessThan(
      tasks.findIndex((task) => task.role === "wire")
    );
    const barrelIndex = tasks.findIndex((task) =>
      task.filePath?.endsWith("/index.ts")
    );
    const nonBarrelCreates = tasks
      .map((task, index) => ({ task, index }))
      .filter(
        ({ task }) =>
          task.role === "create" && !task.filePath?.endsWith("/index.ts")
      );
    const lastNonBarrelCreate =
      nonBarrelCreates[nonBarrelCreates.length - 1]?.index;
    expect(barrelIndex).toBeGreaterThan(lastNonBarrelCreate ?? -1);
    expect(barrelIndex).toBeLessThan(
      tasks.findIndex((task) => task.role === "wire")
    );
    expect(findActiveTask(plan, "create")?.role).toBe("create");

    for (const task of tasks.filter((item) => item.role === "create")) {
      task.status = "done";
    }
    expect(findActiveTask(plan, "wire")?.role).toBe("wire");
  });

  it("exposes the exact store quality threshold to the model", () => {
    const storePlan: ExecutionPlan = {
      rationale: "store",
      files_to_modify: ["src/features/demo/store.ts"],
      tasks: [
        {
          id: "store",
          title: "Implement state store",
          status: "pending",
          filePath: "src/features/demo/store.ts",
          role: "create",
        },
      ],
    };

    const instruction = activeTaskInstruction(storePlan, "create", "elite");
    expect(instruction).toContain("MINIMUM_NON_COMMENT_LINES: 15");
    expect(instruction).toContain("typed state");
    expect(instruction).toContain("executable actions");
  });
});
