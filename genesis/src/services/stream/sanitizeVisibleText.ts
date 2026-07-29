/**
 * Strip chat-visible junk left after agent protocol (tool_call XML / JSON)
 * is removed from model output. Models often wrap tool calls in markdown
 * fences (` ```xml ` / ` ```text `); once the tags inside are hidden, the
 * empty fences and tiny orphan fragments ("I", "다.") remain as junk bubbles.
 */

const PROTOCOL_FENCE_LANG = /^(xml|html|shtml)$/i;
const TEXT_FENCE_LANG = /^(text|plaintext|txt)?$/i;
const PROTOCOL_CRUMB_RE =
  /^<\/?(?:tool_call|arg|done|tool_response|think|thought)\b/i;

/**
 * Returns true when a fenced body is not worth showing to the user.
 */
function isJunkFenceBody(body: string, language: string): boolean {
  const t = body.replace(/\r/g, "").trim();
  if (!t) return true;
  if (PROTOCOL_CRUMB_RE.test(t)) return true;
  if (PROTOCOL_FENCE_LANG.test(language) && t.length < 24) return true;
  if (TEXT_FENCE_LANG.test(language) && t.length <= 2) return true;
  return false;
}

/**
 * Clean assistant-visible prose so empty protocol fences and micro-fragments
 * never render as chat bubbles.
 */
export function sanitizeVisibleAgentText(text: string): string {
  if (!text) return "";

  let removedFence = false;
  let result = text.replace(
    /```([\w+-]*)[ \t]*\r?\n?([\s\S]*?)```/g,
    (whole, langRaw: string, body: string) => {
      const language = (langRaw || "").trim();
      if (isJunkFenceBody(body ?? "", language)) {
        removedFence = true;
        return "";
      }
      // Also drop completely empty fences even for real languages (```ts\n\n```)
      if (!String(body ?? "").trim()) {
        removedFence = true;
        return "";
      }
      return whole;
    }
  );

  // Unclosed trailing fence left mid-stream (```xml\n with no closer yet) —
  // hide until the closer arrives so we don't flash an empty XML card.
  result = result.replace(/```([\w+-]*)[ \t]*\r?\n?[\s]*$/g, (whole, langRaw: string) => {
    const language = (langRaw || "").trim();
    if (
      !language ||
      PROTOCOL_FENCE_LANG.test(language) ||
      TEXT_FENCE_LANG.test(language)
    ) {
      removedFence = true;
      return "";
    }
    return whole;
  });

  if (removedFence) {
    // Drop orphan micro-lines left between stripped fences (e.g. "I", "다.")
    // and leftover bare/protocol fence markers. Do NOT strip ```ts / ```py
    // lines — those belong to real code fences kept above.
    result = result
      .split(/\r?\n/)
      .filter((line) => {
        const t = line.trim();
        if (!t) return true;
        if (t.length <= 2) return false;
        if (t === "```") return false;
        if (/^```(xml|html|shtml|text|plaintext|txt)$/i.test(t)) return false;
        return true;
      })
      .join("\n");
  }

  return result.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Extract a stable tool-error code from a guided error string.
 * Informational section headers like [DIRECTORY] / [ACTION REQUIRED] must
 * NOT win over the real leading code ([PATH ERROR], [FILE_MISSING], …).
 */
const INFORMATIONAL_ERROR_TAGS = new Set([
  "DIRECTORY",
  "ACTION REQUIRED",
  "SELF-HEALING HINT",
  "SELF-CORRECTION HINT",
  "EXISTING FILE FOUND",
  "PATH RECOVERY",
  "WARNING",
  "DRY-RUN",
  "NO_CHANGE",
]);

export function extractToolErrorCode(executionError: string): string {
  if (!executionError) return "UNKNOWN";
  // Allow spaces inside tags: [PATH ERROR], [FILE EDIT ERROR]
  const tagRe = /\[([A-Z][A-Z0-9_]*(?:[ ][A-Z0-9_]+)*)\]/g;
  for (const match of executionError.matchAll(tagRe)) {
    const inner = match[1];
    if (INFORMATIONAL_ERROR_TAGS.has(inner)) continue;
    return `[${inner}]`;
  }
  return executionError.substring(0, 50);
}
