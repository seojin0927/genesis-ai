import { PathResolver } from "../filesystem/pathResolver";

const PATH_ALIASES = [
  "path",
  "TargetFile",
  "file",
  "filepath",
  "file_path",
  "target_path",
  "old_path",
  "new_path",
];

const CONTENT_ALIASES = ["content", "CodeContent", "code", "body"];

/** Tools that may legitimately target the project root via "." */
const ROOT_PATH_OK = new Set(["list_directory", "grep_search", "search_files"]);

/**
 * Normalize LLM tool arguments to a canonical shape used by agent + ToolExecutor.
 * Mutating tools must never end up with path="" (makeRelative(root) footgun).
 */
export function normalizeToolArgs(
  toolName: string,
  raw: Record<string, string>,
  projectRoot?: string
): Record<string, string> {
  const args: Record<string, string> = { ...raw };

  // Canonical path
  if (!args.path) {
    for (const key of PATH_ALIASES) {
      if (key === "path") continue;
      if (args[key]) {
        args.path = args[key];
        break;
      }
    }
  }

  // Canonical content
  if (!args.content) {
    for (const key of CONTENT_ALIASES) {
      if (key === "content") continue;
      if (args[key] !== undefined) {
        args.content = args[key];
        break;
      }
    }
  }

  // search/replace aliases
  if (!args.search_string && (args.search || args.old_string)) {
    args.search_string = args.search || args.old_string;
  }
  if (!args.replace_string && (args.replace || args.new_string)) {
    args.replace_string = args.replace || args.new_string;
  }

  // Relative path when possible — never silently clear mutate paths to ""
  if (args.path && projectRoot) {
    const originalPath = args.path;
    args.path = PathResolver.sanitizePathInput(args.path) || args.path;
    try {
      const abs = PathResolver.resolvePath(args.path, projectRoot);
      const rel = PathResolver.makeRelative(abs, projectRoot).replace(/\\/g, "/");
      if (!rel) {
        // Resolved to project root
        if (ROOT_PATH_OK.has(toolName)) {
          args.path = ".";
        } else {
          // Keep a marker so agent recovery can detect INVALID_ROOT_PATH;
          // never leave empty string for mutate tools.
          args.path = originalPath.trim() || ".";
          args.__invalid_root_path = "true";
        }
      } else {
        args.path = rel;
      }
    } catch {
      args.path = PathResolver.sanitizePathInput(args.path).replace(/\\/g, "/") ||
        args.path.replace(/\\/g, "/");
    }
  } else if (args.path) {
    args.path = PathResolver.sanitizePathInput(args.path).replace(/\\/g, "/") ||
      args.path.replace(/\\/g, "/");
  }

  // rename/move: normalize both sides
  if ((toolName === "rename_file" || toolName === "move_file") && projectRoot) {
    for (const key of ["old_path", "new_path", "from", "to"] as const) {
      if (args[key]) {
        const original = args[key];
        try {
          const abs = PathResolver.resolvePath(args[key], projectRoot);
          const rel = PathResolver.makeRelative(abs, projectRoot).replace(/\\/g, "/");
          args[key] = rel || original.replace(/\\/g, "/");
        } catch {
          args[key] = args[key].replace(/\\/g, "/");
        }
      }
    }
    if (!args.old_path && args.from) args.old_path = args.from;
    if (!args.new_path && args.to) args.new_path = args.to;
  }

  return args;
}

/** True when path is missing/blank after normalization. */
export function isEmptyToolPath(path: string | undefined | null): boolean {
  if (path == null) return true;
  const t = String(path).trim();
  return !t;
}
