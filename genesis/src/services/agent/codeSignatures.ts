/**
 * Minimal signature/skeleton extraction (inspired by context_architecture ContextCompressor).
 * Used by ContextBuilder L2 for SLM-friendly related-file summaries.
 */
export function extractCodeSignatures(content: string, maxLines = 40): string {
  const lines = content.split("\n");
  const sigs: string[] = [];
  const re =
    /^(export\s+)?(async\s+)?(function|class|interface|type|const|let|def|pub\s+(fn|struct|enum|trait))\b/;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (re.test(trimmed) || /^export\s+\{/.test(trimmed)) {
      sigs.push(`${i + 1}: ${trimmed.slice(0, 120)}`);
      if (sigs.length >= maxLines) break;
    }
  }
  if (sigs.length === 0) {
    return lines.slice(0, Math.min(20, lines.length)).join("\n");
  }
  return sigs.join("\n");
}
