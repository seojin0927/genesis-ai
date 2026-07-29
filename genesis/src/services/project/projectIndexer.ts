import { FileSystemService, FileNode } from "../filesystem/fileSystemService";

export interface SymbolInfo {
  name: string;
  type: "class" | "function" | "interface" | "export" | "import";
  filePath: string;
  line: number;
}

export class ProjectIndexer {
  private static symbolMap: Map<string, SymbolInfo[]> = new Map();
  private static fileHashes: Map<string, string> = new Map(); // Simple content length checking for change detection

  /**
   * Checks if a file exists in the current project index.
   */
  static hasFile(filePath: string): boolean {
    return this.fileHashes.has(filePath.replace(/\\/g, "/"));
  }

  /**
   * Recursively crawls the file tree and indexes code files
   */
  static async indexProject(tree: FileNode | null): Promise<void> {
    if (!tree) {
      this.symbolMap.clear();
      this.fileHashes.clear();
      return;
    }
    
    const codeFiles: string[] = [];
    this.collectCodeFiles(tree, codeFiles);
    
    // Phase 1.5: Orphan sweep - remove deleted files
    const currentCodeFilesSet = new Set(codeFiles);
    for (const filePath of this.fileHashes.keys()) {
      if (!currentCodeFilesSet.has(filePath)) {
        this.fileHashes.delete(filePath);
        this.removeFileSymbols(filePath);
      }
    }
    
    for (const filePath of codeFiles) {
      try {
        const content = await FileSystemService.readFile(filePath);
        // Stronger change detection: length + mid + end sample
        const mid = content.substring(
          Math.max(0, Math.floor(content.length / 2) - 50),
          Math.floor(content.length / 2) + 50
        );
        const currentHash = `${content.length}-${content.substring(0, 80)}-${mid}-${content.slice(-80)}`;
        const cachedHash = this.fileHashes.get(filePath);
        
        if (cachedHash !== currentHash) {
          this.fileHashes.set(filePath, currentHash);
          this.indexFile(filePath, content);
        }
      } catch (err) {
        console.warn("Failed to index file:", filePath, err);
      }
    }
  }

  private static collectCodeFiles(node: FileNode, accum: string[]): void {
    if (!node.is_dir) {
      const ext = node.path.split(".").pop()?.toLowerCase();
      if (ext && ["ts", "tsx", "js", "jsx", "rs", "py", "html", "css", "json"].includes(ext)) {
        accum.push(node.path);
      }
      return;
    }
    if (node.children) {
      for (const child of node.children) {
        this.collectCodeFiles(child, accum);
      }
    }
  }

  private static indexFile(filePath: string, content: string): void {
    // Clear old symbols for this file first
    this.removeFileSymbols(filePath);
    
    const lines = content.split("\n");
    
    // Regular expressions for indexing symbols
    const classRegex = /(?:class|struct)\s+([a-zA-Z0-9_]+)/g;
    const functionRegex = /(?:function|const|let)\s+([a-zA-Z0-9_]+)\s*(?:=|:=\s*function|\([^)]*\)\s*=>|\s*\()/g;
    const interfaceRegex = /(?:interface|type)\s+([a-zA-Z0-9_]+)/g;
    const exportRegex = /export\s+(?:default\s+)?(?:const|class|function|interface|let)\s+([a-zA-Z0-9_]+)/g;

    lines.forEach((line, idx) => {
      const lineNum = idx + 1;
      let match;

      // Extract exports
      while ((match = exportRegex.exec(line)) !== null) {
        this.addSymbol(match[1], { name: match[1], type: "export", filePath, line: lineNum });
      }
      
      // Extract classes
      while ((match = classRegex.exec(line)) !== null) {
        this.addSymbol(match[1], { name: match[1], type: "class", filePath, line: lineNum });
      }

      // Extract functions
      while ((match = functionRegex.exec(line)) !== null) {
        const name = match[1];
        if (!["const", "let", "var", "function"].includes(name)) {
          this.addSymbol(name, { name, type: "function", filePath, line: lineNum });
        }
      }

      // Extract interfaces
      while ((match = interfaceRegex.exec(line)) !== null) {
        this.addSymbol(match[1], { name: match[1], type: "interface", filePath, line: lineNum });
      }
    });
  }

