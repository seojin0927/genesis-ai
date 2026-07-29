const FORBIDDEN_CHARS = /[<>:"|?*]/;

function isWindowsPlatform(): boolean {
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent.toLowerCase();
    const platform = navigator.platform.toLowerCase();
    return ua.includes("win") || platform.includes("win");
  }

  return false;
}

function stripWrappingQuotes(value: any): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/^['"`\s]+|['"`\s]+$/g, "");
}

function toForwardSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

/** Strip Windows extended-length / verbatim prefixes for stable comparisons. */
function stripExtendedPrefix(path: string): string {
  // \\?\C:\... or //?/C:/...
  if (/^\/\/\?\//i.test(path) || /^\\\\\?\\/i.test(path.replace(/\//g, "\\"))) {
    let s = path.replace(/\\/g, "/");
    if (s.toLowerCase().startsWith("//?/")) {
      s = s.slice(4);
    }
    if (s.toUpperCase().startsWith("UNC/")) {
      return `//${s.slice(4)}`;
    }
    return s;
  }
  // Already forward-slash form of \\?\
  if (path.toLowerCase().startsWith("//?/")) {
    const rest = path.slice(4);
    if (rest.toUpperCase().startsWith("UNC/")) return `//${rest.slice(4)}`;
    return rest;
  }
  return path;
}

function canonicalizePath(path: string): string {
  let drivePrefix = "";
  let rest = stripExtendedPrefix(path);

  const driveMatch = rest.match(/^([a-zA-Z]:)(\/.*)?$/);
  if (driveMatch) {
    // [EC-12] Ensure drive letter is always uppercase for consistency in keys
    drivePrefix = driveMatch[1].toUpperCase();
    rest = driveMatch[2] || "";
  } else if (rest.startsWith("//")) {
    // UNC //server/share/...
    const uncParts = rest.split("/");
    // ["", "", server, share, ...]
    drivePrefix = `//${uncParts[2] || ""}`;
    rest = uncParts.length > 3 ? `/${uncParts.slice(3).join("/")}` : "";
  } else if (rest.startsWith("/")) {
    drivePrefix = "/";
    rest = rest.slice(1);
  }

  const segments = rest.split("/").filter((segment) => segment.length > 0);
  const stack: string[] = [];

  for (const segment of segments) {
    if (segment === ".") {
      continue;
    }

    if (segment === "..") {
      if (stack.length > 0) {
        stack.pop();
      }
      continue;
    }

    stack.push(segment);
  }

  const joined = stack.join("/");

  if (drivePrefix === "/") {
    return joined ? `/${joined}` : "/";
  }

  if (drivePrefix.startsWith("//")) {
    return joined ? `${drivePrefix}/${joined}` : drivePrefix;
  }

  if (drivePrefix) {
    return joined ? `${drivePrefix}/${joined}` : drivePrefix;
  }

  return joined;
}

function assertInsideProjectRoot(resolvedPath: string, projectRoot: string): void {
  const rootCanon = canonicalizePath(toForwardSlashes(projectRoot)).toLowerCase();
  const pathCanon = canonicalizePath(toForwardSlashes(resolvedPath)).toLowerCase();

  if (pathCanon === rootCanon) return;

  // Boundary-safe: require root + "/" so "C:/proj" does not match "C:/project/..."
  const rootWithSep = rootCanon.endsWith("/") ? rootCanon : `${rootCanon}/`;
  if (!pathCanon.startsWith(rootWithSep)) {
    throw new Error(
      `보안 오류: 프로젝트 루트 폴더(${projectRoot})를 벗어난 경로는 허용되지 않습니다. (요청: ${resolvedPath})`
    );
  }
}

function assertNoForbiddenCharacters(resolvedPath: string): void {
  let pathToCheck = resolvedPath;

  if (pathToCheck.match(/^[a-zA-Z]:/)) {
    pathToCheck = pathToCheck.substring(2);
  }

  if (FORBIDDEN_CHARS.test(pathToCheck)) {
    throw new Error(
      `유효하지 않은 경로 오류 (os error 123): 경로명에 사용할 수 없는 특수문자(<, >, :, ", |, ?, *)가 포함되어 있습니다. (요청: ${resolvedPath})`
    );
  }
}

/**
 * Strip Windows-forbidden characters that SLMs often leak from XML tool markup
 * into path args (e.g. path="<src/App.tsx>" or trailing </arg>).
 * Preserves drive-letter colon (C:).
 */
