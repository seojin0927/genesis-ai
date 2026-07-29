import { describe, expect, it } from "vitest";
import { StreamComposer } from "../streamComposer";
import type { StreamBlock } from "../streamProtocol";
import { normStreamPath } from "../streamProtocol";

describe("StreamComposer.discardFile", () => {
  it("removes diff block and Edited meta label for the same normalized path", async () => {
    const composer = new StreamComposer();
    let latestBlocks: StreamBlock[] = [];
    composer.start("msg-meta", (_, patch) => {
      if (patch.blocks) latestBlocks = patch.blocks;
    });

    const filePath = "src/mastervalidationframework/types.py";
    await composer.ensureOriginal(filePath, async () => "class Old:\n  pass\n");
    composer.pushFile(
      filePath,
      "class ValidationResult:\n  success: bool\n",
      true
    );
    composer.end();

    const norm = normStreamPath(filePath);
    expect(
      latestBlocks.some((b) => b.kind === "diff" && b.file === filePath)
    ).toBe(true);
    expect(latestBlocks.some((b) => b.id === `meta:edited:${norm}`)).toBe(true);

    composer.discardFile(filePath);

    expect(latestBlocks.some((b) => b.kind === "diff")).toBe(false);
    expect(latestBlocks.some((b) => b.id === `meta:edited:${norm}`)).toBe(
      false
    );
  });

  it("clears pending streaming diff without touching unrelated blocks", async () => {
    const composer = new StreamComposer();
    let latestBlocks: StreamBlock[] = [];
    composer.start("msg-pending", (_, patch) => {
      if (patch.blocks) latestBlocks = patch.blocks;
    });

    await composer.ensureOriginal("src/a.py", async () => "");
    await composer.ensureOriginal("src/b.py", async () => "");
    composer.pushFile("src/a.py", "alpha\n", false);
    composer.pushFile("src/b.py", "beta\n", false);
    composer.end();

    expect(latestBlocks.filter((b) => b.kind === "diff").length).toBe(2);

    composer.discardFile("src/a.py");

    const diffFiles = latestBlocks
      .filter(
        (b): b is Extract<StreamBlock, { kind: "diff" }> => b.kind === "diff"
      )
      .map((b) => b.file);
    expect(diffFiles).toEqual(["src/b.py"]);
  });
});
