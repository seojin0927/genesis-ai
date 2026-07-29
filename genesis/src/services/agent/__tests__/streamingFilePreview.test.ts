import { describe, expect, it } from "vitest";
import { ResponseParser } from "../parser";

describe("ResponseParser streaming file preview", () => {
  it("exposes growing XML CDATA content before the tool call closes", () => {
    const prefix = [
      "<tool_call name=\"write_file\">",
      "<arg name=\"path\">src/live.ts</arg>",
      "<arg name=\"content\"><![CDATA[",
    ].join("");

    const first = ResponseParser.parseStreamingToolCall(
      `${prefix}export const value =`
    );
    const second = ResponseParser.parseStreamingToolCall(
      `${prefix}export const value = 42;\nexport default value;`
    );

    expect(first?.arguments.path).toBe("src/live.ts");
    expect(first?.arguments.content).toBe("export const value =");
    expect(second?.arguments.content).toBe(
      "export const value = 42;\nexport default value;"
    );
  });

  it("decodes partial JSON content across escaped character boundaries", () => {
    const partial =
      '{"name":"write_file","arguments":{"path":"src\\\\live.ts","content":"line 1\\nconst quote = \\"ok\\";\\nconst slash = ' +
      "\\";
    const parsed = ResponseParser.parseStreamingToolCall(partial);

    expect(parsed?.arguments.path).toBe("src\\live.ts");
    expect(parsed?.arguments.content).toBe(
      'line 1\nconst quote = "ok";\nconst slash = '
    );
  });

  it("parses accumulated native tool arguments while JSON is incomplete", () => {
    const parsed = ResponseParser.parseStreamingToolArguments(
      "create_file",
      '{"path":"src/native.ts","content":"export function run() {\\n  return 1;'
    );

    expect(parsed).toEqual({
      name: "create_file",
      arguments: {
        path: "src/native.ts",
        TargetFile: "src/native.ts",
        content: "export function run() {\n  return 1;",
        CodeContent: "export function run() {\n  return 1;",
      },
    });
  });

  it("exposes partial native edit search and replacement arguments", () => {
    const parsed = ResponseParser.parseStreamingToolArguments(
      "edit_file",
      '{"path":"src/native.ts","old_string":"return 1;","new_string":"return 42;\\n'
    );

    expect(parsed?.arguments.path).toBe("src/native.ts");
    expect(parsed?.arguments.search_string).toBe("return 1;");
    expect(parsed?.arguments.old_string).toBe("return 1;");
    expect(parsed?.arguments.replace_string).toBe("return 42;\n");
    expect(parsed?.arguments.new_string).toBe("return 42;\n");
  });

  it("waits for a complete unicode escape instead of leaking protocol text", () => {
    const incomplete = ResponseParser.parseStreamingToolCall(
      '{"name":"write_file","arguments":{"path":"src/a.ts","content":"const label = \\"\\uD55'
    );
    const complete = ResponseParser.parseStreamingToolCall(
      '{"name":"write_file","arguments":{"path":"src/a.ts","content":"const label = \\"\\uD55C'
    );

    expect(incomplete?.arguments.content).toBe('const label = "');
    expect(complete?.arguments.content).toBe('const label = "한');
    expect(complete?.arguments.content).not.toContain("tool_call");
  });
});
