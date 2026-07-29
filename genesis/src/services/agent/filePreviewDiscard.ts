import { PathResolver } from "../filesystem/pathResolver";

/** Normalize a path string for preview/discard key comparison. */
function normalizePreviewPath(path: string): string {
  return (path || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Collect every path variant that may have been used as a StreamComposer key
 * (absolute resolved, project-relative, and raw model argument).
 */
export function collectFilePreviewDiscardPaths(
  rawPath: string | undefined,
  projectRoot: string
): string[] {
  if (!rawPath) return [""];

  try {
    const resolved = PathResolver.resolvePath(rawPath, projectRoot).replace(/\\/g, "/");
    return [resolved];
  } catch {
    const n = normalizePreviewPath(rawPath);
    return n ? [n] : [];
  }
}

export type FileEditStreamDiscardFn = (
  path: string,
  content: string,
  isComplete: boolean,
  outcome: "discard"
) => void | Promise<void>;

/** Emit discard for all path variants so ghost diff cards are removed reliably. */
export async function discardFilePreview(
  rawPath: string | undefined,
  projectRoot: string,
  onFileEditStream: FileEditStreamDiscardFn
): Promise<void> {
  const keys = collectFilePreviewDiscardPaths(rawPath, projectRoot);
  await Promise.all(keys.map((path) => onFileEditStream(path, "", true, "discard")));
}

/** Best-effort path arg from a mutating tool call. */
export function mutationToolPathArg(
  args: Record<string, string>
): string | undefined {
  return (
    args.path ||
    args.TargetFile ||
    args.filepath ||
    args.new_path ||
    args.old_path ||
    undefined
  );
}
