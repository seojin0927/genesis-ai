import { describe, expect, it } from "vitest";
import {
  extractToolErrorCode,
  sanitizeVisibleAgentText,
} from "../sanitizeVisibleText";

describe("sanitizeVisibleAgentText", () => {
  it("removes empty xml/text fences and orphan micro-fragments left after tool_call strip", () => {
    const input = [
      "오목 프로그램의 타입 정의를 작성합니다.",
      "```xml",
      "",
      "```",
      "I",
      "```text",
      "",
      "```",
      "다.",
      "```xml",
      "",
      "```",
    ].join("\n");

    const cleaned = sanitizeVisibleAgentText(input);
    expect(cleaned).toBe("오목 프로그램의 타입 정의를 작성합니다.");
    expect(cleaned).not.toMatch(/```/);
    expect(cleaned.split(/\n/).some((l) => l.trim() === "I")).toBe(false);
    expect(cleaned.split(/\n/).some((l) => l.trim() === "다.")).toBe(false);
  });

  it("keeps real code fences with meaningful content", () => {
    const input = "예시:\n```ts\nexport const x = 1;\n```\n끝.";
    const cleaned = sanitizeVisibleAgentText(input);
    expect(cleaned).toContain("export const x = 1;");
    expect(cleaned).toContain("```ts");
  });

  it("hides a trailing unclosed protocol fence mid-stream", () => {
    expect(sanitizeVisibleAgentText("진행 중\n```xml\n")).toBe("진행 중");
  });
});

describe("extractToolErrorCode", () => {
  it("prefers [FILE_MISSING] over informational [DIRECTORY]/ACTION REQUIRED] tags", () => {
    const err =
      `[FILE_MISSING]: no such file\n\n` +
      `[DIRECTORY]: C:/proj/src\n[FILE] store.ts\n\n` +
      `[ACTION REQUIRED]: Do NOT call list_directory again.`;
    expect(extractToolErrorCode(err)).toBe("[FILE_MISSING]");
  });

  it("does not treat a leftover [DIRECTORY] section as the error code", () => {
    const legacy =
      `[PATH ERROR]: not found\n\n` +
      `[DIRECTORY]: C:/proj/src\n(empty)\n\n` +
      `[ACTION REQUIRED]: write_file`;
    // PATH ERROR has a space — still a real code, DIRECTORY is noise
    expect(extractToolErrorCode(legacy)).toBe("[PATH ERROR]");
  });

  it("extracts [CANDIDATE_REJECTED] and [READ_GATE]", () => {
    expect(
      extractToolErrorCode("[CANDIDATE_REJECTED] PLACEHOLDER_CONTENT: stub")
    ).toBe("[CANDIDATE_REJECTED]");
    expect(
      extractToolErrorCode('[READ_GATE] Call read_file on "src/App.tsx" first.')
    ).toBe("[READ_GATE]");
  });
});
