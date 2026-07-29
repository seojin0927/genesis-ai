import type { SafeToolArguments } from "./types";

const SECRET_KEY_RE =
  /api[-_]?key|authorization|bearer|password|passwd|secret|credential|private[-_]?key|access[-_]?token|refresh[-_]?token/i;
const CONTENT_KEY_RE =
  /content|code|query|command|search|replace|patch|diff|script|prompt|text/i;
const PATH_KEY_RE = /path|cwd|file|directory|root|target|source/i;
const MAX_DEPTH = 4;
const MAX_KEYS = 40;
const MAX_OPAQUE_FINGERPRINTS = 4_096;
const opaqueFingerprints = new Map<string, string>();

export function hashTelemetryText(value: string): string {
  const existing = opaqueFingerprints.get(value);
  if (existing) return existing;
  if (!globalThis.crypto?.randomUUID) {
    throw new Error("Secure randomness is unavailable for telemetry redaction.");
  }
  if (opaqueFingerprints.size >= MAX_OPAQUE_FINGERPRINTS) {
    const oldest = opaqueFingerprints.keys().next().value;
    if (typeof oldest === "string") opaqueFingerprints.delete(oldest);
  }
  const fingerprint = globalThis.crypto.randomUUID().replace(/-/g, "");
  opaqueFingerprints.set(value, fingerprint);
  return fingerprint;
}

function safeValue(
  key: string,
  value: unknown,
  depth: number,
  workspaceRoot?: string
): string | number | boolean | null | SafeToolArguments {
  if (SECRET_KEY_RE.test(key)) return "[REDACTED]";
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "boolean") return value;

  if (typeof value === "string") {
    if (CONTENT_KEY_RE.test(key)) {
      return `[CONTENT chars=${value.length} hash=${hashTelemetryText(value)}]`;
    }
    if (PATH_KEY_RE.test(key)) {
      const normalized = value.replace(/\\/g, "/");
      if (workspaceRoot) {
        const normalizedRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
        if (normalized.toLowerCase() === normalizedRoot.toLowerCase()) {
          return "[WORKSPACE]";
        }
        if (
          normalized
            .toLowerCase()
            .startsWith(`${normalizedRoot.toLowerCase()}/`)
        ) {
          const relative = normalized.slice(normalizedRoot.length + 1);
          return `[WORKSPACE_PATH hash=${hashTelemetryText(relative)}]`;
        }
      }
      return `[PATH hash=${hashTelemetryText(normalized)}]`;
    }
    return `[VALUE chars=${value.length} hash=${hashTelemetryText(value)}]`;
  }

  if (depth >= MAX_DEPTH) return "[MAX_DEPTH]";
  if (Array.isArray(value)) {
    const asObject: SafeToolArguments = {};
    value.slice(0, MAX_KEYS).forEach((item, index) => {
      asObject[String(index)] = safeValue(
        String(index),
        item,
        depth + 1,
        workspaceRoot
      );
    });
    if (value.length > MAX_KEYS) asObject._truncated = value.length - MAX_KEYS;
    return asObject;
  }

  if (typeof value === "object") {
    const output: SafeToolArguments = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [childKey, childValue] of entries.slice(0, MAX_KEYS)) {
      output[childKey] = safeValue(
        childKey,
        childValue,
        depth + 1,
        workspaceRoot
      );
    }
    if (entries.length > MAX_KEYS) {
      output._truncated = entries.length - MAX_KEYS;
    }
    return output;
  }

  const text = String(value);
  return `[VALUE chars=${text.length} hash=${hashTelemetryText(text)}]`;
}

export function sanitizeToolArguments(
  args: Record<string, unknown>,
  workspaceRoot?: string
): SafeToolArguments {
  const output: SafeToolArguments = {};
  for (const [key, value] of Object.entries(args).slice(0, MAX_KEYS)) {
    output[key] = safeValue(key, value, 0, workspaceRoot);
  }
  return output;
}

export function sanitizeTelemetryError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const redacted = raw
    .replace(
      /(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_-]{12,})/g,
      "[REDACTED]"
    )
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(
      /\b(Bearer|Basic)\s+[A-Za-z0-9+/._=-]{8,}/gi,
      "$1 [REDACTED]"
    )
    .replace(
      /(["']?(?:api[-_]?key|password|secret|access[-_]?token)["']?\s*[:=]\s*["']?)[^"',\s}]+/gi,
      "$1[REDACTED]"
    )
    .replace(/(https?:\/\/[^:/\s]+:)[^@\s]+@/gi, "$1[REDACTED]@")
    .replace(/\b[A-Za-z]:\\[^\s"'<>]+/g, "[PATH]")
    .replace(/\/(?:Users|home|tmp|var\/folders)\/[^\s"'<>]+/g, "[PATH]");
  const category = /timeout|timed out/i.test(redacted)
    ? "timeout"
    : /abort|cancel/i.test(redacted)
      ? "cancelled"
      : /permission|denied|unauthorized|forbidden/i.test(redacted)
        ? "permission"
        : /network|connection|fetch|ECONN/i.test(redacted)
          ? "connection"
          : /diagnostic|typecheck|test|build|validation/i.test(redacted)
            ? "validation"
            : "unknown";
  return `[ERROR category=${category} chars=${redacted.length} hash=${hashTelemetryText(redacted)}]`;
}

export function estimateTelemetryTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const char of text) {
    if (char.charCodeAt(0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.7);
}
