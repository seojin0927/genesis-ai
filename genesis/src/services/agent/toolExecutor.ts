import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { TerminalService } from "../terminal/terminal";
import { PatchEngine } from "../filesystem/patchEngine";
import { invoke } from "@tauri-apps/api/core";
import { SnapshotService } from "../project/snapshotService";
import { Workspace } from "../project/workspace";
import { SessionManager, mergePathCasing } from "./sessionManager";
import { ProjectManager } from "../project/projectManager";
import { WorkspaceStateMachine } from "./workspaceState";
import { assertSafeFileMutation } from "./mutationSafety";
import { ApprovalManager } from "./approvalManager";
import { RunTransaction } from "./runTransaction";

export interface ToolCallResult {
  toolName: string;
  success: boolean;
  output: string;
  error?: string;
  mutationOutcome?: "changed" | "no_change" | "noop";
}

export class ToolExecutor {
  static readonly SENSITIVE_PATH =
    /(^|[\\/])(\.env(\..*)?|\.git([\\/]|$)|id_rsa|id_ed25519|\.pem|\.p12|\.pfx|credentials\.json|secrets?\.)/i;

  static isSensitivePath(path: string): boolean {
    return ToolExecutor.SENSITIVE_PATH.test(path.replace(/\\/g, "/"));
  }

