import { describe, expect, it } from "vitest";
import { assertSafeFileMutation } from "../mutationSafety";

describe("assertSafeFileMutation", () => {
  it("rejects empty source files", () => {
    expect(() =>
      assertSafeFileMutation("src/index.tsx", "", " \n", "write_file")
    ).toThrow("[EMPTY_SOURCE_WRITE]");
  });

  it("allows complete new source files", () => {
    expect(() =>
      assertSafeFileMutation(
        "src/index.tsx",
        "",
        [
          'import React from "react";',
          'import { createRoot } from "react-dom/client";',
          'import { App } from "./App";',
          "",
          'createRoot(document.getElementById("root")!).render(<App />);',
        ].join("\n"),
        "create_file"
      )
    ).not.toThrow();
  });

  it("allows replacing a generated scaffold with real code", () => {
    expect(() =>
      assertSafeFileMutation(
        "src/store.ts",
        "/* GENESIS_ELITE_SCAFFOLD: replace-before-done */\nexport {};",
        [
          "export interface StoreState {",
          "  count: number;",
          "}",
          "",
          "export const initialState: StoreState = { count: 0 };",
        ].join("\n"),
        "write_file"
      )
    ).not.toThrow();
  });

  it("rejects a partial whole-file response that erases working code", () => {
    const original = [
      'import { startLoop } from "./loop";',
      'import { renderScene } from "./render";',
      "",
      "export interface RuntimeOptions {",
      "  fps: number;",
      "  paused: boolean;",
      "}",
      "",
      "export class Runtime {",
      "  private frame = 0;",
      "  constructor(private readonly options: RuntimeOptions) {}",
      "  start(): void { startLoop(this.options.fps); }",
      "  render(): void { renderScene(this.frame); }",
      "  pause(): void { this.options.paused = true; }",
      "  resume(): void { this.options.paused = false; }",
      "  dispose(): void { this.frame = 0; }",
      "}",
    ].join("\n");

    expect(() =>
      assertSafeFileMutation(
        "src/runtime.ts",
        original,
        "export class Runtime {\n  dispose(): void {}\n}",
        "write_file"
      )
    ).toThrow("[DESTRUCTIVE_REWRITE]");
  });

  it("allows a scoped edit that keeps the file structure", () => {
    const original = [
      "export interface Counter {",
      "  value: number;",
      "}",
      "",
      "export function increment(counter: Counter): Counter {",
      "  return { value: counter.value + 1 };",
      "}",
    ].join("\n");
    const updated = original.replace("counter.value + 1", "counter.value + 2");

    expect(() =>
      assertSafeFileMutation("src/counter.ts", original, updated, "edit_file")
    ).not.toThrow();
  });
});
