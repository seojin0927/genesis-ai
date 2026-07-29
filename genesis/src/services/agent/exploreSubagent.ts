import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { ProjectIndexer } from "../project/projectIndexer";
import { ProjectManager } from "../project/projectManager";
import { ToolExecutor } from "./toolExecutor";
import { extractCodeSignatures } from "./codeSignatures";

const ENTRY_CANDIDATES = [
  "src/App.tsx",
  "src/App.jsx",
  "src/main.tsx",
  "src/main.jsx",
  "src/index.tsx",
  "main.py",
  "src/main.rs",
  "src/lib.rs",
];

/**
 * Lightweight explore-only sub-loop: gathers repo facts for the parent agent
 * without mutating files. Bounded to a few tool hops.
 */
export class ExploreSubagent {
  /** Latin + mapped Korean tokens usable for symbol/path relevance. */
  static queryTokens(query: string): string[] {
    const map: Record<string, string> = {
      컴포넌트: "component",
      로그인: "login",
      세션: "session",
      버튼: "button",
      시뮬: "simulator",
      시뮬레이터: "simulator",
      페이지: "page",
      화면: "screen",
      스타일: "style",
    };
    const out: string[] = [];
    for (const [ko, en] of Object.entries(map)) {
      if (query.includes(ko)) out.push(en);
    }
    for (const m of query.matchAll(/[A-Za-z][A-Za-z0-9_]{2,}/g)) {
      out.push(m[0].toLowerCase());
    }
    for (const m of query.matchAll(
      /[\w./\\-]+\.(?:tsx?|jsx?|py|rs|css)/gi
    )) {
      const stem = m[0].split(/[/\\]/).pop()?.replace(/\.[^.]+$/, "") || "";
      if (stem.length >= 2) out.push(stem.toLowerCase());
    }
    return [...new Set(out)].slice(0, 10);
  }

  static pathRelevant(path: string, tokens: string[]): boolean {
    if (!tokens.length) return false;
    const p = path.replace(/\\/g, "/").toLowerCase();
    return tokens.some((t) => p.includes(t));
  }