  /**
   * Dispatches and runs the parsed tool call on the local system
   */
  static async execute(
    name: string,
    args: Record<string, string>,
    projectRoot: string
  ): Promise<ToolCallResult> {
    const mutatingTools = new Set([
      "write_file",
      "edit_file",
      "patch_file",
      "insert_lines",
      "replace_lines",
      "delete_file",
      "create_file",
      "revert_file",
      "mkdir",
      "rename_file",
      "move_file",
    ]);
    const { useWorkspaceStore } = await import('../../store/workspaceStore');
    let lockedPaths: string[] = [];
    
    try {
      let output = "";
      let mutationOutcome: ToolCallResult["mutationOutcome"] = undefined;

      const { normalizeToolArgs } = await import("./toolArgs");
      args = normalizeToolArgs(name, args, projectRoot);

      const normalizeContent = (text: string) => {
        return text;
      };

      const getPathArg = (args: Record<string, string>, defaultKey = "path") => {
        return args[defaultKey] || args.old_path || args.TargetFile || args.file || args.filepath || args.file_path || args.target_path || "";
      };

      const resolveAndCheckPath = (rawPath: string, root: string) => {
        const resolvedPath = PathResolver.resolvePath(rawPath, root);
        if (ToolExecutor.isSensitivePath(resolvedPath)) {
          throw new Error(
            `보안 오류: 민감한 시스템 경로에는 접근할 수 없습니다. (${rawPath})`
          );
        }
        return resolvedPath;
      };

      /** Prefer project-relative path with original casing for review UI. */
      const trackFileChange = (
        resolvedAbs: string,
        originalContent: string,
        currentContent: string,
        rawPathHint?: string,
        originalExists: boolean = true
      ) => {
        const raw = (rawPathHint || "").replace(/\\/g, "/");
        let rel = PathResolver.makeRelative(resolvedAbs, projectRoot).replace(
          /\\/g,
          "/"
        );
        if (!rel) rel = raw.replace(/^\.\//, "") || resolvedAbs.replace(/\\/g, "/");
        const displayPath = raw
          ? mergePathCasing(raw, rel)
          : rel;
        SessionManager.recordFileChange(resolvedAbs, originalContent, currentContent, {
          displayPath,
          originalExists,
        });
      };

      const commitVerified = async (
        path: string,
        content: string,
        originalContent: string,
        existedBefore: boolean
      ): Promise<void> => {
        await FileSystemService.writeFile(path, content);
        let persisted: string;
        try {
          persisted = await FileSystemService.readFile(path);
        } catch (error) {
          persisted = "";
          try {
            if (existedBefore) {
              await FileSystemService.writeFile(path, originalContent);
            } else {
              await FileSystemService.deleteFile(path);
            }
          } catch {
            // Preserve the original verification error; recovery is best effort.
          }
          throw new Error(
            `[WRITE_VERIFY_FAILED] ${path} could not be read after writing: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
        if (persisted === content) return;

        try {
          if (existedBefore) {
            await FileSystemService.writeFile(path, originalContent);
          } else {
            await FileSystemService.deleteFile(path);
          }
        } catch {
          // Preserve the integrity failure below; recovery is best effort.
        }
        throw new Error(
          `[WRITE_VERIFY_FAILED] Persisted content for ${path} differs from the requested content; the previous state was restored.`
        );
      };

      if (mutatingTools.has(name)) {
        const rawPath = getPathArg(args);
        
        if (name === "rename_file" || name === "move_file") {
          if (args.old_path) lockedPaths.push(resolveAndCheckPath(args.old_path, projectRoot));
          if (args.new_path) lockedPaths.push(resolveAndCheckPath(args.new_path, projectRoot));
        } else if (rawPath) {
          lockedPaths.push(resolveAndCheckPath(rawPath, projectRoot));
        }
        
        for (const lp of lockedPaths) {
          useWorkspaceStore.getState().setFileLock(lp, true);
        }

        if (lockedPaths.length === 1 && rawPath) {
          const lp = lockedPaths[0];
          const proposedContent =
            args.content || args.code || args.CodeContent || "";
          const approvedBaseline = ApprovalManager.consumeApprovedBaseline(
            lp,
            proposedContent
          );
          if (approvedBaseline) {
            const currentTab = Workspace.getTab(lp);
            if (
              currentTab &&
              currentTab.content !== approvedBaseline.editorContent
            ) {
              throw new Error(
                `[STALE_APPROVAL] ${rawPath} changed in the editor after approval; mutation cancelled.`
              );
            }
            let currentExists = true;
            let currentContent = "";
            try {
              currentContent = await FileSystemService.readFile(lp);
            } catch {
              currentExists = false;
            }
            if (
              currentExists !== approvedBaseline.diskState.exists ||
              currentContent !== approvedBaseline.diskState.content
            ) {
              throw new Error(
                `[STALE_APPROVAL] ${rawPath} changed after approval and before execution; mutation cancelled.`
              );
            }
          }
        }
        const mutationPaths =
          name === "rename_file" || name === "move_file"
            ? [args.old_path, args.new_path]
                .filter(Boolean)
                .map((path) => resolveAndCheckPath(path, projectRoot))
            : [getPathArg(args)]
                .filter(Boolean)
                .map((path) => resolveAndCheckPath(path, projectRoot));
        await RunTransaction.recordMutation(name, mutationPaths);
      }

      switch (name) {
        case "read_file": {
          const rawPath = getPathArg(args);
          const path = resolveAndCheckPath(rawPath, projectRoot);
          
          const activeTab = Workspace.getTab(path);
          let content = activeTab ? activeTab.content : await FileSystemService.readFile(path);

          const lines = content.split("\n");
          const start = args.start_line ? Math.max(1, parseInt(args.start_line)) - 1 : 0;
          const end = args.end_line ? Math.min(lines.length, parseInt(args.end_line)) : lines.length;
          const slice = lines.slice(start, end);
          
          WorkspaceStateMachine.recordState("file", path, "read");
          // format=raw: no line prefixes (SLM-friendly for replace_lines)
          if (args.format === "raw" || args.format === "plain") {
            output =
              `[FILE ${rawPath} lines ${start + 1}-${end}]\n` + slice.join("\n");
          } else {
            const numberedLines = slice.map((line, idx) => {
              return `${start + idx + 1} | ${line}`;
            });
            output =
              `[FILE CONTENT WITH LINE NUMBERS - DO NOT COPY THE "N |" PREFIX INTO search_string/replace_string]\n` +
              numberedLines.join("\n");
          }
          break;
        }

        case "write_file": {
          const rawPath = getPathArg(args);
          const path = resolveAndCheckPath(rawPath, projectRoot);
          const content = normalizeContent(args.content || args.code || "");
          const overwrite = args.overwrite === "true" || args.overwrite === "True";
          let originalContent = "";
          let existedBefore = false;
          try {
            originalContent = await FileSystemService.readFile(path);
            existedBefore = true;
            // [AD-03] ?? ??? ????????? ??? ???
            if (!overwrite) {
              throw new Error(`[OVERWRITE_ERROR] File already exists at ${rawPath}. You MUST set overwrite=true on write_file path="${rawPath}" for a full rewrite (e.g. stub fill-in). Or use replace_lines/patch_file with the SAME path.`);
            }
          } catch (e: any) {
            if (e.message && e.message.includes("[OVERWRITE_ERROR]")) {
              throw e;
            }
            // File doesn't exist ??auto-create parent directories
            const parentDir = path.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
            if (parentDir) {
              try { await FileSystemService.mkdir(parentDir); } catch { /* already exists */ }
            }
          }

          if (existedBefore && content === originalContent) {
            return {
              toolName: name,
              success: true,
              output: `[NO_CHANGE] The file content was not modified because the requested content is identical to the existing content.`,
              mutationOutcome: "no_change",
            };
          }

          assertSafeFileMutation(rawPath, originalContent, content, "write_file");
          await SnapshotService.recordSnapshot(path, content, `[Write] ${rawPath}`);
          await commitVerified(path, content, originalContent, existedBefore);
          Workspace.replaceFileContent(path, content);
          Workspace.updateTabContent(path, content);
          Workspace.saveTab(path);
          trackFileChange(path, originalContent, content, rawPath, existedBefore);
          await ProjectManager.refreshProject();
          WorkspaceStateMachine.recordState("file", path, "created");
          // [EMPTY_WRITE_GUARD] Surface unexpectedly-empty writes instead of
          // silently reporting success ??this is the #1 symptom of a tool
          // call whose "content" argument got lost to JSON-escaping issues
          // or a truncated generation (see ResponseParser.parseJsonToolCalls).
          output =
            content.length > 0
              ? `Successfully wrote content to file at path: ${rawPath} (${content.length} chars)`
              : `[WARNING] Wrote EMPTY content to ${rawPath}. If this file should contain code, ` +
                `your "content" argument was lost or malformed (often caused by unescaped quotes/` +
                `newlines inside a JSON tool call). Re-emit this write using the XML <tool_call> ` +
                `format with <![CDATA[ ... ]]> around the content, then verify with read_file.`;
          break;
        }

        case "create_file": {
          const path = resolveAndCheckPath(args.path, projectRoot);
          // Refuse to truncate existing files ??use write_file with overwrite=true
          try {
            await FileSystemService.readFile(path);
            throw new Error(
              `[CREATE_EXISTS] File already exists at ${args.path}. ` +
                `Use write_file with overwrite=true to replace it, or edit_file/replace_lines for partial edits.`
            );
          } catch (e: any) {
            if (e.message && e.message.includes("[CREATE_EXISTS]")) throw e;
            // does not exist ??ok
          }
          const content = normalizeContent(
            args.content || args.CodeContent || args.new_content || ""
          );
          assertSafeFileMutation(args.path, "", content, "create_file");
          const parentDir = path.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
          if (parentDir) {
            try { await FileSystemService.mkdir(parentDir); } catch { /* already exists */ }
          }
          await commitVerified(path, content, "", false);
          Workspace.replaceFileContent(path, content);
          trackFileChange(path, "", content, args.path, false);
          await ProjectManager.refreshProject();
          WorkspaceStateMachine.recordState("file", path, "created");
          output = content
            ? `Successfully created file at path: ${args.path} (${content.length} chars)`
            : `[WARNING] Created an EMPTY file at path: ${args.path}. If this file should contain ` +
              `code, your "content" argument was lost or malformed (often caused by unescaped ` +
              `quotes/newlines inside a JSON tool call). Re-emit using the XML <tool_call> format ` +
              `with <![CDATA[ ... ]]> around the content, then verify with read_file.`;
          break;
        }

        case "edit_file": {
          const rawPath = getPathArg(args);
          const path = resolveAndCheckPath(rawPath, projectRoot);
          const searchString = args.search_string || args.search || "";
          const replaceString = normalizeContent(args.replace_string || args.replace || "");

          let originalContent = "";
          // [EC-01] Use Workspace.getTab
          const tab = Workspace.getTab(path);
          if (tab && tab.isDirty) {
            originalContent = tab.content;
          } else {
            originalContent = await FileSystemService.readFile(path);
          }

          const updatedContent = PatchEngine.robustReplace(originalContent, searchString, replaceString);

          if (updatedContent === originalContent) {
            output = `The file content was not modified because the replacement resulted in the same content.`;
            mutationOutcome = "no_change";
            break;
          }

          assertSafeFileMutation(rawPath, originalContent, updatedContent, "edit_file");
          await SnapshotService.recordSnapshot(path, updatedContent, `[Edit] ${args.path}`);
          await commitVerified(path, updatedContent, originalContent, true);
          Workspace.replaceFileContent(path, updatedContent);
          Workspace.updateTabContent(path, updatedContent);
          Workspace.saveTab(path);
          trackFileChange(path, originalContent, updatedContent, rawPath);
          await ProjectManager.refreshProject();
          WorkspaceStateMachine.recordState("file", path, "modified");
          output = `Successfully edited file at ${args.path}. Replaced search_string with replace_string.`;
          break;
        }
        
        case "revert_file": {
          const rawPath = getPathArg(args);
          const path = resolveAndCheckPath(rawPath, projectRoot);
          const change = SessionManager.getFileChange(path);
          if (!change) {
            throw new Error(`Cannot revert ${rawPath}: No changes have been tracked for this file in the current session.`);
          }
          await SnapshotService.recordSnapshot(path, change.originalContent, `[Revert] ${args.path}`);
          if (!change.originalExists) {
            await FileSystemService.deleteFile(path);
            Workspace.closeTabsInPath(path);
          } else {
            await FileSystemService.writeFile(path, change.originalContent);
            Workspace.replaceFileContent(path, change.originalContent);
            Workspace.updateTabContent(path, change.originalContent);
            Workspace.saveTab(path);
          }
          SessionManager.removeFileChange(path);
          await ProjectManager.refreshProject();
          WorkspaceStateMachine.recordState(
            "file",
            path,
            change.originalExists ? "modified" : "deleted"
          );
          output = `Successfully reverted ${args.path} to its original state before this session.`;
          break;
        }

        case "patch_file": {
          const path = resolveAndCheckPath(args.path, projectRoot);
          const patchBlocks = args.patch_blocks || "";
          const patches = PatchEngine.parsePatches(patchBlocks);
          const dryRun =
            String(args.dry_run || "").toLowerCase() === "true" ||
            args.dry_run === "1";
          const replaceAll =
            String(args.replace_all || "").toLowerCase() === "true" ||
            args.replace_all === "1";

          if (patches.length === 0) {
            throw new Error("No SEARCH/REPLACE blocks found in patch_blocks argument. Ensure the format matches <<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE.");
          }

          let originalContent = "";
          // [EC-01] Use Workspace.getTab
          const tab = Workspace.getTab(path);
          if (tab && tab.isDirty) {
            originalContent = tab.content;
          } else {
            originalContent = await FileSystemService.readFile(path);
          }

          if (dryRun) {
            const { diff } = PatchEngine.previewPatches(
              originalContent,
              patches,
              PathResolver.makeRelative(path, projectRoot),
              { replaceAll }
            );
            output =
              `[DRY-RUN] patch_file would modify ${args.path} (${patches.length} hunk(s)). No disk write.\n` +
              `--- unified diff hint ---\n${diff}`;
            break;
          }

          const patchedContent = PatchEngine.applyPatches(originalContent, patches, {
            replaceAll,
          });

          if (patchedContent === originalContent) {
            output = `The file content was not modified because the patches resulted in the same content.`;
            mutationOutcome = "no_change";
            break;
          }

          assertSafeFileMutation(args.path, originalContent, patchedContent, "patch_file");
          await SnapshotService.recordSnapshot(path, patchedContent, `[Patch] ${args.path}`);
          await commitVerified(path, patchedContent, originalContent, true);
          Workspace.replaceFileContent(path, patchedContent);
          Workspace.updateTabContent(path, patchedContent);
          Workspace.saveTab(path);
          trackFileChange(path, originalContent, patchedContent, args.path);
          await ProjectManager.refreshProject();
          WorkspaceStateMachine.recordState("file", path, "modified");
          output = `Successfully applied ${patches.length} SEARCH/REPLACE patch hunk(s) to ${args.path}`;
          break;
        }

        case "delete_file": {
          const path = resolveAndCheckPath(args.path, projectRoot);
          let originalContent = "";
          try { originalContent = await FileSystemService.readFile(path); } catch {}
          await FileSystemService.deleteFile(path);
          Workspace.closeTabsInPath(path);
          trackFileChange(path, originalContent, "", args.path);
          await ProjectManager.refreshProject();
          WorkspaceStateMachine.recordState("file", path, "deleted");
          output = `Successfully deleted file/folder at path: ${args.path}`;
          break;
        }

        case "rename_file": {
          const oldPath = resolveAndCheckPath(args.old_path, projectRoot);
          const newPath = resolveAndCheckPath(args.new_path, projectRoot);
          const originalContent = await FileSystemService.readFile(oldPath).catch(
            () => null
          );
          await FileSystemService.renameFile(oldPath, newPath);
          Workspace.closeTab(oldPath);
          try {
            const content = await FileSystemService.readFile(newPath);
            Workspace.replaceFileContent(newPath, content);
            if (originalContent !== null) {
              trackFileChange(
                oldPath,
                originalContent,
                "",
                args.old_path,
                true
              );
              trackFileChange(newPath, "", content, args.new_path, false);
            }
          } catch {}
          await ProjectManager.refreshProject();
          WorkspaceStateMachine.recordState("file", oldPath, "deleted");
          WorkspaceStateMachine.recordState("file", newPath, "created");
          output = `Successfully renamed file/folder from ${args.old_path} to ${args.new_path}`;
          break;
        }

        case "move_file": {
          const oldPath = resolveAndCheckPath(args.old_path, projectRoot);
          const newPath = resolveAndCheckPath(args.new_path, projectRoot);
          const originalContent = await FileSystemService.readFile(oldPath).catch(
            () => null
          );
          await FileSystemService.moveFile(oldPath, newPath);
          Workspace.closeTab(oldPath);
          if (originalContent !== null) {
            trackFileChange(
              oldPath,
              originalContent,
              "",
              args.old_path,
              true
            );
            trackFileChange(
              newPath,
              "",
              originalContent,
              args.new_path,
              false
            );
            Workspace.replaceFileContent(newPath, originalContent);
          }
          await ProjectManager.refreshProject();
          WorkspaceStateMachine.recordState("file", oldPath, "deleted");
          WorkspaceStateMachine.recordState("file", newPath, "created");
          output = `Successfully moved file/folder from ${args.old_path} to ${args.new_path}`;
          break;
        }

        case "mkdir": {
          const path = resolveAndCheckPath(args.path, projectRoot);
          await FileSystemService.mkdir(path);
          await ProjectManager.refreshProject();
          WorkspaceStateMachine.recordState("directory", path, "created");
          output = `Successfully created directory at path: ${args.path}`;
          break;
        }

        case "insert_lines": {
          const path = resolveAndCheckPath(args.path, projectRoot);
          const afterLine = parseInt(args.after_line || "0", 10);
          const insertContent = normalizeContent(args.content || "");
          
          let originalContent = "";
          // [EC-01] Use Workspace.getTab
          const tab = Workspace.getTab(path);
          if (tab && tab.isDirty) {
            originalContent = tab.content;
          } else {
            originalContent = await FileSystemService.readFile(path);
          }

          const lines = originalContent.split("\n");
          const clampedLine = Math.max(0, Math.min(afterLine, lines.length));
          lines.splice(clampedLine, 0, ...insertContent.split("\n"));
          const updated = lines.join("\n");

          if (updated === originalContent) {
            output = `The file content was not modified.`;
            mutationOutcome = "no_change";
            break;
          }

          await SnapshotService.recordSnapshot(path, updated, `[Insert Lines] ${args.path} (after line ${afterLine})`);
          await commitVerified(path, updated, originalContent, true);
          Workspace.replaceFileContent(path, updated);
          Workspace.updateTabContent(path, updated);
          Workspace.saveTab(path);
          trackFileChange(path, originalContent, updated, args.path);
          await ProjectManager.refreshProject();
          output = `Successfully inserted content after line ${afterLine} in ${args.path}`;
          // [EC-02] Explicit warning if afterLine is 0
          if (afterLine === 0) {
            output += `\n[NOTE] Because after_line was 0, the content was inserted at the very beginning of the file.`;
          }
          break;
        }

        case "replace_lines": {
          const path = resolveAndCheckPath(args.path, projectRoot);
          const startLine = Math.max(1, parseInt(args.start_line || "1", 10));
          const endLine = parseInt(args.end_line || "1", 10);
          const replaceContent = normalizeContent(args.content || "");
          
          let originalContent = "";
          // [EC-01] Use Workspace.getTab
          const tab = Workspace.getTab(path);
          if (tab && tab.isDirty) {
            originalContent = tab.content;
          } else {
            originalContent = await FileSystemService.readFile(path);
          }

          const lines = originalContent.split("\n");
          
          // [EC-03] Validation for reversed ranges
          if (endLine < startLine) {
            throw new Error(`end_line (${endLine}) must be greater than or equal to start_line (${startLine}). Cannot process a reversed range.`);
          }
          
          if (startLine > lines.length) {
            throw new Error(`start_line ${startLine} is beyond the end of the file (${lines.length} lines)`);
          }

          lines.splice(startLine - 1, endLine - startLine + 1, ...replaceContent.split("\n"));
          const updated = lines.join("\n");

          if (updated === originalContent) {
            output = `The file content was not modified.`;
            mutationOutcome = "no_change";
            break;
          }

          assertSafeFileMutation(args.path, originalContent, updated, "replace_lines");
          await SnapshotService.recordSnapshot(path, updated, `[Replace Lines] ${args.path} (lines ${startLine}-${endLine})`);
          await commitVerified(path, updated, originalContent, true);
          Workspace.replaceFileContent(path, updated);
          Workspace.updateTabContent(path, updated);
          Workspace.saveTab(path);
          trackFileChange(path, originalContent, updated, args.path);
          await ProjectManager.refreshProject();
          output = `Successfully replaced lines ${startLine} to ${endLine} in ${args.path}`;
          break;
        }

        case "list_directory": {
          const rawListPath =
            typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
          const path = resolveAndCheckPath(rawListPath, projectRoot);
          const list = await FileSystemService.listDirectory(path);
          if (!list.length) {
            output =
              "[EMPTY_DIRECTORY] 이 디렉터리에는 파일이 없습니다. 반복 탐색하지 말고 " +
              "요청된 경로를 mkdir 또는 write_file로 생성하세요.";
          } else {
            output = list
              .map((e) => `${e.is_dir ? "[DIR]" : "[FILE]"} ${e.name} (${e.size} bytes)`)
              .join("\n");
          }
          break;
        }


        case "search_files": {
          const query = args.query || "";
          const list = await FileSystemService.searchFiles(projectRoot, query);
          // Show relative paths to make context clean
          output = list.map(p => PathResolver.makeRelative(p, projectRoot)).join("\n") || "No files match query";
          break;
        }

        case "grep_search": {
          const query = args.query || "";
          const useRegex = args.regex === "true" || args.regex === "1";
          const caseSensitive =
            args.case_sensitive === "true" || args.case_sensitive === "1";
          const glob = (args.glob || "").toLowerCase();
          const headLimit = Math.min(
            200,
            Math.max(1, parseInt(args.head_limit || "40", 10) || 40)
          );
          const globOk = (filePath: string) => {
            if (!glob) return true;
            const name = filePath.replace(/\\/g, "/").split("/").pop() || "";
            const needle = glob.replace(/^\*/, "").toLowerCase();
            return (
              name.toLowerCase().endsWith(needle.replace(/^\./, "")) ||
              name.toLowerCase().includes(needle)
            );
          };

          let list: { file_path: string; line_number: number; content: string }[] =
            [];

          if (useRegex) {
            let re: RegExp;
            try {
              re = new RegExp(query, caseSensitive ? "" : "i");
            } catch (e: any) {
              throw new Error(`Invalid regex: ${e?.message || e}`);
            }
            const tree = ProjectManager.getFileTree();
            const files: string[] = [];
            const walk = (node: any) => {
              if (!node) return;
              if (!node.is_dir) {
                const ext = (node.path || "").split(".").pop()?.toLowerCase();
                if (
                  ext &&
                  ["ts", "tsx", "js", "jsx", "py", "rs", "css", "html", "json", "md"].includes(
                    ext
                  )
                ) {
                  files.push(node.path);
                }
                return;
              }
              for (const c of node.children || []) walk(c);
            };
            walk(tree);
            for (const fp of files.slice(0, 400)) {
              if (ToolExecutor.isSensitivePath(fp) || !globOk(fp)) continue;
              try {
                const body = await FileSystemService.readFile(fp);
                const lines = body.split("\n");
                for (let idx = 0; idx < lines.length; idx++) {
                  if (list.length >= headLimit) break;
                  const line = lines[idx];
                  if (re.test(line)) {
                    list.push({
                      file_path: fp,
                      line_number: idx + 1,
                      content: line.trim(),
                    });
                  }
                }
              } catch {
                /* skip */
              }
              if (list.length >= headLimit) break;
            }
          } else {
            list = (await FileSystemService.grepSearch(projectRoot, query))
              .filter((item) => !ToolExecutor.isSensitivePath(item.file_path))
              .filter((item) => globOk(item.file_path));
            if (caseSensitive) {
              list = list.filter((item) => item.content.includes(query));
            }
            list = list.slice(0, headLimit);
          }

          const compact = args.compact === "true" || args.compact === "1";
          const top = list.slice(0, compact ? 5 : headLimit);
          if (compact && top.length > 0) {
            const chunks: string[] = [];
            for (const item of top) {
              try {
                const abs = resolveAndCheckPath(item.file_path, projectRoot);
                const fileContent = await FileSystemService.readFile(abs);
                const fileLines = fileContent.split("\n");
                const ln = Math.max(1, item.line_number);
                const from = Math.max(0, ln - 16);
                const to = Math.min(fileLines.length, ln + 15);
                const snippet = fileLines
                  .slice(from, to)
                  .map((l, i) => `${from + i + 1}:${l}`)
                  .join("\n");
                chunks.push(
                  `### ${PathResolver.makeRelative(abs, projectRoot)}:${ln}\n${snippet}`
                );
              } catch {
                chunks.push(
                  `- ${PathResolver.makeRelative(item.file_path, projectRoot)}:${item.line_number}: ${item.content}`
                );
              }
            }
            output = chunks.join("\n\n") || "No matches";
          } else {
            output =
              top
                .map(
                  (item) =>
                    `- File: ${PathResolver.makeRelative(item.file_path, projectRoot)} [Line ${item.line_number}]: ${item.content}`
                )
                .join("\n") || "No text lines match query";
          }
          break;
        }

        case "codebase_search": {
          const { ProjectIndexer } = await import("../project/projectIndexer");
          const q = args.query || "";
          const hits = ProjectIndexer.searchSymbols(q).slice(0, 40);
          const paths = ProjectIndexer.searchRelatedPaths(q, 12);
          if (!hits.length && !paths.length) {
            output = "No symbols matched";
            break;
          }
          const symbolLines = hits.map(
            (h) =>
              `${h.type} ${h.name} @ ${PathResolver.makeRelative(h.filePath, projectRoot)}:${h.line}`
          );
          const pathLines = paths.map(
            (p) => `- ${PathResolver.makeRelative(p, projectRoot)}`
          );
          output = [
            "### Symbol hits",
            ...(symbolLines.length ? symbolLines : ["(none)"]),
            "### Related files",
            ...(pathLines.length ? pathLines : ["(none)"]),
          ].join("\n");
          break;
        }

        case "get_diagnostics": {
          const focus = (args.paths || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          const {
            getDiagnosticEngine,
            formatReportForAgent,
          } = await import("../diagnostics");
          const engine = getDiagnosticEngine();
          engine.invalidate();
          const report = await engine.runScoped({
            projectRoot,
            changedPaths: focus,
            forceFull: focus.length === 0,
            maxIssues: 30,
            tier: "elite",
            bypassCache: true,
          });
          output = formatReportForAgent(report, {
            maxIssues: 30,
            showUnscopedTop: focus.length === 0,
          });
          break;
        }

        case "terminal_run":
        case "run_command":
        case "run_script": {
          let command = args.command || args.script || "";
          
          // Sanitize command from SLM hallucinations (e.g., [AI Agent] headers or markdown fences)
          command = command.replace(/^\[.*?\]\s*\n?/g, ""); // Strip [AI Agent] or [Assistant]
          command = command.replace(/^```[a-zA-Z]*\n?/g, ""); // Strip leading ```bash
          command = command.replace(/\n?```$/g, ""); // Strip trailing ```
          command = command.trim();

          // Safe fallback for shell safety
          const DANGEROUS_PATTERNS = /(^|&&|\|\||;|\n)\s*(rm\s+-rf|mkfs|dd|sudo|su|chmod\s+-R\s+777|chown|wget|curl).*$/i;
          if (DANGEROUS_PATTERNS.test(command)) {
            throw new Error(
              `[SECURITY] 파괴적이거나 위험한 명령은 실행할 수 없습니다. (${command})`
            );
          }

          const HEAVY_CMD_PREFIXES = [
            "npm install", "npm i", "npm ci", "yarn", "pnpm install",
            "pip install", "pip3 install", "cargo build", "cargo run",
            "docker build", "docker pull", "docker compose", "brew install",
            "apt install", "make", "cmake", "go build", "gradle", "mvn",
            "git clone", "npx create-", "python", "node"
          ];
          const isHeavy = HEAVY_CMD_PREFIXES.some(prefix => command.startsWith(prefix));

          let execCwd = projectRoot;
          if (args.cwd) {
            execCwd = resolveAndCheckPath(args.cwd, projectRoot);
          }

          let stdout;
          if (isHeavy) {
            stdout = await TerminalService.runCommand(command, execCwd, "ai");
          } else {
            stdout = await invoke<string>("run_command_sync", { command, cwd: execCwd });
          }
          
          
          // CRITICAL: Force cache sync after shell command to prevent File Tree state lag
          await ProjectManager.refreshProject();
          
          // [T4-03] stdout ?? ??? ?? (5000??
          let finalOutput = stdout;
          if (finalOutput.length > 5000) {
            finalOutput = finalOutput.substring(0, 5000) + "\n... [Output truncated due to length (max 5000 chars)]";
          }
          
          output = `Command executed successfully.\nOutput:\n${finalOutput}`;
          break;
        }

        case "git_status": {
          const stdout = await invoke<string>("git_status", { projectRoot });
          output = stdout.trim() || "Git directory status: Clean";
          break;
        }

        case "git_diff": {
          const stdout = await invoke<string>("git_diff", { projectRoot });
          output = stdout.trim() || "Git diff: No uncommitted changes";
          break;
        }

        default: {
          if (name.startsWith("mcp_")) {
            const { McpConfigService } = await import("../mcpConfigService");
            output = await McpConfigService.executeHttpTool(name, args);
            break;
          }
          throw new Error(`지원하지 않는 도구입니다: ${name}`);
        }
      }

      if (mutatingTools.has(name) && mutationOutcome === undefined) {
        mutationOutcome = "changed";
      }

      return {
        toolName: name,
        success: true,
        output,
        mutationOutcome
      };
    } catch (error: any) {
      console.error(`Tool execution failed for [${name}]:`, error);
      const errStr = error.message || error.toString();
      let guidedError = errStr;
      
      if (name === "edit_file" || name === "patch_file" || name === "replace_lines" || name === "multi_replace_file_content") {
        guidedError = `[FILE EDIT ERROR]: ${errStr}\n\n[SELF-HEALING HINT]: Ensure your search string EXACTLY matches the existing file content including leading spaces and indentation. Do not skip lines or use ellipses (...). Try using 'read_file' or 'grep_search' to get the exact lines, then retry the edit. If multiple matches, narrow the search or set replace_all=true.`;
      } else if (name === "terminal_run" || name === "run_command") {
        guidedError = `[COMMAND ERROR]: ${errStr}\n\n[SELF-HEALING HINT]: Command failed. Please check the syntax, dependencies, or paths, and try running a different command.`;
      } else if (errStr.includes("지원하지 않는 도구 이름입니다") || /unknown tool|does NOT exist/i.test(errStr)) {
        guidedError = `[TOOL ERROR]: ${errStr}\n\n[SELF-HEALING HINT]: You attempted to use a tool that does NOT exist. Do NOT invent or hallucinate tools like 'verify_code' or 'check_dependencies'. Review the 'Available Tools' list in your system prompt and use 'terminal_run' if you need to execute arbitrary commands or scripts.`;
      } else if (/보안 오류|프로젝트 루트|PATH SANDBOX|outside the project/i.test(errStr)) {
        guidedError =
          `[PATH SANDBOX ERROR]: ${errStr}\n\n` +
          `[SELF-CORRECTION HINT]: Paths must stay INSIDE the project root.\n` +
          `- Use RELATIVE paths only: "src/App.tsx", "index.html", "package.json"\n` +
          `- Do NOT use leading "/" (e.g. "/src/App.tsx"), "~", or absolute paths outside the project\n` +
          `- For brand-new files, call write_file/create_file with a relative path (no prior read_file needed)\n` +
          `Retry the same tool with a corrected relative path. Do NOT stop.`;
      } else if (errStr.includes("os error") || errStr.toLowerCase().includes("no such file") || errStr.toLowerCase().includes("not found")) {
        // Self-Correction: prefer create for missing targets; explore at most once for typos
        try {
          const pathArg = args.path || args.TargetFile || args.filepath || "";
          let dirToRead = projectRoot;
          let requestedName = "";

          if (pathArg) {
            try {
              const resolved = PathResolver.resolvePath(pathArg, projectRoot);
              const pathParts = resolved.replace(/\\/g, "/").split("/");
              requestedName = pathParts.pop() || "";
              dirToRead = pathParts.join("/") || projectRoot;
            } catch {
              dirToRead = projectRoot;
            }
          }

          const list = await FileSystemService.listDirectory(dirToRead);
          const observation = list
            .map((e) => `${e.is_dir ? "[DIR]" : "[FILE]"} ${e.name} (${e.size} bytes)`)
            .join("\n") || "(empty)";

          const creating =
            name === "write_file" ||
            name === "create_file" ||
            name === "mkdir" ||
            name === "read_file";

          // Detect an existing file with the same stem but a different extension
          // (e.g. requested "Main.ts" but "Main.tsx" already exists). This is the
          // exact scenario that causes the agent to spawn duplicate Main.ts/Main.tsx/
          // App.ts files ??always prefer the existing file over creating a new one.
          const requestedStem = requestedName.replace(/\.[^./]+$/, "").toLowerCase();
          const sameStemMatch = requestedStem
            ? list.find(
                (e) =>
                  !e.is_dir &&
                  e.name.replace(/\.[^./]+$/, "").toLowerCase() === requestedStem &&
                  e.name.toLowerCase() !== requestedName.toLowerCase()
              )
            : undefined;

          if (sameStemMatch) {
            const correctedPath = `${dirToRead}/${sameStemMatch.name}`.replace(/\\/g, "/");
            guidedError =
              `[FILE_MISSING]: ${errStr}\n\n` +
              `[EXISTING FILE FOUND]: "${sameStemMatch.name}" already exists in this directory with a ` +
              `different extension than the requested "${requestedName}".\n\n` +
              `[ACTION REQUIRED]: Do NOT create a new file. This file already exists; use the EXACT existing ` +
              `path "${correctedPath}" instead. read_file it, then replace_lines or write_file(overwrite=true) ` +
              `on that path. Never create a duplicate file with a different extension for the same component.`;
          } else if (creating || list.length === 0) {
            guidedError =
              `[FILE_MISSING]: ${errStr}\n\n` +
              `Directory listing of ${dirToRead}:\n${observation}\n\n` +
              `[ACTION REQUIRED]: Do NOT call list_directory again. ` +
              `If you need a new file, call mkdir (if needed) then write_file with the full content. ` +
              `If you meant to edit an existing file, pick the correct relative path from the listing above, ` +
              `then read_file once and replace_lines. Do not repeat the same failing call.`;
          } else {
            guidedError =
              `[FILE_MISSING]: ${errStr}\n\n` +
              `Directory listing of ${dirToRead}:\n${observation}\n\n` +
              `[ACTION REQUIRED]: Path typo likely. Use ONE corrected relative path from the listing; ` +
              `read_file then replace_lines to edit, or write_file to create if missing. ` +
              `Do NOT loop list_directory.`;
          }
        } catch {
          guidedError =
            `[FILE_MISSING]: ${errStr}\n\n` +
            `[SELF-CORRECTION HINT]: Path does not exist. Prefer mkdir + write_file to create it. ` +
            `list_directory at most once if you need to confirm names; then create or edit, do not re-explore.`;
        }
      }

      return {
        toolName: name,
        success: false,
        output: "",
        error: guidedError,
      };
    } finally {
      if (lockedPaths.length > 0) {
        const { useWorkspaceStore } = await import('../../store/workspaceStore');
        for (const lp of lockedPaths) {
          useWorkspaceStore.getState().setFileLock(lp, false);
        }
      }
    }
  }
}
