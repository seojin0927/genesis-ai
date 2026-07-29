export interface PatchHunk {
  searchContent: string;
  replaceContent: string;
}

export class PatchEngine {
  /**
   * Parses XML-like search/replace blocks from the LLM code response
   * Looks for standard block structures:
   * <<<<<<< SEARCH
   * old code
   * =======
   * new code
   * >>>>>>> REPLACE
   */
  static parsePatches(llmOutput: string): PatchHunk[] {
    const hunks: PatchHunk[] = [];
    const blockRegex = /<<<<<<< SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>> REPLACE/g;
    
    let match;
    while ((match = blockRegex.exec(llmOutput)) !== null) {
      hunks.push({
        searchContent: match[1],
        replaceContent: match[2],
      });
    }
    
    return hunks;
  }

  /**
   * Count exact/normalized occurrences of search in content (LF-normalized).
   */
  static countOccurrences(content: string, searchStr: string): number {
    const normContent = content.replace(/\r\n|\r/g, "\n");
    const normSearch = searchStr.replace(/\r\n|\r/g, "\n");
    if (!normSearch) return 0;
    let count = 0;
    let idx = 0;
    while ((idx = normContent.indexOf(normSearch, idx)) !== -1) {
      count++;
      idx += Math.max(normSearch.length, 1);
    }
    return count;
  }

  /**
   * Surgical replacement of SEARCH blocks in original file content.
   * Fails if a SEARCH block matches more than once unless replaceAll is true.
   */
  static applyPatches(
    originalContent: string,
    patches: PatchHunk[],
    options?: { replaceAll?: boolean }
  ): string {
    // [EC-04] Patch Atomicity:
    // This function acts on a local `result` string and throws an error if ANY hunk fails.
    let result = originalContent;
    const replaceAll = options?.replaceAll === true;

    for (const patch of patches) {
      const searchStr = patch.searchContent.trim();
      const replaceStr = patch.replaceContent;
      const occurrences = this.countOccurrences(result, searchStr);

      if (occurrences > 1 && !replaceAll) {
        throw new Error(
          `검색 블록이 ${occurrences}곳에서 매칭됩니다. 유일한 컨텍스트로 SEARCH를 넓히거나 replace_all=true를 사용하세요:\n"${searchStr.substring(0, 100)}..."`
        );
      }

      if (result.includes(searchStr)) {
        result = replaceAll
          ? result.split(searchStr).join(replaceStr)
          : result.replace(searchStr, replaceStr);
      } else {
        // Fallback: Try line-by-line whitespace-insensitive match if direct replacement failed
        const searchLines = searchStr.split("\n").map((l) => l.trim()).filter(Boolean);
        if (searchLines.length === 0) continue;

        const originalLines = result.split("\n");
        const foundIdxs: number[] = [];

        for (let i = 0; i <= originalLines.length - searchLines.length; i++) {
          let matches = true;
          for (let j = 0; j < searchLines.length; j++) {
            if (originalLines[i + j].trim() !== searchLines[j]) {
              matches = false;
              break;
            }
          }
          if (matches) foundIdxs.push(i);
        }

        if (foundIdxs.length > 1 && !replaceAll) {
          throw new Error(
            `공백 무시 매칭이 ${foundIdxs.length}곳에서 성공했습니다. SEARCH를 더 구체적으로 작성하세요.`
          );
        }
        if (foundIdxs.length === 0) {
          // Adjacent context hint for the model (Cursor-like recovery)
          const needle = searchLines[0] || searchStr.slice(0, 40);
          let hintBlock = "";
          for (let i = 0; i < originalLines.length; i++) {
            if (originalLines[i].includes(needle.slice(0, 24))) {
              const from = Math.max(0, i - 2);
              const to = Math.min(originalLines.length, i + 3);
              hintBlock = originalLines
                .slice(from, to)
                .map((l, idx) => `${from + idx + 1}| ${l}`)
                .join("\n");
              break;
            }
          }
          throw new Error(
            `검색 블록 매칭 실패. 변경하려는 원본 코드가 파일 내에 존재하지 않거나 달라졌습니다:\n` +
              `"${searchStr.substring(0, 100)}..."\n` +
              (hintBlock
                ? `--- nearby lines ---\n${hintBlock}\n`
                : "") +
              `[ACTION] Call read_file on this path, then retry replace_lines/patch_file with exact current text.`
          );
        }

        // Apply from last index to first so indices stay valid when replaceAll
        for (const foundIdx of [...foundIdxs].reverse()) {
          const originalWS = originalLines[foundIdx].match(/^\s*/)?.[0] || "";
          let indentedReplace = replaceStr;
          if (originalWS) {
            const minIndentMatch = replaceStr.match(/^[ \t]*(?=\S)/gm);
            const minIndent = minIndentMatch
              ? Math.min(...minIndentMatch.map((m) => m.length))
              : 0;
            indentedReplace = replaceStr
              .split("\n")
              .map((line) =>
                line.trim() === "" ? "" : originalWS + line.substring(minIndent)
              )
              .join("\n");
          }
          originalLines.splice(foundIdx, searchLines.length, indentedReplace);
        }
        result = originalLines.join("\n");
      }
    }

    return result;
  }

