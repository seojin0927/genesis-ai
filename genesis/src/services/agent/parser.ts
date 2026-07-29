import { sanitizeVisibleAgentText } from "../stream/sanitizeVisibleText";

export interface ParsedToolCall {
  name: string;
  arguments: Record<string, string>;
}

const THINK_OPEN_PATTERN = /<(think|thinking|redacted_thinking)>/;
const THINK_CLOSE_BY_OPEN: Record<string, string> = {
  "<think>": "</think>",
  "<thinking>": "</thinking>",
  "<redacted_thinking>": "</redacted_thinking>",
};

interface JsonCandidate {
  text: string;
  /** False when the scanner hit end-of-text before the braces balanced (truncated/streaming). */
  complete: boolean;
}

/**
 * Scans free-form text for `{ ... }` object literals, tracking brace depth
 * WHILE IGNORING braces that appear inside string literals. This is critical:
 * a naive regex like /\{[^{}]*\}/ (or a non-greedy `[\s\S]*?`) breaks the
 * instant a tool call's "content" field contains any real code, because
 * JS/CSS/HTML/JSON code is full of `{` and `}` characters. Those previous
 * regex-based extractors silently failed to parse (and thus silently
 * dropped) any write_file/edit_file call whose content had a brace in it —
 * i.e. almost all real code — which is why the agent would claim success
 * while writing nothing.
 */
function extractBalancedJsonObjects(text: string): JsonCandidate[] {
  const results: JsonCandidate[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    if (text[i] === "{") {
      const start = i;
      let depth = 0;
      let inString = false;
      let escape = false;
      let j = i;
      let closed = false;
      for (; j < n; j++) {
        const ch = text[j];
        if (inString) {
          if (escape) escape = false;
          else if (ch === "\\") escape = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            closed = true;
            break;
          }
        }
      }
      if (closed) {
        results.push({ text: text.slice(start, j + 1), complete: true });
        i = j + 1;
        continue;
      }
      // Unbalanced tail (truncated generation or still-streaming) — best-effort candidate
      results.push({ text: text.slice(start), complete: false });
      break;
    }
    i++;
  }
  return results;
}

/** True if a JSON-object-shaped substring looks like a {"name"/"tool": ...} tool call. */
function looksLikeToolCallJson(candidate: string, requireArgsKey: boolean): boolean {
  const hasNameKey = /"(?:name|tool)"\s*:\s*"/.test(candidate);
  if (!hasNameKey) return false;
  if (!requireArgsKey) return true;
  return /"(?:arguments|args|parameters)"\s*:/.test(candidate);
}

/**
 * Strips a CDATA wrapper even if the model forgot (or malformed) the
 * closing `]]>` marker — better to keep the content minus a stray prefix
 * than to leave the literal "<![CDATA[" text embedded in the written file.
 */
function unwrapCdata(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("<![CDATA[")) return value;
  let inner = trimmed.slice(9);
  if (inner.endsWith("]]>")) inner = inner.slice(0, -3);
  return inner;
}

function sanitizeStreamingSource(value: string): string {
  let source = value;
  const contentArg = source.match(
    /<arg\s+name\s*=\s*["']?(?:content|CodeContent|new_content)["']?\s*>/i
  );
  if (contentArg?.index !== undefined) {
    source = source.slice(contentArg.index + contentArg[0].length);
  }
  source = unwrapCdata(source.trimStart());
  const protocolEnd = source.search(
    /\]\]>\s*<\/arg>|<\/arg>\s*<\/tool_call>|<\/tool_call>/i
  );
  if (protocolEnd !== -1) source = source.slice(0, protocolEnd);
  source = source
    .replace(/^\s*(?:<arg\b[^>]*>[\s\S]*?<\/arg>\s*)+/i, "")
    .replace(/^\s*<!\[CDATA\[/i, "")
    .replace(/\]\]>\s*$/i, "");
  if (/<\/?(?:tool_call|arg)\b/i.test(source)) return "";
  return source;
}

