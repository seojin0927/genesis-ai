import { ProjectManager } from "../project/projectManager";
import { ProjectIndexer } from "../project/projectIndexer";
import { Workspace } from "../project/workspace";
import { TerminalService } from "../terminal/terminal";
import { invoke } from "@tauri-apps/api/core";
import { FileNode, FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { extractCodeSignatures } from "./codeSignatures";
import {
  composeBudgetedPrompt,
  RunContextCache,
  type PromptSection,
} from "./promptBudget";

export interface ContextSnapshot {
  projectRoot: string;
  projectStructure: string;
  openFiles: string;
  activeFile: string;
  gitStatus: string;
  recentEdits: string;
  terminalLogs: string;
}

export class ContextBuilder {
  /**
   * Builds layered context: L0 structure, L1 targets+active, L2 related.
   * Same capacity for all model tiers (no SLM-only budget caps).
   */
  static async buildContext(
    query: string,
    options?: {
      targetFiles?: string[];
      tier?: "slm" | "full";
      budgetChars?: number;
      maxContextChars?: number;
      targetFileChars?: number;
      relatedFileChars?: number;
      maxRelatedFiles?: number;
      cache?: RunContextCache;
      /** Paths that must load as full file body (never signature-only). */
      fullBodyFiles?: string[];
    }
  ): Promise<Readonly<ContextSnapshot>> {
    const root = ProjectManager.getActiveRoot() || "";
    const targetFiles = options?.targetFiles || [];
    const fullBodyExtra = (options?.fullBodyFiles || []).map((p) =>
      p.replace(/\\/g, "/").toLowerCase()
    );
    const activeMax = options?.budgetChars ?? 12000;
    const relatedMax =
      options?.maxRelatedFiles ?? Math.max(8, targetFiles.length + 4);
    const relatedCharCap = options?.relatedFileChars ?? 2500;
    const targetCharCap = options?.targetFileChars ?? 48000;
    const maxContextChars = options?.maxContextChars ?? 96_000;
    const cache = options?.cache;
    const readFile = (path: string): Promise<string> =>
      cache
        ? cache.read(path, () => FileSystemService.readFile(path))
        : FileSystemService.readFile(path);
    
    // L0: Project Structure Summary
    const tree = ProjectManager.getFileTree();
    const structureSummary = this.generateStructureSummary(tree, 0);

    // L1: Open Files & Active editor
    const tabs = Workspace.getTabs();
    const openFilesInfo = tabs.map(t => {
      const relPath = root ? PathResolver.makeRelative(t.path, root) : t.path;
      return `- ${relPath} ${t.isDirty ? "(Unsaved changes)" : ""}`;
    }).join("\n") || "No files open";

    const activeTab = Workspace.getActiveTab();
    const cursor = Workspace.getCursorPosition();
    let activeFileInfo = "No active file selected";
    if (activeTab) {
      const content = activeTab.content.length > activeMax 
        ? activeTab.content.substring(0, activeMax) + "\n...[TRUNCATED]..." 
        : activeTab.content;
      const relActive = root
        ? PathResolver.makeRelative(activeTab.path, root).replace(/\\/g, "/")
        : activeTab.path.replace(/\\/g, "/");
      activeFileInfo = `Active File: ${relActive}\nCursor Position: Line ${cursor.line}, Column ${cursor.ch}\n\n=== Content ===\n${content}\n===============`;
    }

    const queryWords = query.toLowerCase().split(/\s+/)
      .map(w => w.replace(/(은|는|이|가|을|를|에|에서|로|으로|와|과|도|부터|까지|해줘|해|줘)$/, ""))
      .filter(w => w.length >= 2);
    const relevantPaths = new Set<string>();

    for (const tf of targetFiles) {
      try {
        relevantPaths.add(PathResolver.resolvePath(tf, root));
      } catch {
        relevantPaths.add(tf);
      }
    }

    await Promise.all([
      "package.json",
      "src/App.tsx",
      "src/App.jsx",
      "src/main.tsx",
      "src/main.jsx",
      "src/index.tsx",
      "App.tsx",
      "main.tsx",
    ].map(async (entry) => {
      try {
        const abs = PathResolver.resolvePath(entry, root);
        await readFile(abs);
        relevantPaths.add(abs);
      } catch {
        /* optional */
      }
    }));

    if (activeTab) {
      relevantPaths.add(activeTab.path);
      try {
        const localImports = this.extractLocalImports(activeTab.path, activeTab.content);
        for (const relImport of localImports) {
          const extensions = ["", ".tsx", ".ts", ".jsx", ".js", ".css", ".json"];
          for (const ext of extensions) {
            const possiblePath = relImport + ext;
            let absPath = possiblePath;
            try { absPath = PathResolver.resolvePath(possiblePath, root); } catch {}
            if (Workspace.getTab(absPath)) {
              relevantPaths.add(absPath);
              break;
            }
            try {
              await readFile(absPath);
              relevantPaths.add(absPath);
              break;
            } catch {}
          }
        }
      } catch (err) {
        console.warn("Failed to extract local imports dynamically", err);
      }
    }

    const recentEdits = Workspace.getRecentEdits();
    for (const edit of recentEdits.slice(-3)) {
      relevantPaths.add(edit.path.replace(/\\/g, '/'));
    }

    // Prefer latin / mapped tokens for symbol search (Korean alone rarely matches code)
    const mapped: string[] = [];
    if (/컴포넌트/.test(query)) mapped.push("component", "Component");
    if (/로그인/.test(query)) mapped.push("login", "Login", "auth");
    if (/세션/.test(query)) mapped.push("session", "Session");
    if (/버튼/.test(query)) mapped.push("button", "Button");
    if (/시뮬/.test(query)) mapped.push("simulator", "Simulator");
    const searchQueries = [
      ...mapped,
      ...queryWords.filter((w) => /[a-z0-9_]/i.test(w)).slice(0, 6),
      ...targetFiles.map((f) => f.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") || "").filter(Boolean),
    ];
    for (const q of searchQueries) {
      if (!q || q.length < 2) continue;
      const paths = ProjectIndexer.searchRelatedPaths(q, 8);
      for (const p of paths) {
        try {
          relevantPaths.add(PathResolver.resolvePath(p, root));
        } catch {
          relevantPaths.add(p);
        }
        const related = ProjectIndexer.getRelatedFiles(p);
        related.slice(0, 4).forEach((r) => {
          try {
            relevantPaths.add(PathResolver.resolvePath(r, root));
          } catch {
            relevantPaths.add(r);
          }
        });
      }
      const symbols = ProjectIndexer.searchSymbols(q).slice(0, 10);
      for (const sym of symbols) {
        try {
          relevantPaths.add(PathResolver.resolvePath(sym.filePath, root));
        } catch {
          relevantPaths.add(sym.filePath);
        }
      }
    }

    // Style Anchors: If query looks like a UI component, inject an existing component for density
    if (/(컴포넌트|ui|component|버튼|모달|페이지|화면|card|button|modal)/i.test(query)) {
      try {
        const comps = await FileSystemService.searchFiles(root, "src/components");
        const tsxComps = comps.filter(f => f.endsWith(".tsx") || f.endsWith(".jsx")).slice(0, 2);
        for (const c of tsxComps) {
          try {
            relevantPaths.add(PathResolver.resolvePath(c, root));
            // Force full body load for anchors to prevent thin implementations
            fullBodyExtra.push(c);
          } catch {}
        }
      } catch {}
    }

    // L2: related files — SLM: up to 2 signatures; full: up to 8
    let relevantFilesSummary = "";
    const targetSet = new Set(
      targetFiles.map((p) => {
        try { return PathResolver.resolvePath(p, root).replace(/\\/g, "/").toLowerCase(); }
        catch { return p.replace(/\\/g, "/").toLowerCase(); }
      })
    );
    for (const fb of fullBodyExtra) {
      try {
        targetSet.add(
          PathResolver.resolvePath(fb, root).replace(/\\/g, "/").toLowerCase()
        );
      } catch {
        targetSet.add(fb);
      }
    }
    // Prefer loading targets first so entry/wire files are not dropped by relatedMax
    const pathsToLoad = [
      ...targetFiles.map((p) => {
        try {
          return PathResolver.resolvePath(p, root);
        } catch {
          return p;
        }
      }),
      ...Array.from(relevantPaths),
    ]
      .filter((p, i, arr) => {
        const key = p.replace(/\\/g, "/").toLowerCase();
        return arr.findIndex((x) => x.replace(/\\/g, "/").toLowerCase() === key) === i;
      })
      .filter((p) => (activeTab ? p !== activeTab.path : true))
      .slice(0, relatedMax);
    
    const loadedSections = await Promise.all(
      pathsToLoad.map(async (p): Promise<PromptSection | null> => {
        try {
        const safePath = PathResolver.resolvePath(p, root);
        const tab = Workspace.getTab(safePath);
        const content = tab ? tab.content : await readFile(safePath);
        const isTarget = targetSet.has(safePath.replace(/\\/g, "/").toLowerCase());
        const isEntry =
          /(^|\/)(main|index|App)\.(tsx?|jsx?)$/i.test(
            (root
              ? PathResolver.makeRelative(safePath, root)
              : safePath
            ).replace(/\\/g, "/")
          );
        const MAX_CHARS = isTarget || isEntry ? targetCharCap : relatedCharCap;
        let body = content;
        if (!isTarget && !isEntry) {
          // Non-target: signature skeleton
          body = extractCodeSignatures(content, 40);
          if (body.length > MAX_CHARS) {
            body = body.substring(0, MAX_CHARS) + "\n...[signatures truncated]...";
          }
        } else if (content.length > MAX_CHARS) {
          body = content.substring(0, MAX_CHARS) + "\n...[TRUNCATED DUE TO SIZE]...";
        }
        const relP = root
          ? PathResolver.makeRelative(safePath, root).replace(/\\/g, "/")
          : p;
          return {
            id: relP,
            content: `File: ${relP}\n=== Content ===\n${body}\n===============`,
            priority: isTarget ? 100 : isEntry ? 90 : 30,
            minimumTokens: isTarget || isEntry ? 200 : 0,
          };
        } catch {
          return null;
        }
      })
    );
    const fileBudget = Math.max(
      4_000,
      maxContextChars - structureSummary.length - activeFileInfo.length
    );
    relevantFilesSummary = composeBudgetedPrompt(
      loadedSections.filter((section): section is PromptSection => section !== null),
      fileBudget
    ).text;

    let gitSummary = "No git repository found";
    if (root) {
      try {
        const gitOut = await invoke<string>("git_status", { projectRoot: root });
        gitSummary = gitOut.trim() || "Clean (no changes)";
      } catch {}
    }

    const edits = Workspace.getRecentEdits();
    const recentEditsSummary = edits
      .slice(-5)
      .map(e => `- Modified ${e.path} (${new Date(e.timestamp).toLocaleTimeString()})`)
      .join("\n") || "No recent edits in session";

    const termLogs = TerminalService.getLogs();
    const terminalLogsSummary = termLogs
      .slice(-3)
      .map(l => `Command: ${l.command}\nCwd: ${l.cwd}\nResult: ${l.error ? "Failed" : "Success"}\nOutput: ${l.output.substring(0, 300)}...`)
      .join("\n\n") || "No terminal commands executed yet";

    return Object.freeze({
      projectRoot: root,
      projectStructure: structureSummary,
      openFiles: openFilesInfo + (relevantFilesSummary ? `\n\n### Relevant Files Content\n${relevantFilesSummary}` : ""),
      activeFile: activeFileInfo,
      gitStatus: gitSummary,
      recentEdits: recentEditsSummary,
      terminalLogs: terminalLogsSummary
    });
  }

  private static generateStructureSummary(node: FileNode | null, depth: number): string {
    if (!node) return "Empty workspace";
    if (depth > 5) return ""; // Deeper tree for Cursor-like awareness

    const ignoredDirs = ["node_modules", ".git", "dist", "build", ".next", ".svelte-kit", "target"];
    if (node.is_dir && ignoredDirs.includes(node.name)) {
      return "  ".repeat(depth) + `📁 ${node.name}/ (ignored)\n`;
    }

    let summary = "  ".repeat(depth) + (node.is_dir ? `📁 ${node.name}/` : `📄 ${node.name}`) + "\n";
    
    if (node.is_dir && node.children) {
      for (const child of node.children) {
        summary += this.generateStructureSummary(child, depth + 1);
      }
    }
    
    return summary;
  }

  private static extractLocalImports(filePath: string, content: string): string[] {
    const importRegex = /from\s+['"](\.\.?\/[^'"]+|@[^'"]+)['"]/g;
    const requireRegex = /require\s*\(\s*['"](\.\.?\/[^'"]+|@[^'"]+)['"]\s*\)/g;
    const paths: string[] = [];
    
    const normalizedPath = filePath.replace(/\\/g, "/");
    const dirIndex = normalizedPath.lastIndexOf("/");
    const baseDir = dirIndex !== -1 ? normalizedPath.substring(0, dirIndex) : "";
    const projectRoot = ProjectManager.getActiveRoot() ? ProjectManager.getActiveRoot()!.replace(/\\/g, "/") : "";

    const addResolvedPath = (relPath: string) => {
      let combined = "";
      if (relPath.startsWith("@/")) {
        combined = projectRoot ? `${projectRoot}/src/${relPath.substring(2)}` : `src/${relPath.substring(2)}`;
      } else if (relPath.startsWith("@src/")) {
        combined = projectRoot ? `${projectRoot}/src/${relPath.substring(5)}` : `src/${relPath.substring(5)}`;
      } else if (relPath.startsWith("@")) {
        // Ignore generic scoped npm packages
        return;
      } else {
        combined = baseDir ? `${baseDir}/${relPath}` : relPath;
      }
      combined = this.normalizePathSegments(combined);
      paths.push(combined);
    };

    let match;
    while ((match = importRegex.exec(content)) !== null) {
      addResolvedPath(match[1]);
    }
    while ((match = requireRegex.exec(content)) !== null) {
      addResolvedPath(match[1]);
    }

    return paths;
  }

  private static normalizePathSegments(path: string): string {
    const parts = path.split("/");
    const stack: string[] = [];
    for (const part of parts) {
      if (part === "." || part === "") {
        continue;
      }
      if (part === "..") {
        stack.pop();
      } else {
        stack.push(part);
      }
    }
    return stack.join("/");
  }
}
