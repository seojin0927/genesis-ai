import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { ProjectManager } from "../project/projectManager";

const RULE_FILES = ["AGENTS.md", ".cursorrules", "CLAUDE.md"];
const MAX_CHARS = 6000;

/**
 * Load project coding rules for injection into the agent system prompt.
 */
export async function loadProjectRules(projectRoot?: string | null): Promise<string> {
  const root = projectRoot || ProjectManager.getActiveRoot();
  if (!root) return "";

  const chunks: string[] = [];

  for (const name of RULE_FILES) {
    try {
      const abs = PathResolver.resolvePath(name, root);
      const body = await FileSystemService.readFile(abs);
      if (body.trim()) {
        chunks.push(`### ${name}\n${body.trim()}`);
      }
    } catch {
      /* optional */
    }
  }

  // Optional .cursor/rules/*.mdc — list directory if present
  try {
    const rulesDir = PathResolver.resolvePath(".cursor/rules", root);
    const entries = await FileSystemService.listDirectory(rulesDir);
    for (const e of entries) {
      if (e.is_dir) continue;
      if (!/\.(md|mdc|txt)$/i.test(e.name)) continue;
      try {
        const body = await FileSystemService.readFile(
          PathResolver.resolvePath(`.cursor/rules/${e.name}`, root)
        );
        if (body.trim()) chunks.push(`### .cursor/rules/${e.name}\n${body.trim()}`);
      } catch {
        /* skip */
      }
    }
  } catch {
    /* no .cursor/rules */
  }

  if (chunks.length === 0) return "";
  let text = chunks.join("\n\n");
  if (text.length > MAX_CHARS) {
    text = text.slice(0, MAX_CHARS) + "\n\n[Project rules truncated]";
  }
  return `\n\n## PROJECT RULES (from repo — obey)\n${text}\n`;
}