  static async gather(
    query: string,
    projectRoot: string,
    options?: { maxHits?: number }
  ): Promise<{ report: string; requiredReads: string[] }> {
    const maxHits = options?.maxHits ?? 12;
    const parts: string[] = ["## Explore Subagent Report"];
    const requiredReads: string[] = [];
    const tokens = this.queryTokens(query);
    const pushRead = (rel: string, force = false) => {
      const r = rel.replace(/\\/g, "/");
      if (!r || requiredReads.includes(r)) return;
      if (force || this.pathRelevant(r, tokens)) requiredReads.push(r);
    };

    try {
      const tree = ProjectManager.getFileTree();
      if (tree) await ProjectIndexer.indexProject(tree);
      const searchKeys = tokens.length
        ? tokens
        : [query.slice(0, 40)].filter((q) => q.trim().length >= 2);
      const symbols = searchKeys
        .flatMap((k) => ProjectIndexer.searchSymbols(k).slice(0, 8))
        .slice(0, maxHits);
      if (symbols.length) {
        parts.push("### Symbols");
        for (const s of symbols) {
          const rel = PathResolver.makeRelative(s.filePath, projectRoot).replace(
            /\\/g,
            "/"
          );
          parts.push(`- ${s.type} ${s.name} @ ${rel}:${s.line}`);
          pushRead(rel);
        }
      }
    } catch (err) {
      parts.push(`(symbol index skipped: ${err})`);
    }

    try {
      const fileHits: string[] = [];
      for (const tok of tokens.slice(0, 4)) {
        const found = await FileSystemService.searchFiles(projectRoot, tok);
        for (const f of found.slice(0, 5)) {
          const rel = PathResolver.makeRelative(f, projectRoot).replace(
            /\\/g,
            "/"
          );
          if (!fileHits.includes(rel)) fileHits.push(rel);
        }
      }
      if (fileHits.length) {
        parts.push("### Filename hits");
        parts.push(...fileHits.slice(0, maxHits).map((f) => `- ${f}`));
        for (const f of fileHits.slice(0, 6)) pushRead(f);
      }
    } catch {
      /* optional */
    }

    try {
      if (query.match(/컴포넌트|ui|component|버튼|모달/i)) {
        const comps = await FileSystemService.searchFiles(projectRoot, "src/components");
        const tsxComps = comps.filter(f => f.endsWith(".tsx") || f.endsWith(".jsx")).slice(0, 2);
        if (tsxComps.length) {
          parts.push("### Style Anchors (Existing Components)");
          for (const c of tsxComps) {
            const rel = PathResolver.makeRelative(c, projectRoot).replace(/\\/g, "/");
            parts.push(`- ${rel}`);
            pushRead(rel, true);
          }
        }
      }
    } catch {
      /* optional */
    }

    try {
      const entrySigs: string[] = [];
      for (const entry of ENTRY_CANDIDATES) {
        try {
          const abs = PathResolver.resolvePath(entry, projectRoot);
          const body = await FileSystemService.readFile(abs);
          const sig = extractCodeSignatures(body, 40).slice(0, 1200);
          entrySigs.push(`#### ${entry}\n${sig}`);
          pushRead(entry, true);
          const importRe =
            /from\s+['"](\.[^'"]+)['"]|import\s+['"](\.[^'"]+)['"]/g;
          let m: RegExpExecArray | null;
          const entryDir = entry.includes("/")
            ? entry.slice(0, entry.lastIndexOf("/"))
            : ".";
          while ((m = importRe.exec(body)) !== null) {
            const relImp = (m[1] || m[2] || "").replace(/^\.\//, "");
            const candidate = `${entryDir}/${relImp}`.replace(/\/+/g, "/");
            for (const ext of ["", ".tsx", ".ts", ".jsx", ".js"]) {
              try {
                const hop = PathResolver.resolvePath(
                  candidate + ext,
                  projectRoot
                );
                await FileSystemService.readFile(hop);
                const hopRel = PathResolver.makeRelative(
                  hop,
                  projectRoot
                ).replace(/\\/g, "/");
                // Do NOT force-push unrelated features (e.g. 3d_simulator)
                pushRead(hopRel, false);
                break;
              } catch {
                /* try next ext */
              }
            }
          }
          break;
        } catch {
          /* try next entry */
        }
      }
      if (entrySigs.length) {
        parts.push("### Entry signatures");
        parts.push(...entrySigs);
      }
    } catch {
      /* optional */
    }

    try {
      const token = tokens[0];
      if (token && token.length >= 3) {
        const grep = await ToolExecutor.execute(
          "grep_search",
          { query: token, head_limit: "15", compact: "true" },
          projectRoot
        );
        if (
          grep.success &&
          grep.output &&
          !/No (text )?lines match|No matches/i.test(grep.output)
        ) {
          parts.push("### Grep (compact)");
          parts.push(grep.output.slice(0, 3500));
        }
      }
    } catch {
      /* optional */
    }

    try {
      const list = await ToolExecutor.execute(
        "list_directory",
        { path: "." },
        projectRoot
      );
      if (list.success && list.output) {
        parts.push("### Project root listing");
        parts.push(list.output.slice(0, 1500));
      }
    } catch {
      /* optional */
    }

    if (requiredReads.length) {
      parts.push("### REQUIRED_READS");
      parts.push(
        "Before editing, call read_file on these when relevant:\n" +
          requiredReads
            .slice(0, 8)
            .map((p) => `- ${p}`)
            .join("\n")
      );
    }

    if (parts.length <= 1) {
      parts.push("(no explore signals — proceed to create files)");
    }
    return {
      report: parts.join("\n"),
      requiredReads: requiredReads.slice(0, 8),
    };
  }
}