  private static addSymbol(name: string, info: SymbolInfo): void {
    const key = name.toLowerCase();
    const existing = this.symbolMap.get(key) || [];
    // Avoid duplicates
    if (!existing.some(s => s.filePath === info.filePath && s.line === info.line && s.type === info.type)) {
      existing.push(info);
      this.symbolMap.set(key, existing);
    }
  }

  private static removeFileSymbols(filePath: string): void {
    for (const [key, symbols] of this.symbolMap.entries()) {
      const filtered = symbols.filter(s => s.filePath !== filePath);
      if (filtered.length === 0) {
        this.symbolMap.delete(key);
      } else {
        this.symbolMap.set(key, filtered);
      }
    }
  }

  /**
   * Returns list of symbols matching query keyword(s).
   * Multi-word queries score hits that match any meaningful token.
   */
  static searchSymbols(query: string): SymbolInfo[] {
    const queryLower = (query || "").toLowerCase().trim();
    if (!queryLower) return [];

    const tokens = [
      ...new Set(
        queryLower
          .split(/[\s,/|_.\-:+]+/)
          .map((t) => t.replace(/[^a-z0-9_]/g, ""))
          .filter((t) => t.length >= 2)
      ),
    ].slice(0, 8);
    if (!tokens.length) tokens.push(queryLower.slice(0, 40));

    const scored = new Map<string, { info: SymbolInfo; score: number }>();

    for (const [key, symbols] of this.symbolMap.entries()) {
      let tokenHits = 0;
      let bestTokScore = 0;
      for (const tok of tokens) {
        if (key.includes(tok) || tok.includes(key)) {
          tokenHits++;
          bestTokScore = Math.max(
            bestTokScore,
            key === tok ? 12 : key.startsWith(tok) ? 8 : 4
          );
        }
      }
      if (tokenHits === 0 && !(key.includes(queryLower) || queryLower.includes(key))) {
        continue;
      }
      for (const sym of symbols) {
        const pathL = sym.filePath.toLowerCase();
        const nameL = sym.name.toLowerCase();
        const pathBonus = tokens.some((t) => pathL.includes(t)) ? 5 : 0;
        const exactName = tokens.some((t) => nameL === t) ? 10 : 0;
        const typeBonus =
          sym.type === "export" || sym.type === "class" || sym.type === "interface"
            ? 2
            : 0;
        const score =
          bestTokScore +
          tokenHits * 3 +
          pathBonus +
          exactName +
          typeBonus +
          (nameL.includes(queryLower) ? 2 : 0);
        const dedupe = `${sym.filePath}::${sym.line}::${sym.type}::${sym.name}`;
        const prev = scored.get(dedupe);
        if (!prev || score > prev.score) {
          scored.set(dedupe, { info: sym, score });
        }
      }
    }

    return [...scored.values()]
      .sort((a, b) => b.score - a.score)
      .map((x) => x.info);
  }

  /** Unique file paths from symbol search, ranked. */
  static searchRelatedPaths(query: string, limit = 12): string[] {
    const hits = this.searchSymbols(query);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const h of hits) {
      const key = h.filePath.replace(/\\/g, "/");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(h.filePath);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Find files that mention a symbol or import relations
   */
  static getRelatedFiles(filePath: string): string[] {
    const related = new Set<string>();
    const fileName = filePath.split("/").pop()?.split(".").shift()?.toLowerCase();
    
    if (!fileName) return [];

    // Find any file referencing this file name in imports or containing its exported symbols
    for (const [_, symbols] of this.symbolMap.entries()) {
      for (const sym of symbols) {
        if (sym.filePath === filePath && sym.type === "export") {
          // Find references to this export name in other files
          const refs = this.symbolMap.get(sym.name.toLowerCase()) || [];
          for (const ref of refs) {
            if (ref.filePath !== filePath) {
              related.add(ref.filePath);
            }
          }
        }
      }
    }
    
    return Array.from(related);
  }
}