function sanitizePathInput(raw: string): string {
  let s = stripWrappingQuotes(raw);
  if (!s) return s;
  // Strip XML-ish wrappers SLMs paste into path fields
  s = s
    .replace(/^<\/?(?:path|arg|TargetFile|filepath)[^>]*>/i, "")
    .replace(/<\/(?:path|arg|TargetFile|filepath)>$/i, "")
    .replace(/^<|>$/g, "")
    .trim();
  s = stripWrappingQuotes(s);

  const isWindows = isWindowsPlatform();
  const driveMatch = s.match(/^([a-zA-Z]:)([\\/].*)$/);
  if (driveMatch) {
    const drive = driveMatch[1];
    const rest = driveMatch[2].replace(/[<>"|?*]/g, "");
    return drive + rest;
  }
  // Relative / POSIX: strip all forbidden incl. colon
  s = s.replace(/[<>:"|?*]/g, "");
  // Collapse accidental empty segments from stripping
  s = s.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (isWindows && s.startsWith("/")) {
    s = s.replace(/^\/+/, "");
  }
  return s;
}

function toPlatformSeparators(path: string, isWindows: boolean): string {
  return isWindows ? path.replace(/\//g, "\\") : path.replace(/\\/g, "/");
}

/**
 * Decide whether a model/user path should be treated as OS-absolute.
 *
 * Critical Windows nuance: local LLMs often emit POSIX-style paths like
 * `/src/App.tsx` or `/index.html`. On Windows those are NOT filesystem
 * absolute paths — they are project-relative. Treating them as absolute
 * previously made PathResolver resolve to `/src/...` and fail the sandbox
 * check against `C:/.../project`, aborting greenfield implementations.
 */
function classifyPath(
  normalizedPath: string,
  normalizedRoot: string,
  isWindows: boolean
): { absolute: boolean; path: string } {
  let path = stripExtendedPrefix(normalizedPath);

  // UNC
  if (path.startsWith("//")) {
    return { absolute: true, path };
  }

  // Drive-letter absolute (C:/..., c:\...)
  if (/^[a-zA-Z]:/.test(path)) {
    return { absolute: true, path };
  }

  // Already contains the project root as a prefix (absolute paste from UI)
  const rootLower = normalizedRoot.toLowerCase();
  const pathLower = path.toLowerCase();
  if (rootLower && (pathLower === rootLower || pathLower.startsWith(rootLower + "/"))) {
    return { absolute: true, path };
  }

  // POSIX absolute
  if (path.startsWith("/")) {
    if (isWindows) {
      // Strip leading slashes and treat as project-relative
      path = path.replace(/^\/+/, "");
      return { absolute: false, path };
    }
    return { absolute: true, path };
  }

  return { absolute: false, path };
}

export class PathResolver {
  /** Public wrapper — strip SLM/XML junk from path args before resolve. */
  static sanitizePathInput(raw: string): string {
    return sanitizePathInput(raw);
  }

  /**
   * Resolves a user/model provided path against the project root with
   * quote stripping, canonicalization, sandboxing, and OS normalization.
   */
  static resolvePath(targetPath: string, projectRoot: string): string {
    const isWindows = isWindowsPlatform();
    const cleanedPath = sanitizePathInput(targetPath);

    if (!cleanedPath) {
      throw new Error("경로가 비어 있습니다.");
    }

    if (!projectRoot || !String(projectRoot).trim()) {
      throw new Error(
        "프로젝트 폴더가 열려있지 않습니다. 먼저 Open Folder로 작업 폴더를 선택하세요."
      );
    }

    const normalizedRoot = canonicalizePath(
      toForwardSlashes(projectRoot).replace(/\/+$/, "")
    );
    const { absolute, path: classified } = classifyPath(
      toForwardSlashes(cleanedPath),
      normalizedRoot,
      isWindows
    );

    let resolvedPath = "";
    if (absolute) {
      resolvedPath = classified;
    } else {
      // Treat relative paths (src/..., ./src/..., leftover ../) relative to root.
      const relativePart = classified.replace(/^(\.\/)+/, "");
      if (!relativePart || relativePart === "." ) {
        resolvedPath = normalizedRoot;
      } else {
        resolvedPath = `${normalizedRoot}/${relativePart}`;
      }
    }

    resolvedPath = canonicalizePath(resolvedPath.replace(/\/+/g, "/"));

    // assertInsideProjectRoot is the true security boundary — it rejects any path that escapes the root.
    assertInsideProjectRoot(resolvedPath, normalizedRoot);
    assertNoForbiddenCharacters(resolvedPath);

    return toPlatformSeparators(resolvedPath, isWindows);
  }

  static makeRelative(absolutePath: string, projectRoot: string): string {
    const cleanAbs = canonicalizePath(toForwardSlashes(absolutePath));
    const cleanRoot = canonicalizePath(
      toForwardSlashes(projectRoot).replace(/\/+$/, "")
    );

    if (cleanAbs.toLowerCase() === cleanRoot.toLowerCase()) {
      return "";
    }

    if (cleanAbs.toLowerCase().startsWith(cleanRoot.toLowerCase() + "/")) {
      return cleanAbs.substring(cleanRoot.length).replace(/^\/+/, "");
    }

    return absolutePath;
  }

  /**
   * Like makeRelative, but returns "." when the path is the project root.
   * Prefer for list/search tools — do NOT use for mutate (writing to root).
   */
  static makeRelativeOrDot(absolutePath: string, projectRoot: string): string {
    const rel = this.makeRelative(absolutePath, projectRoot);
    return rel || ".";
  }

  /** True when the path is inside the project root (does not throw). */
  static isInsideProject(targetPath: string, projectRoot: string): boolean {
    try {
      PathResolver.resolvePath(targetPath, projectRoot);
      return true;
    } catch {
      return false;
    }
  }
}
