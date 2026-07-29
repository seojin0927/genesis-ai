export interface ToolArgument {
  name: string;
  type: "string" | "boolean" | "number";
  description: string;
  required: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  arguments: ToolArgument[];
}

export class ToolRegistry {
  private static tools: Map<string, ToolDefinition> = new Map();

  static register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  static getTools(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  static getToolsByNames(names: string[]): ToolDefinition[] {
    this.initializeDefaults();
    return names
      .map((n) => this.tools.get(n))
      .filter((t): t is ToolDefinition => !!t);
  }

  /**
   * Intent-scoped tool surface for SLM (and optional full-mode narrowing).
   */
  static getToolNamesForIntent(
    intent: string,
    complexity: string,
    tier: "slm" | "full"
  ): string[] {
    if (tier === "full") {
      return this.getTools().map((t) => t.name);
    }
    if (intent === "explore" || intent === "explain") {
      return ["read_file", "grep_search", "list_directory"];
    }
    // implement / edit / refactor / debug / default — always include write_file + mkdir
    // so greenfield creates work even when triage marks complexity as single_file.
    const implementTools = [
      "read_file",
      "write_file",
      "replace_lines",
      "edit_file",
      "grep_search",
      "search_files",
      "codebase_search",
      "get_diagnostics",
      "list_directory",
      "terminal_run",
      "mkdir",
    ];
    if (complexity === "multi_file" || complexity === "architectural") {
      return [...implementTools, "patch_file", "insert_lines"];
    }
    return implementTools;
  }

  static generateToolsSystemPrompt(toolNames?: string[]): string {
    const tools = toolNames
      ? this.getToolsByNames(toolNames)
      : this.getTools();
    let prompt = "## Available Tools\n";
    prompt +=
      "Execute file and shell operations using XML tool calls. Every tool call MUST follow this exact format:\n";
    prompt +=
      '<tool_call name="TOOL_NAME"><arg name="ARG">VALUE</arg></tool_call>\n\n';

    for (const tool of tools) {
      prompt += `### \`${tool.name}\`\n`;
      prompt += `${tool.description}\n`;
      if (tool.arguments.length > 0) {
        prompt += "Arguments:\n";
        for (const arg of tool.arguments) {
          prompt += `- \`${arg.name}\` (${arg.type})${arg.required ? " **required**" : " (optional)"}: ${arg.description}\n`;
        }
      }
      prompt += "\n";
    }

    return prompt;
  }

  /** Ultra-compact tool list for SLM (1-line descriptions). */
  static generateCompactToolsPrompt(toolNames: string[]): string {
    const tools = this.getToolsByNames(toolNames);
    const shortDesc: Record<string, string> = {
      read_file: "Read file. Args: path, optional start_line/end_line. Use format=raw for plain text.",
      replace_lines: "Replace lines start_line..end_line with content. Preferred edit tool.",
      edit_file: "Replace an exact search_string with replace_string in an existing file. Args: path, search_string, replace_string. Requires prior read_file.",
      grep_search: "Literal substring search across project files. Args: query",
      list_directory: "List directory. Args: path",
      terminal_run: "Run shell command. Args: command",
      write_file: "Create/overwrite whole file. Args: path, content, overwrite=true if exists",
    };
    let prompt = "## Tools (use JSON or XML)\n";
    for (const tool of tools) {
      prompt += `- ${tool.name}: ${shortDesc[tool.name] || tool.description.slice(0, 80)}\n`;
    }
    prompt += `
JSON tool call — ONLY for short plain-value args (read_file, list_directory, grep_search, terminal_run):
{"name":"read_file","arguments":{"path":"src/a.ts","format":"raw"}}

For tool calls that carry CODE as an argument (replace_lines, write_file, insert_lines —
i.e. the "content" argument), you MUST use XML with CDATA instead. Never put raw code
inside a JSON string — unescaped quotes/newlines in code will corrupt the JSON and the
edit will silently fail:
<tool_call name="replace_lines">
  <arg name="path">src/a.ts</arg>
  <arg name="start_line">10</arg>
  <arg name="end_line">12</arg>
  <arg name="content"><![CDATA[
...raw replacement code, unescaped...
]]></arg>
</tool_call>

When done: <done>summary</done>
`;
    return prompt;
  }

  static getTool(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  static unregister(name: string): void {
    this.tools.delete(name);
  }

  static async loadFromConfig(configPath: string): Promise<void> {
    console.log(`[ToolRegistry] Attempting to load from: ${configPath}`);
    try {
      const { McpConfigService } = await import("../mcpConfigService");
      const n = McpConfigService.loadFromLocalStorage();
      console.log(`[ToolRegistry] MCP tools registered: ${n}`);
    } catch (err) {
      console.warn("[ToolRegistry] MCP load failed:", err);
    }
  }

  /**
   * 기본 도구들을 초기화합니다. App.tsx 마운트 시 최초 1회 호출됩니다.
   */
  static initializeDefaults(): void {
    if (this.tools.size > 0) return;
    
    // ─── Register Default Tools ──────────────────────────────────────────────────



ToolRegistry.register({
  name: "read_file",
  description:
    "Reads the full content of a file from disk. ALWAYS use this to inspect a file before editing it. " +
    "Output lines are prefixed with 'N | ' for reference — NEVER copy those prefixes into search_string or replace_string. " +
    "Optionally pass start_line and end_line to read a specific section of a large file.",
  arguments: [
    {
      name: "path",
      type: "string",
      description: "Relative path from project root (e.g. src/App.tsx) — match the project's existing file extensions, do not guess a different one",
      required: true,
    },
    {
      name: "start_line",
      type: "number",
      description: "1-indexed starting line number",
      required: false,
    },
    {
      name: "end_line",
      type: "number",
      description: "1-indexed ending line number",
      required: false,
    },
  ],
});

ToolRegistry.register({
  name: "write_file",
  description:
    "Creates a new file OR completely overwrites an existing file with the provided content. " +
    "Use this to implement new files or do a full rewrite. " +
    "For partial edits to existing files, use edit_file or patch_file instead. " +
    "When overwriting an existing file you MUST pass overwrite=true.",
  arguments: [
    {
      name: "path",
      type: "string",
      description:
        "Relative path from project root. Do NOT use quotes or illegal chars (< > : \" | ? *).",
      required: true,
    },
    {
      name: "content",
      type: "string",
      description:
        "COMPLETE file content to write. Must be the full file — partial content will truncate the file.",
      required: true,
    },
    {
      name: "overwrite",
      type: "boolean",
      description: "Set true to overwrite an existing file. Required when the file already exists.",
      required: false,
    },
  ],
});

ToolRegistry.register({
  name: "create_file",
  description:
    "Creates a new EMPTY file at the specified path. Use this to initialize a file before writing to it.",
  arguments: [
    {
      name: "path",
      type: "string",
      description: "Relative path from project root.",
      required: true,
    },
  ],
});

ToolRegistry.register({
  name: "edit_file",
  description:
    "PREFERRED tool for modifying existing files. Replaces an exact search_string with replace_string. " +
    "You MUST call read_file first to get the exact text to search for. " +
    "The search_string must match the file content EXACTLY (including whitespace and indentation).",
  arguments: [
    {
      name: "path",
      type: "string",
      description: "Relative path to the file to edit",
      required: true,
    },
    {
      name: "search_string",
      type: "string",
      description:
        "Exact text block to find (must match file content byte-for-byte including indentation)",
      required: true,
    },
    {
      name: "replace_string",
      type: "string",
      description: "Replacement text block (can be empty to delete the search_string)",
      required: true,
    },
    {
      name: "replace_all",
      type: "boolean",
      description: "If true, replace every match; default fails when search matches >1 time",
      required: false,
    },
  ],
});

ToolRegistry.register({
  name: "patch_file",
  description:
    "Applies one or more SEARCH/REPLACE diff blocks to modify a file. " +
    "Use this for complex multi-section edits. Each block uses the format:\n" +
    "<<<<<<< SEARCH\n" +
    "exact text to find\n" +
    "=======\n" +
    "replacement text\n" +
    ">>>>>>> REPLACE\n" +
    "Set dry_run=true to preview a unified-diff hint without writing.",
  arguments: [
    {
      name: "path",
      type: "string",
      description: "Path to the file to modify",
      required: true,
    },
    {
      name: "patch_blocks",
      type: "string",
      description:
        "Content containing <<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE blocks",
      required: true,
    },
    {
      name: "dry_run",
      type: "boolean",
      description: "If true, validate patches and return unified diff hint without writing",
      required: false,
    },
    {
      name: "replace_all",
      type: "boolean",
      description: "If true, apply each SEARCH match everywhere; default requires unique match",
      required: false,
    },
  ],
});

ToolRegistry.register({
  name: "insert_lines",
  description:
    "Inserts one or more lines of content AFTER a specified line number in an existing file. " +
    "Useful for adding imports, function calls, or code at a specific position.",
  arguments: [
    {
      name: "path",
      type: "string",
      description: "Relative path to the file",
      required: true,
    },
    {
      name: "after_line",
      type: "number",
      description:
        "1-indexed line number to insert content after. Use 0 to insert at the beginning.",
      required: true,
    },
    {
      name: "content",
      type: "string",
      description: "Text lines to insert",
      required: true,
    },
  ],
});

ToolRegistry.register({
  name: "replace_lines",
  description:
    "Replaces a range of lines (from start_line to end_line inclusive) with new content. " +
    "Useful when you know exactly which lines to change.",
  arguments: [
    {
      name: "path",
      type: "string",
      description: "Relative path to the file",
      required: true,
    },
    {
      name: "start_line",
      type: "number",
      description: "1-indexed first line to replace",
      required: true,
    },
    {
      name: "end_line",
      type: "number",
      description: "1-indexed last line to replace (inclusive)",
      required: true,
    },
    {
      name: "content",
      type: "string",
      description: "Replacement text for the line range",
      required: true,
    },
  ],
});

ToolRegistry.register({
  name: "delete_file",
  description:
    "Deletes a file or directory recursively. Always call list_directory first to confirm the target exists.",
  arguments: [
    {
      name: "path",
      type: "string",
      description: "Relative path to delete",
      required: true,
    },
  ],
});

ToolRegistry.register({
  name: "rename_file",
  description: "Renames a file or directory in place (same parent folder).",
  arguments: [
    {
      name: "old_path",
      type: "string",
      description: "Current relative path",
      required: true,
    },
    {
      name: "new_path",
      type: "string",
      description: "New relative path or filename",
      required: true,
    },
  ],
});

ToolRegistry.register({
  name: "move_file",
  description: "Moves a file or directory to a different location within the project.",
  arguments: [
    {
      name: "old_path",
      type: "string",
      description: "Source relative path",
      required: true,
    },
    {
      name: "new_path",
      type: "string",
      description: "Destination relative path",
      required: true,
    },
  ],
});

ToolRegistry.register({
  name: "mkdir",
  description:
    "Creates a directory (and all parent directories if needed). " +
    "Use list_directory first to check if the folder already exists.",
  arguments: [
    {
      name: "path",
      type: "string",
      description: "Relative directory path to create",
      required: true,
    },
  ],
});

ToolRegistry.register({
  name: "list_directory",
  description:
    "Lists files and folders inside a directory. At most once per task. " +
    "If empty or creating new work, do NOT re-list — call mkdir/write_file. " +
    "For edits, prefer read_file on a known path.",
  arguments: [
    {
      name: "path",
      type: "string",
      description: "Relative directory path. Use '.' for project root.",
      required: true,
    },
  ],
});

ToolRegistry.register({
  name: "search_files",
  description: "Searches for file paths inside the project that match the query string.",
  arguments: [
    {
      name: "query",
      type: "string",
      description: "Partial filename or path fragment to search",
      required: true,
    },
  ],
});

ToolRegistry.register({
  name: "grep_search",
  description:
    "Searches inside project files for matching lines. Supports literal or regex (regex=true), " +
    "optional glob (e.g. *.tsx), case_sensitive, and head_limit. Use to find definitions/usages.",
  arguments: [
    {
      name: "query",
      type: "string",
      description: "Substring or regex pattern to search for",
      required: true,
    },
    {
      name: "regex",
      type: "boolean",
      description: "If true, treat query as JavaScript RegExp source",
      required: false,
    },
    {
      name: "glob",
      type: "string",
      description: "Optional filename glob filter, e.g. *.tsx or .ts",
      required: false,
    },
    {
      name: "case_sensitive",
      type: "boolean",
      description: "Default false (case-insensitive)",
      required: false,
    },
    {
      name: "head_limit",
      type: "number",
      description: "Max hits to return (default 40)",
      required: false,
    },
  ],
});

ToolRegistry.register({
  name: "codebase_search",
  description:
    "Semantic-ish project search over the symbol index (classes, functions, interfaces, exports) " +
    "plus ranked related file paths. Prefer this before broad grep when looking for definitions or wiring. " +
    "Args: query (multi-word OK)",
  arguments: [
    {
      name: "query",
      type: "string",
      description: "Symbol, feature name, or multi-word description to find",
      required: true,
    },
  ],
});

ToolRegistry.register({
  name: "get_diagnostics",
  description:
    "Scoped TypeScript diagnostics (tsc --noEmit). Prefer paths=comma-separated changed relative files. " +
    "Returns [SCOPED_DIAGNOSTICS] with scoped_errors. Fix scoped errors before <done>. " +
    "Omit paths only for a top-N project error listing.",
  arguments: [
    {
      name: "paths",
      type: "string",
      description:
        "Comma-separated relative paths to scope (changed files). Strongly recommended.",
      required: false,
    },
  ],
});

ToolRegistry.register({
  name: "terminal_run",
  description:
    "Runs a shell command inside the project directory and returns stdout/stderr. " +
    "Use this for: npm install, npm run build, npm test, python script.py, git commands, etc.",
  arguments: [
    {
      name: "command",
      type: "string",
      description: "Shell command to execute (e.g. npm install lodash)",
      required: true,
    },
    {
      name: "cwd",
      type: "string",
      description: "Optional. Directory to run the command in. Defaults to project root if omitted.",
      required: false,
    },
  ],
});

ToolRegistry.register({
  name: "git_status",
  description: "Runs git status and returns the list of changed files.",
  arguments: [],
});

ToolRegistry.register({
  name: "git_diff",
  description: "Runs git diff and returns current uncommitted changes.",
  arguments: [],
});

ToolRegistry.register({
  name: "revert_file",
  description:
    "Reverts a file to its content at the start of the current agent session (session snapshot).",
  arguments: [
    {
      name: "path",
      type: "string",
      description: "Relative path of the file to revert",
      required: true,
    },
  ],
});

  }

  /** OpenAI-compatible tools JSON schema for native function calling */
  static toOpenAIToolsSchema(): Array<{
    type: "function";
    function: {
      name: string;
      description: string;
      parameters: {
        type: "object";
        properties: Record<string, { type: string; description: string }>;
        required: string[];
      };
    };
  }> {
    return this.getTools().map((tool) => {
      const properties: Record<string, { type: string; description: string }> = {};
      const required: string[] = [];
      for (const arg of tool.arguments) {
        properties[arg.name] = {
          type: arg.type === "number" ? "number" : arg.type === "boolean" ? "boolean" : "string",
          description: arg.description,
        };
        if (arg.required) required.push(arg.name);
      }
      return {
        type: "function" as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: {
            type: "object",
            properties,
            required,
          },
        },
      };
    });
  }

  /** Anthropic-compatible tools schema */
  static toAnthropicToolsSchema(): Array<{
    name: string;
    description: string;
    input_schema: {
      type: "object";
      properties: Record<string, { type: string; description: string }>;
      required: string[];
    };
  }> {
    return this.getTools().map((tool) => {
      const properties: Record<string, { type: string; description: string }> = {};
      const required: string[] = [];
      for (const arg of tool.arguments) {
        properties[arg.name] = {
          type: arg.type === "number" ? "number" : arg.type === "boolean" ? "boolean" : "string",
          description: arg.description,
        };
        if (arg.required) required.push(arg.name);
      }
      return {
        name: tool.name,
        description: tool.description,
        input_schema: {
          type: "object" as const,
          properties,
          required,
        },
      };
    });
  }
}
