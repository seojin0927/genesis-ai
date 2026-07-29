import {
  assessImplementQuality,
  assessModuleQuality,
  getPlaceholderExcerpt,
  looksLikeEmptyStubComponent,
} from "./completionGates";
import type { ManifestRole } from "./fileManifest";
import type { QualityTier } from "./qualityTier";

export interface MutationCandidateIssue {
  code:
    | "EMPTY_CONTENT"
    | "PROTOCOL_CONTENT"
    | "PLACEHOLDER_CONTENT"
    | "INCOMPLETE_BODY"
    | "QUALITY_REJECTED";
  message: string;
  excerpt?: string;
  pattern?: string;
}

export interface MutationCandidateResult {
  accepted: boolean;
  issues: MutationCandidateIssue[];
}

export interface MutationCandidateInput {
  path: string;
  content: string;
  intent: string;
  request: string;
  tier: QualityTier;
  role?: ManifestRole;
}

const PROTOCOL_MARKUP_RE =
  /<\/?(?:tool_call|arg|done)\b|<!\[CDATA\[|\]\]>/i;
const EXPLICIT_INCOMPLETE_RE =
  /(?:add|initialize|insert|implement|place|put|write)\s+(?:your\s+)?[^.\n]{1,100}\s+here|business\s+logic\s+here|\bTODO\b|\bFIXME\b|implement\s+later|not\s+implemented|여기에\s*.{0,50}(?:추가|구현)|코드\s*추가/i;
const COMMENT_ONLY_REQUIRED_BODY_RE =
  /(?:export\s+(?:default\s+)?function\s+\w+\s*\([^)]*\)|\b(?:handle|initialize|init|update|render|tick|start|execute|run)\w*\s*\([^)]*\))\s*(?::[^{]+)?\{\s*(?:(?:\/\/[^\n]*(?:\n|$))|(?:\/\*[\s\S]*?\*\/))+\s*\}/im;
const EMPTY_REQUIRED_BODY_RE =
  /(?:export\s+(?:default\s+)?function\s+\w+\s*\([^)]*\)|\b(?:handle|initialize|init|update|render|tick|start|execute|run)\w*\s*\([^)]*\))\s*(?::[^{]+)?\{\s*\}/im;

export function shouldDiscardMutationPreview(content: string): boolean {
  return (
    PROTOCOL_MARKUP_RE.test(content) ||
    EXPLICIT_INCOMPLETE_RE.test(content) ||
    COMMENT_ONLY_REQUIRED_BODY_RE.test(content) ||
    EMPTY_REQUIRED_BODY_RE.test(content)
  );
}

export function isPreservableExistingImplementation(
  path: string,
  content: string
): boolean {
  if (!content.trim() || shouldDiscardMutationPreview(content)) return false;
  const codeLines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !line.startsWith("//") &&
        !line.startsWith("/*") &&
        !line.startsWith("*")
    );
  if (/\.css$/i.test(path)) {
    return content.trim().length >= 40 && /[^{}]+\{[^{}]+\}/s.test(content);
  }
  if (/\.json$/i.test(path)) {
    try {
      const parsed = JSON.parse(content);
      return parsed !== null && typeof parsed === "object";
    } catch {
      return false;
    }
  }
  const hasDeclaration =
    /\b(?:export|class|function|interface|type|enum|const|let|var|def|struct|trait|fn|func)\b/m.test(
      content
    );
  return codeLines.length >= 4 && hasDeclaration;
}

export function validateMutationCandidate(
  input: MutationCandidateInput
): MutationCandidateResult {
  const issues: MutationCandidateIssue[] = [];
  const content = input.content || "";
  if (!content.trim()) {
    issues.push({
      code: "EMPTY_CONTENT",
      message: `"${input.path}" has no implementation content.`,
    });
  }
  if (PROTOCOL_MARKUP_RE.test(content)) {
    issues.push({
      code: "PROTOCOL_CONTENT",
      message: `"${input.path}" contains tool protocol markup instead of source code.`,
    });
  }
  const stubMatch = getPlaceholderExcerpt(content);
  if (stubMatch) {
    issues.push({
      code: "PLACEHOLDER_CONTENT",
      message: `"${input.path}" still contains a placeholder or incomplete implementation.`,
      excerpt: stubMatch.excerpt,
      pattern: stubMatch.match,
    });
  } else if (looksLikeEmptyStubComponent(content, /\.(tsx?|jsx?)$/i.test(input.path))) {
    issues.push({
      code: "PLACEHOLDER_CONTENT",
      message: `"${input.path}" appears to be an empty stub component.`,
    });
  }
  if (
    COMMENT_ONLY_REQUIRED_BODY_RE.test(content) ||
    EMPTY_REQUIRED_BODY_RE.test(content)
  ) {
    issues.push({
      code: "INCOMPLETE_BODY",
      message: `"${input.path}" contains a required function with no executable implementation.`,
    });
  }

  if (
    issues.length === 0 &&
    input.intent === "implement" &&
    input.role === "create"
  ) {
    const quality = /\.(tsx|jsx)$/i.test(input.path)
      ? assessImplementQuality(
          input.path,
          content,
          input.intent,
          input.request,
          input.tier
        )
      : assessModuleQuality(
          input.path,
          content,
          input.intent,
          input.request,
          input.tier
        );
    if (!quality.pass) {
      issues.push({
        code: "QUALITY_REJECTED",
        message:
          quality.reason ||
          `"${input.path}" does not satisfy its implementation contract.`,
      });
    }
  }

  return { accepted: issues.length === 0, issues };
}

export function assertMutationCandidate(
  input: MutationCandidateInput
): MutationCandidateResult {
  const result = validateMutationCandidate(input);
  if (!result.accepted) {
    const messages = result.issues.map((issue) => {
      let msg = `${issue.code}: ${issue.message}`;
      if (issue.excerpt) msg += `\n[Excerpt: "${issue.excerpt}"]`;
      if (issue.pattern) msg += ` (Matched pattern: ${issue.pattern})`;
      return msg;
    });
    throw new Error(`[CANDIDATE_REJECTED] ${messages.join(" | ")}`);
  }
  return result;
}
