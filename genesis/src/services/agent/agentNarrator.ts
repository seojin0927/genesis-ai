/**
 * Cursor-like progress copy for the coding agent.
 * Short, natural Korean (with path), action-oriented — not robotic "도구 실행: …".
 */

function shortPath(raw?: string, root?: string): string {
  if (!raw) return "";
  let p = raw.replace(/\\/g, "/");
  if (root) {
    const r = root.replace(/\\/g, "/").replace(/\/$/, "");
    if (p.toLowerCase().startsWith(r.toLowerCase() + "/")) {
      p = p.slice(r.length + 1);
    }
  }
  const parts = p.split("/").filter(Boolean);
  if (parts.length <= 3) return p;
  return parts.slice(-3).join("/");
}

function cmdPreview(cmd?: string): string {
  if (!cmd) return "";
  const one = cmd.replace(/\s+/g, " ").trim();
  return one.length > 64 ? one.slice(0, 61) + "…" : one;
}

export class AgentNarrator {
  static phase(
    kind:
      | "intent"
      | "context"
      | "plan"
      | "plan_light"
      | "plan_ready"
      | "coding"
      | "replan"
      | "verify"
      | "done"
      | "abort"
      | "ready",
    detail?: string
  ): string {
    switch (kind) {
      case "ready":
        return "요청을 확인하고 작업을 시작합니다…";
      case "intent":
        return detail
          ? `요청 파악: ${detail}`
          : "요청 의도와 대상을 파악하는 중…";
      case "context":
        return "관련 코드와 프로젝트 맥락을 모으는 중…";
      case "plan":
        return "구현 순서를 짜는 중…";
      case "plan_light":
        return "바로 코드 수정에 들어갑니다…";
      case "plan_ready":
        return detail
          ? `계획 준비됨 — ${detail}`
          : "계획 준비됨. 코드 수정으로 넘어갑니다…";
      case "coding":
        return detail
          ? detail
          : "코드를 읽고 수정하는 중…";
      case "replan":
        return detail
          ? `접근을 바꿔 다시 시도합니다 (${detail})…`
          : "같은 오류가 반복되어 계획을 조정합니다…";
      case "verify":
        return detail || "변경이 깨지지 않았는지 확인하는 중…";
      case "done":
        return detail || "작업을 마쳤습니다.";
      case "abort":
        return "작업을 중단했습니다.";
      default:
        return detail || "진행 중…";
    }
  }

  static toolStart(
    name: string,
    args: Record<string, string>,
    projectRoot?: string
  ): string {
    const path = shortPath(
      args.path || args.TargetFile || args.filepath || args.old_path,
      projectRoot
    );
    const pathB =
      args.new_path || args.to
        ? shortPath(args.new_path || args.to, projectRoot)
        : "";

    switch (name) {
      case "read_file":
      case "view_file":
        return path ? `${path} 확인 중…` : "파일 내용 확인 중…";
      case "grep_search":
        return args.query
          ? `코드에서 “${cmdPreview(args.query)}” 검색 중…`
          : "프로젝트에서 검색 중…";
      case "search_files":
        return args.query
          ? `파일명 “${cmdPreview(args.query)}” 찾는 중…`
          : "파일 목록 검색 중…";
      case "list_directory":
        return path ? `${path}/ 목록 확인 중…` : "디렉터리 목록 확인 중…";
      case "write_file":
        return path ? `${path} 작성 중…` : "파일 작성 중…";
      case "create_file":
        return path ? `${path} 새 파일 만드는 중…` : "새 파일 만드는 중…";
      case "edit_file":
      case "patch_file":
      case "replace_lines":
      case "insert_lines":
        return path ? `${path} 수정 중…` : "코드 수정 중…";
      case "delete_file":
        return path ? `${path} 삭제 대기…` : "파일 삭제 대기…";
      case "mkdir":
        return path ? `${path}/ 폴더 만드는 중…` : "폴더 만드는 중…";
      case "rename_file":
      case "move_file":
        return path && pathB
          ? `${path} → ${pathB} 이동/이름 변경…`
          : "파일 이름 변경 중…";
      case "git_status":
        return "git 상태 확인 중…";
      case "git_diff":
        return "git diff 확인 중…";
      case "terminal_run":
      case "run_command":
      case "run_script":
        return cmdPreview(args.command || args.script)
          ? `실행: ${cmdPreview(args.command || args.script)}`
          : "터미널 명령 실행 중…";
      default:
        return path ? `${name}: ${path}` : `${name} 실행 중…`;
    }
  }