  /**
   * Performs line-ending-insensitive and whitespace-flexible replace for single edits.
   * Throws if search matches more than once unless replaceAll is true.
   */
  static robustReplace(
    content: string,
    searchStr: string,
    replaceStr: string,
    options?: { replaceAll?: boolean }
  ): string {
    // Normalize all line endings to LF to avoid CRLF mismatch on Windows
    const normContent = content.replace(/\r\n|\r/g, "\n");
    const normSearch = searchStr.replace(/\r\n|\r/g, "\n");
    const normReplace = replaceStr.replace(/\r\n|\r/g, "\n");
    const replaceAll = options?.replaceAll === true;

    if (!normSearch.trim()) {
      throw new Error(
        "수정 실패: search_string이 비어 있습니다. 정확한 검색 텍스트를 제공하십시오."
      );
    }

    const hasCrlf = content.includes("\r\n");
    const exactCount = this.countOccurrences(normContent, normSearch);
    if (exactCount > 1 && !replaceAll) {
      throw new Error(
        `수정 실패: search_string이 ${exactCount}곳에서 매칭됩니다. 유일한 블록으로 좁히거나 replace_all=true를 쓰세요.`
      );
    }

    if (normContent.includes(normSearch)) {
      const replaced = replaceAll
        ? normContent.split(normSearch).join(normReplace)
        : normContent.replace(normSearch, normReplace);
      return hasCrlf ? replaced.replace(/\n/g, "\r\n") : replaced;
    }

    // Fallback: line-by-line matching ignoring line-endings and trimming lines
    const searchLines = normSearch.split("\n").map(l => l.trim()).filter(Boolean);
    if (searchLines.length === 0) {
      throw new Error(
        "수정 실패: search_string이 비어 있습니다. 정확한 검색 텍스트를 제공하십시오."
      );
    }

    const contentLines = normContent.split("\n");
    const foundIdxs: number[] = [];

    for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
      let matches = true;
      for (let j = 0; j < searchLines.length; j++) {
        if (contentLines[i + j].trim() !== searchLines[j]) {
          matches = false;
          break;
        }
      }
      if (matches) foundIdxs.push(i);
    }

    if (foundIdxs.length === 0) {
      throw new Error(
        `수정 실패: 파일 내에서 해당 검색 텍스트(search_string)를 찾을 수 없습니다:\n"${searchStr.substring(0, 100)}..."`
      );
    }
    if (foundIdxs.length > 1 && !replaceAll) {
      throw new Error(
        `수정 실패: 공백 무시 매칭이 ${foundIdxs.length}곳에서 성공했습니다. SEARCH를 더 구체적으로 쓰거나 replace_all=true를 사용하세요.`
      );
    }

    for (const foundIdx of [...foundIdxs].reverse()) {
      const originalWS = contentLines[foundIdx].match(/^\s*/)?.[0] || "";
      let indentedReplace = normReplace;
      if (originalWS) {
        const minIndentMatch = normReplace.match(/^[ \t]*(?=\S)/gm);
        const minIndent = minIndentMatch
          ? Math.min(...minIndentMatch.map((m) => m.length))
          : 0;
        indentedReplace = normReplace
          .split("\n")
          .map((line) =>
            line.trim() === "" ? "" : originalWS + line.substring(minIndent)
          )
          .join("\n");
      }
      contentLines.splice(foundIdx, searchLines.length, indentedReplace);
    }
    const replaced = contentLines.join("\n");
    return hasCrlf ? replaced.replace(/\n/g, "\r\n") : replaced;
  }

  /**
   * Compact unified-diff style preview for dry-run / agent hints.
   * Not a full GNU diff — enough to show SEARCH→REPLACE impact.
   */
  static unifiedDiffHint(
    originalContent: string,
    patchedContent: string,
    pathLabel = "file"
  ): string {
    const a = originalContent.replace(/\r\n|\r/g, "\n").split("\n");
    const b = patchedContent.replace(/\r\n|\r/g, "\n").split("\n");
    const lines: string[] = [`--- a/${pathLabel}`, `+++ b/${pathLabel}`];
    const maxScan = Math.max(a.length, b.length);
    let hunkStart = -1;
    const flush = (start: number, end: number) => {
      if (start < 0) return;
      const aSlice = a.slice(start, Math.min(end, a.length));
      const bSlice = b.slice(start, Math.min(end, b.length));
      lines.push(`@@ -${start + 1},${aSlice.length} +${start + 1},${bSlice.length} @@`);
      for (const l of aSlice) lines.push(`-${l}`);
      for (const l of bSlice) lines.push(`+${l}`);
    };

    let i = 0;
    while (i < maxScan) {
      const al = i < a.length ? a[i] : undefined;
      const bl = i < b.length ? b[i] : undefined;
      if (al !== bl) {
        if (hunkStart < 0) hunkStart = Math.max(0, i - 1);
        i++;
        continue;
      }
      if (hunkStart >= 0) {
        flush(hunkStart, i + 1);
        hunkStart = -1;
        if (lines.length > 80) {
          lines.push("...[diff truncated]...");
          break;
        }
      }
      i++;
    }
    if (hunkStart >= 0) flush(hunkStart, maxScan);

    if (lines.length <= 2) {
      return `(no textual diff for ${pathLabel} — content may be identical)`;
    }
    return lines.slice(0, 120).join("\n");
  }

  /** Apply patches without writing; returns patched text + unified hint. */
  static previewPatches(
    originalContent: string,
    patches: PatchHunk[],
    pathLabel = "file",
    options?: { replaceAll?: boolean }
  ): { patched: string; diff: string } {
    const patched = this.applyPatches(originalContent, patches, options);
    return {
      patched,
      diff: this.unifiedDiffHint(originalContent, patched, pathLabel),
    };
  }
}