function decodePartialJsonString(text: string, start: number): string {
  let value = "";
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') break;
    if (ch !== "\\") {
      value += ch;
      continue;
    }

    if (i + 1 >= text.length) break;
    const escaped = text[++i];
    if (escaped === "n") value += "\n";
    else if (escaped === "r") value += "\r";
    else if (escaped === "t") value += "\t";
    else if (escaped === "b") value += "\b";
    else if (escaped === "f") value += "\f";
    else if (escaped === '"' || escaped === "\\" || escaped === "/") value += escaped;
    else if (escaped === "u") {
      const hex = text.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      value += String.fromCharCode(Number.parseInt(hex, 16));
      i += 4;
    } else {
      value += escaped;
    }
  }
  return value;
}

function extractPartialJsonString(
  text: string,
  keys: readonly string[]
): string | undefined {
  const alternation = keys.join("|");
  const keyPattern = new RegExp(`"(?:${alternation})"\\s*:\\s*"`);
  const match = keyPattern.exec(text);
  if (!match) return undefined;
  return decodePartialJsonString(text, match.index + match[0].length);
}

export class ResponseParser {
  /**
   * Prefer native provider tool_calls; then complete XML; then JSON.
   * Broken JSON must not shadow a complete XML write_file (content loss).
   */
  static resolveToolCalls(
    native: ParsedToolCall[] | undefined | null,
    text: string,
    allowedNames?: Set<string> | string[]
  ): ParsedToolCall[] {
    let calls: ParsedToolCall[] = [];
    if (native && native.length > 0) {
      calls = native;
    } else {
      const xmlCalls = this.parseToolCalls(text);
      const hasCompleteXml = xmlCalls.some(
        (c) =>
          c.name &&
          (c.arguments.path || c.arguments.TargetFile) &&
          !(
            (c.name === "write_file" || c.name === "create_file") &&
            !(c.arguments.content || c.arguments.CodeContent || "").trim()
          )
      );
      if (hasCompleteXml) {
        calls = xmlCalls;
      } else {
        const jsonCalls = this.parseJsonToolCalls(text).filter((c) => {
          // Discard write_file with vanishingly small content (lenient JSON corruption)
          if (c.name === "write_file" || c.name === "create_file") {
            const content = c.arguments.content || c.arguments.CodeContent || "";
            if (content.trim().length < 20 && (c.arguments.path || "").length > 0) {
              return false;
            }
          }
          return true;
        });
        if (jsonCalls.length > 0) calls = jsonCalls;
        else calls = xmlCalls;
      }
    }

    // Auto-Healing Markdown Fallback
    const hasProtocolFragment = /<(?:tool_call|arg)\b|<!\[CDATA\[/i.test(text);
    if (calls.length === 0 && !hasProtocolFragment) {
      const mdCalls = this.parseMarkdownFallback(text);
      if (mdCalls.length > 0) calls = mdCalls;
    }

    if (!allowedNames) return calls;
    const allow = allowedNames instanceof Set ? allowedNames : new Set(allowedNames);
    return calls.filter((c) => allow.has(c.name));
  }

  /**
   * Fallback to intercept plain markdown code blocks if the LLM ignores tool formatting.
   * Auto-converts them to write_file tool calls to prevent silent failure.
   */
  static parseMarkdownFallback(text: string): ParsedToolCall[] {
    const calls: ParsedToolCall[] = [];
    const cleanText = text.replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, "");
    
    // Look for optional filename (e.g., "src/main.py:") before the block
    const blockRegex = /(?:([a-zA-Z0-9_./\\-]+):?\s*)?```([a-zA-Z0-9+#-]*)\n([\s\S]*?)\n```/g;
    let match;
    while ((match = blockRegex.exec(cleanText)) !== null) {
      let filename = match[1] ? match[1].trim() : "";
      const content = match[3];
      
      if (!filename) {
        // Do NOT invent generated_file_N paths — that pollutes the project.
        // Skip unnamed markdown blocks; require an explicit path prefix.
        continue;
      }
      
      if (filename.endsWith(":")) filename = filename.slice(0, -1);
      if (
        !/^(?:[a-zA-Z0-9_.-]+[\\/])*[a-zA-Z0-9_.-]+\.(?:ts|tsx|js|jsx|py|rs|go|java|kt|cs|css|scss|html|json|ya?ml|toml|sql|sh|md|txt)$/i.test(
          filename
        ) ||
        /<\/?(?:tool_call|arg)\b|<!\[CDATA\[/i.test(content)
      ) {
        continue;
      }
      
      calls.push({
        name: "write_file",
        arguments: {
          path: filename,
          content: content,
        }
      });
    }
    return calls;
  }

  /**
   * SLM JSON tool protocol:
   * {"name":"replace_lines","arguments":{...}}
   * Also accepts {"tool":"...","args":{...}} and fenced ```json blocks.
   *
   * Uses a brace-balanced scanner (extractBalancedJsonObjects) instead of
   * regex-matching JSON structure, because any tool call whose content
   * argument contains real code (which virtually always has `{`/`}`) breaks
   * naive regexes. Only strictly valid JSON is executable; malformed objects
   * remain available to the separate streaming-preview parser.
   */
  static parseJsonToolCalls(text: string): ParsedToolCall[] {
    const calls: ParsedToolCall[] = [];
    let clean = text.replace(/```(?:json)?\s*/gi, "").replace(/```/g, "");

    // Strip thinking blocks
    clean = clean.replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, "");

    const toCall = (obj: any): ParsedToolCall | null => {
      const name = obj?.name || obj?.tool;
      if (!name || typeof name !== "string") return null;
      const argsIn = obj.arguments || obj.args || obj.parameters || {};
      const args: Record<string, string> = {};
      if (typeof argsIn === "object" && argsIn) {
        for (const [k, v] of Object.entries(argsIn)) {
          args[k] = typeof v === "string" ? v : JSON.stringify(v);
        }
      }
      return { name, arguments: args };
    };

    for (const candidate of extractBalancedJsonObjects(clean)) {
      try {
        const obj = JSON.parse(candidate.text);
        const call = toCall(obj);
        if (call) {
          calls.push(call);
          continue;
        }
      } catch {
        // Malformed JSON is retained for streaming preview only. Executing a
        // recovered partial body can truncate the wrong file.
      }
    }

    return calls;
  }

  /**
   * Extracts the thinking section and clean output from the raw text.
   * IMPORTANT: We extract reasoning BEFORE stripping any tags so that
   * tool calls that come after </think> are preserved for parseToolCalls().
   */
  static extractReasoningAndContent(text: string): { reasoning: string; content: string } {
    const thinkMatch = text.match(THINK_OPEN_PATTERN);
    if (thinkMatch) {
      const thinkStart = thinkMatch.index!;
      const openTag = thinkMatch[0];
      const closeTag = THINK_CLOSE_BY_OPEN[openTag] || `</${openTag.slice(1)}`;
      const thinkEnd = text.indexOf(closeTag);

      if (thinkEnd !== -1) {
        const reasoning = text
          .substring(thinkStart + openTag.length, thinkEnd)
          .trim();
        const rest = text.substring(thinkEnd + closeTag.length);
        return { reasoning, content: this.extractUserFacingContent(rest) };
      }

      // Stream is still inside the thinking block
      const reasoning = text.substring(thinkStart + openTag.length).trim();
      return { reasoning, content: "" };
    }

    return { reasoning: "", content: this.extractUserFacingContent(text) };
  }

  /**
   * Removes leftover HTML tags from prose (not tool call XML).
   */
  static stripHtmlTags(text: string): string {
    return text.replace(/<[^>]+>/g, "").trim();
  }

  /**
   * Removes unclosed protocol fragments at the end of a partial stream.
   */
  static stripDanglingStructuredTags(text: string): string {
    const danglingPatterns = [
      /<tool_call[\s\S]*$/i,
      /<tool_response[\s\S]*$/i,
      /<done>[\s\S]*$/i,
      /<arg\s+name="[^"]*"[\s\S]*$/i,
    ];

    let result = text;
    for (const pattern of danglingPatterns) {
      result = result.replace(pattern, "");
    }
    return result;
  }

  /**
   * Removes JSON-protocol tool-call objects (fenced or bare) from prose so
   * they never leak into the chat bubble shown to the user. Local/SLM models
   * emit tool calls as raw JSON text (e.g. {"name":"read_file","arguments":
   * {...}}) rather than a structured API field, and without this the raw
   * JSON — or a still-streaming/truncated fragment of it — renders directly
   * in the assistant message (surfaced e.g. as a stray "json" code block).
   */
  static stripToolCallJson(text: string): string {
    // Fenced ```json ... ``` blocks that are ENTIRELY a tool call — drop the whole fence.
    let result = text.replace(/```(?:json)?[ \t]*\n?([\s\S]*?)```/gi, (whole, inner) => {
      const cands = extractBalancedJsonObjects(inner);
      if (cands.length > 0 && cands.every((c) => looksLikeToolCallJson(c.text, true))) {
        return "";
      }
      return whole;
    });

    // Bare (non-fenced) tool-call-shaped JSON objects appearing in prose.
    // Completed objects must have both a name/tool key AND an arguments key
    // (stricter, to avoid stripping unrelated JSON prose); an incomplete
    // trailing fragment (still streaming, or truncated) only needs the
    // name/tool key since "arguments" may not have streamed in yet.
    for (const cand of extractBalancedJsonObjects(result)) {
      if (looksLikeToolCallJson(cand.text, cand.complete)) {
        result = result.replace(cand.text, "");
      }
    }
    return result;
  }

  /**
   * Extracts user-facing prose from the response, stripping agent-protocol XML.
   * DOES NOT strip all HTML — only known agent protocol tags.
   * This ensures tool call XML is not destroyed before parseToolCalls() runs.
   */
  static extractUserFacingContent(text: string): string {
    let result = text
      // Remove complete tool_call blocks
      .replace(/<tool_call\s+name="[^"]*"\s*>[\s\S]*?<\/tool_call>/g, "")
      // Remove complete tool_response blocks
      .replace(/<tool_response[^>]*>[\s\S]*?<\/tool_response>/g, "")
      // Remove done blocks
      .replace(/<done>[\s\S]*?<\/done>/g, "")
      // Remove think/redacted_thinking/execution_log tags
      .replace(/<(?:think|thinking|redacted_thinking)>[\s\S]*?<\/(?:think|thinking|redacted_thinking)>/gi, "")
      .replace(/<\/?(?:think|thinking|redacted_thinking)>/gi, "")
      .replace(/<execution_log>[\s\S]*?<\/execution_log>/g, "")
      // Remove empty markdown code blocks that are left behind after stripping xml
      .replace(/```(?:xml|html|json)?[ \t]*\n[ \t]*```/gi, "");

    result = this.stripToolCallJson(result);
    result = this.stripDanglingStructuredTags(result);
    // Drop empty ```xml``` / ```text``` fences and orphan micro-fragments
    // left after protocol stripping (see sanitizeVisibleAgentText).
    return sanitizeVisibleAgentText(result);
  }

  /**
   * @deprecated Use extractUserFacingContent instead
   */
  static stripStructuredTags(text: string): string {
    return this.extractUserFacingContent(text);
  }

  /**
   * Parses tool call XML patterns from LLM string output.
   * Format:
   * <tool_call name="tool_name">
   *   <arg name="arg_1">value</arg>
   *   <arg name="arg_2">value</arg>
   * </tool_call>
   *
   * This function intentionally does NOT pre-process the text with stripHtmlTags
   * to preserve the XML structure needed for parsing.
   */
  static parseToolCalls(text: string): ParsedToolCall[] {
    const toolCalls: ParsedToolCall[] = [];

    // Extract everything outside <think> tags to avoid parsing thoughts as actions
    let cleanText = text;
    const thinkMatch = text.match(THINK_OPEN_PATTERN);
    if (thinkMatch) {
      const openTag = thinkMatch[0];
      const closeTag = THINK_CLOSE_BY_OPEN[openTag] || `</${openTag.slice(1)}`;
      const thinkEnd = text.indexOf(closeTag);
      
      if (thinkEnd !== -1) {
        cleanText = text.substring(thinkEnd + closeTag.length);
      } else {
        // If we are still inside <think> and haven't closed it, no tools should run yet
        return [];
      }
    }

    // Also strip out redacted_thinking blocks that some models produce
    cleanText = cleanText.replace(/<redacted_thinking>[\s\S]*?<\/redacted_thinking>/g, "");

    // Execution parsing is strict: incomplete tags remain preview-only and are
    // never promoted into a disk mutation.
    const toolPattern =
      /<tool_call\s+name\s*=\s*["']?([^"'>\s]+)["']?\s*>([\s\S]*?)<\/tool_call>/g;
    let toolMatch: RegExpExecArray | null;
    while ((toolMatch = toolPattern.exec(cleanText)) !== null) {
      const name = toolMatch[1].trim();
      const innerContent = toolMatch[2];
      const args: Record<string, string> = {};
      const argPattern =
        /<arg\s+name\s*=\s*["']?([^"'>\s]+)["']?\s*>([\s\S]*?)<\/arg>/g;
      let argMatch: RegExpExecArray | null;
      while ((argMatch = argPattern.exec(innerContent)) !== null) {
        args[argMatch[1].trim()] = unwrapCdata(argMatch[2].trim());
      }
      toolCalls.push({ name, arguments: args });
    }

    // Function-call syntax detection (only warn)
    if (toolCalls.length === 0) {
      const hasFunctionCall = /\w+\s*\(\s*\w+\s*=/.test(cleanText);
      if (hasFunctionCall) {
        console.warn("[ResponseParser] Model may have used function-call syntax instead of XML. Response:", cleanText.substring(0, 200));
      }
    }

    return toolCalls;
  }

  /**
   * Parses the most recent (last) tool call that is actively streaming.
   * Extracts partial arguments to allow real-time UI rendering (e.g. CodeEditor typing effect).
   */
  static parseStreamingToolCall(text: string): ParsedToolCall | null {
    // We only care about the text after </think> or outside <think>
    let cleanText = text;
    const thinkMatch = text.match(THINK_OPEN_PATTERN);
    if (thinkMatch) {
      const openTag = thinkMatch[0];
      const closeTag = THINK_CLOSE_BY_OPEN[openTag] || `</${openTag.slice(1)}`;
      const thinkEnd = text.lastIndexOf(closeTag);
      if (thinkEnd !== -1) {
        cleanText = text.substring(thinkEnd + closeTag.length);
      } else {
        return null;
      }
    }

    // Strip redacted_thinking to avoid interference
    cleanText = cleanText.replace(/<redacted_thinking>[\s\S]*?<\/redacted_thinking>/g, "");

    // Prefer JSON protocol partial (SLM) — path/content aliases (S11)
    const jsonPartial = this.parseStreamingJsonToolCall(cleanText);
    if (jsonPartial) return jsonPartial;

    // XML takes precedence over markdown. CDATA/code payloads may themselves
    // contain fences; treating those as standalone markdown leaks protocol tags
    // into the preview and invents an "untitled" target.
    const toolCallStart = cleanText.lastIndexOf("<tool_call");

    // Fallback: Streaming plain markdown block only when no XML call exists.
    const mdStart = cleanText.lastIndexOf("```");
    if (toolCallStart === -1 && mdStart !== -1) {
      const mdBlocks = cleanText.split("```");
      if (mdBlocks.length % 2 === 0) { // Unclosed markdown block => actively streaming
        const contentPart = mdBlocks[mdBlocks.length - 1];
        // Only trigger if we've moved past the language identifier (first newline)
        const newlineIdx = contentPart.indexOf("\n");
        if (newlineIdx !== -1) {
          const content = sanitizeStreamingSource(
            contentPart.substring(newlineIdx + 1)
          );
          let path = "untitled";
          const precedingText = cleanText.substring(0, mdStart);
          const extMatches = Array.from(precedingText.slice(-250).matchAll(/([a-zA-Z0-9_./\\-]+\.(?:ts|tsx|js|jsx|py|rs|go|css|scss|html|json|yaml|yml|toml|sh|bash|md|txt|env))/gi));
          if (extMatches.length > 0) {
            path = extMatches[extMatches.length - 1][1];
          }
          return { name: "write_file", arguments: { path, content, TargetFile: path, CodeContent: content } };
        }
      }
    }

    if (toolCallStart === -1) return null;

    const toolCallBlock = cleanText.substring(toolCallStart);
    
    // Extract name
    const nameMatch = toolCallBlock.match(/name\s*=\s*["']?([^"'>\s]+)["']?/);
    if (!nameMatch) return null;
    const name = nameMatch[1];

    const args: Record<string, string> = {};
    
    // Split by <arg
    const argSplit = toolCallBlock.split(/<arg\s+name\s*=\s*["']?([^"'>\s]+)["']?\s*>/);
    for (let j = 1; j < argSplit.length; j += 2) {
      const argName = argSplit[j].trim();
      let argValueRaw = argSplit[j + 1];
      
      const argCloseIdx = argValueRaw.indexOf("</arg>");
      if (argCloseIdx !== -1) {
        argValueRaw = argValueRaw.substring(0, argCloseIdx);
      }
      // Since it's streaming, the LAST arg might not have </arg> and that's fine.
      // Use trimStart to preserve trailing spaces while typing.
      args[argName] = unwrapCdata(argValueRaw.trimStart());
    }

    // Normalize path/content aliases for stream preview
    if (args.path && !args.TargetFile) args.TargetFile = args.path;
    if (args.content && !args.CodeContent) args.CodeContent = args.content;
    if (args.TargetFile && !args.path) args.path = args.TargetFile;
    if (args.CodeContent && !args.content) args.content = args.CodeContent;
    if (args.content !== undefined) {
      args.content = sanitizeStreamingSource(args.content);
      args.CodeContent = args.content;
    }

    return { name, arguments: args };
  }

  /**
   * Parses accumulated native-provider function arguments before their JSON
   * object is complete. This shares the same aliases and partial-string rules
   * as textual SLM tool calls.
   */
  static parseStreamingToolArguments(
    name: string,
    argumentsText: string
  ): ParsedToolCall | null {
    if (!name || !argumentsText) return null;
    const wrapped = `{"name":${JSON.stringify(name)},"arguments":${argumentsText}`;
    return this.parseStreamingJsonToolCall(wrapped);
  }

  /** Partial JSON tool call for live file-edit preview (S11) */
  private static parseStreamingJsonToolCall(text: string): ParsedToolCall | null {
    const cleaned = text.replace(/```(?:json)?\s*/gi, "").replace(/```/g, "");
    const nameMatch = cleaned.match(/"(?:name|tool)"\s*:\s*"([^"]+)"/);
    if (!nameMatch) return null;
    const name = nameMatch[1];
    if (!/^(?:write_file|edit_file|create_file|replace_lines|insert_lines)$/.test(name)) {
      return null;
    }

    const args: Record<string, string> = {};
    const path = extractPartialJsonString(cleaned, [
      "path",
      "TargetFile",
      "file",
      "filepath",
    ]);
    if (path !== undefined) {
      args.path = path;
      args.TargetFile = path;
    }

    const content = extractPartialJsonString(cleaned, [
      "content",
      "CodeContent",
      "code",
      "new_content",
    ]);
    if (content !== undefined) {
      args.content = content;
      args.CodeContent = content;
    }

    const searchString = extractPartialJsonString(cleaned, [
      "search_string",
      "old_string",
    ]);
    if (searchString !== undefined) {
      args.search_string = searchString;
      args.old_string = searchString;
    }

    const replaceString = extractPartialJsonString(cleaned, [
      "replace_string",
      "new_string",
    ]);
    if (replaceString !== undefined) {
      args.replace_string = replaceString;
      args.new_string = replaceString;
    }

    if (!args.path && !args.content && !args.search_string && !args.replace_string) {
      return null;
    }
    return { name, arguments: args };
  }

  /**
   * Checks if LLM output contains complete done indicator tag:
   * <done>Explanation</done>
   */
  static parseDoneMessage(text: string): string | null {
    let cleanText = text;
    const thinkMatch = text.match(THINK_OPEN_PATTERN);
    if (thinkMatch) {
      const openTag = thinkMatch[0];
      const closeTag = THINK_CLOSE_BY_OPEN[openTag] || `</${openTag.slice(1)}`;
      const thinkEnd = text.lastIndexOf(closeTag);
      if (thinkEnd !== -1) {
        cleanText = text.substring(thinkEnd + closeTag.length);
      } else {
        return null;
      }
    }

    // Strip tool calls to avoid matching <done> inside a file write arg
    cleanText = cleanText.replace(/<tool_call[\s\S]*?<\/tool_call>/g, "");
    // Strip markdown blocks to avoid matching <done> inside a wrongly formatted example
    cleanText = cleanText.replace(/```[\s\S]*?```/g, "");

    // [T5-04] Anchored done regex to prevent matching `// <done>` in the middle of lines
    const doneRegex = /(?:^|\n)\s*<done>\s*([\s\S]*?)\s*<\/done>/;
    const match = cleanText.match(doneRegex);
    if (match) {
      return match[1].replace(/<[^>]+>/g, "").trim();
    }
    return null;
  }

  /**
   * Detects if the response contains any tool call XML, even malformed.
   * Used for diagnostic logging.
   */
  static hasAnyToolCallXml(text: string): boolean {
    return /<tool_call/i.test(text);
  }
}