  static toolDone(
    name: string,
    args: Record<string, string>,
    success: boolean,
    projectRoot?: string,
    errorBrief?: string
  ): string {
    const path = shortPath(
      args.path || args.TargetFile || args.filepath || args.new_path,
      projectRoot
    );
    if (!success) {
      const raw = (errorBrief || "").replace(/\s+/g, " ").trim();
      // Keep enough of sandbox/path errors for the model & user to act on
      const max = /보안 오류|프로젝트 루트|PATH|READ_GATE/i.test(raw) ? 180 : 80;
      const err = raw.slice(0, max);
      if (path) return `${path} 실패${err ? ` — ${err}` : ""}`;
      return `${name} 실패${err ? ` — ${err}` : ""}`;
    }
    switch (name) {
      case "read_file":
        return path ? `${path} 읽음` : "파일 읽음";
      case "write_file":
      case "edit_file":
      case "patch_file":
      case "replace_lines":
      case "insert_lines":
        return path ? `${path} 반영함` : "수정 반영함";
      case "create_file":
        return path ? `${path} 생성함` : "파일 생성함";
      case "delete_file":
        return path ? `${path} 삭제함` : "삭제함";
      case "grep_search":
      case "search_files":
        return "검색 결과 확인함";
      case "terminal_run":
      case "run_command":
        return "명령 완료";
      default:
        return path ? `${path} 완료` : `${name} 완료`;
    }
  }

  static awaitingApproval(kind: "write" | "edit" | "create" | "delete" | "shell" | "other", pathOrCmd?: string): string {
    const t = pathOrCmd ? shortPath(pathOrCmd) || pathOrCmd.slice(0, 64) : "";
    switch (kind) {
      case "write":
      case "edit":
        return t ? `${t} 변경을 검토해 주세요` : "변경 사항을 검토해 주세요";
      case "create":
        return t ? `${t} 생성을 확인해 주세요` : "파일 생성을 확인해 주세요";
      case "delete":
        return t ? `${t} 삭제를 확인해 주세요` : "삭제를 확인해 주세요";
      case "shell":
        return t ? `명령 실행을 확인해 주세요: ${t}` : "명령 실행을 확인해 주세요";
      default:
        return "승인을 기다리는 중…";
    }
  }

  /** After finishing one file, announce the next plan item */
  static nextFromPlan(
    tasks: Array<{ title: string; status: string; filePath?: string }>,
    justFinishedPath?: string
  ): string | null {
    const next = tasks.find(
      (t) => t.status === "pending" || t.status === "in-progress"
    );
    if (!next) return null;
    const file = next.filePath ? shortPath(next.filePath) : "";
    if (justFinishedPath) {
      const done = shortPath(justFinishedPath);
      if (file) return `${done || "이 파일"} 끝. 이어서 ${file} — ${next.title}`;
      return `${done || "이 단계"} 끝. 다음: ${next.title}`;
    }
    return file ? `다음: ${file} — ${next.title}` : `다음: ${next.title}`;
  }

  /** Pull a one-line human note from model prose (no tool XML) */
  static extractNarration(content: string): string | null {
    if (!content) return null;
    let text = content
      .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .replace(/```[\s\S]*?```/g, "")
      .replace(/\{[\s\S]*"name"\s*:[\s\S]*\}/g, "")
      .replace(/<tool_call[\s\S]*?(<\/tool_call>|$)/gi, "")
      .replace(/<\/?done>/gi, "")
      .trim();
    if (!text) return null;
    // First meaningful line
    const line = text
      .split(/\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 8 && l.length <= 160 && !l.startsWith("<"));
    return line || null;
  }
}
