import { describe, expect, it, vi } from "vitest";
import {
  collectFilePreviewDiscardPaths,
  discardFilePreview,
  mutationToolPathArg,
} from "../filePreviewDiscard";

const PROJECT_ROOT = "C:/Users/test/project";

describe("filePreviewDiscard", () => {
  it("collects resolved absolute path as a single key", () => {
    const raw = "src/mastervalidationframework/types.py";
    const keys = collectFilePreviewDiscardPaths(raw, PROJECT_ROOT);

    expect(keys).toEqual([
      "C:/Users/test/project/src/mastervalidationframework/types.py"
    ]);
  });

  it("returns empty path token for bulk pending discard", () => {
    expect(collectFilePreviewDiscardPaths(undefined, PROJECT_ROOT)).toEqual([""]);
  });

  it("falls back to raw path when resolve fails", () => {
    const keys = collectFilePreviewDiscardPaths("src/foo.py", "");
    expect(keys).toEqual(["src/foo.py"]);
  });

  it("discardFilePreview emits discard for the absolute resolved path", () => {
    const seen: string[] = [];
    discardFilePreview(
      "src/utils.py",
      PROJECT_ROOT,
      (path, _content, isComplete, outcome) => {
        expect(isComplete).toBe(true);
        expect(outcome).toBe("discard");
        seen.push(path);
      }
    );

    expect(seen).toEqual(["C:/Users/test/project/src/utils.py"]);
  });

  it("extracts mutation tool path args from common field names", () => {
    expect(mutationToolPathArg({ path: "src/a.py" })).toBe("src/a.py");
    expect(mutationToolPathArg({ TargetFile: "src/b.py" })).toBe("src/b.py");
    expect(mutationToolPathArg({ new_path: "src/c.py" })).toBe("src/c.py");
    expect(mutationToolPathArg({ old_path: "src/d.py" })).toBe("src/d.py");
    expect(mutationToolPathArg({})).toBeUndefined();
  });

  it("simulates rejected candidate cleanup: relative discard keys remove absolute preview card", async () => {
    const { StreamComposer } = await import("../../stream/streamComposer");
    const { collectFilePreviewDiscardPaths: collectPaths } = await import(
      "../filePreviewDiscard"
    );

    const composer = new StreamComposer();
    let latestBlocks: import("../../stream/streamProtocol").StreamBlock[] = [];
    composer.start("msg-discard", (_, patch) => {
      if (patch.blocks) latestBlocks = patch.blocks;
    });

    const absPath =
      "C:/Users/test/project/src/mastervalidationframework/utils.py";
    const relPath = "src/mastervalidationframework/utils.py";

    await composer.ensureOriginal(absPath, async () => null);
    composer.pushFile(absPath, "def helper():\n  return 1\n", false);
    composer.end();

    expect(
      latestBlocks.some(
        (b) => b.kind === "diff" && b.file.includes("utils.py")
      )
    ).toBe(true);

    for (const key of collectPaths(relPath, PROJECT_ROOT)) {
      if (key) composer.discardFile(key);
    }

    expect(latestBlocks.some((b) => b.kind === "diff")).toBe(false);
  });
});

describe("filePreviewDiscard agent callback contract", () => {
  it("invokes onFileEditStream discard with resolved path matching streaming preview key", () => {
    const onFileEditStream = vi.fn();
    discardFilePreview(
      "src/mastervalidationframework/types.py",
      PROJECT_ROOT,
      onFileEditStream
    );

    expect(onFileEditStream).toHaveBeenCalled();
    const paths = onFileEditStream.mock.calls.map((call) => call[0] as string);
    expect(paths).toContain(
      "C:/Users/test/project/src/mastervalidationframework/types.py"
    );
    for (const call of onFileEditStream.mock.calls) {
      expect(call[1]).toBe("");
      expect(call[2]).toBe(true);
      expect(call[3]).toBe("discard");
    }
  });
});
