const PROTECTED_TEXT_EXTENSION =
  /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|kts|swift|c|cc|cpp|cxx|h|hpp|cs|php|rb|vue|svelte|css|scss|sass|less|html?|json|ya?ml|toml|sql|sh|ps1)$/i;

const SCAFFOLD_MARKERS = [
  "GENESIS_ELITE_SCAFFOLD",
  "types skeleton",
  "store skeleton",
  "barrel skeleton",
  "engine skeleton",
  "module skeleton",
];

function nonBlankLines(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function isKnownScaffold(content: string): boolean {
  const compact = content.trim();
  if (!compact) return true;
  if (SCAFFOLD_MARKERS.some((marker) => compact.includes(marker))) return true;
  return (
    /^export\s*\{\s*\};?$/s.test(compact) ||
    /^export\s+function\s+\w+\([^)]*\)\s*\{\s*return\s+null;?\s*\}$/s.test(
      compact
    )
  );
}

function declarationNames(content: string): Set<string> {
  const names = new Set<string>();
  const patterns = [
    /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/g,
    /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm,
    /^\s*class\s+([A-Za-z_]\w*)/gm,
    /\b(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|type|const|static)\s+([A-Za-z_]\w*)/g,
    /\b(?:func|type)\s+([A-Za-z_]\w*)/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      names.add(match[1]);
    }
  }
  return names;
}

export function assertSafeFileMutation(
  path: string,
  originalContent: string,
  nextContent: string,
  operation: string
): void {
  if (!PROTECTED_TEXT_EXTENSION.test(path)) return;

  if (!nextContent.trim()) {
    throw new Error(
      `[EMPTY_SOURCE_WRITE] Refusing ${operation} because it would leave ${path} empty. ` +
        "Use delete_file when deletion is intentional."
    );
  }

  if (!originalContent.trim() || isKnownScaffold(originalContent)) return;

  const originalLines = nonBlankLines(originalContent);
  const nextLines = nonBlankLines(nextContent);
  const removedLines = Math.max(0, originalLines.length - nextLines.length);
  const lineRatio =
    originalLines.length === 0 ? 1 : nextLines.length / originalLines.length;
  const charRatio =
    originalContent.length === 0
      ? 1
      : nextContent.length / originalContent.length;

  const originalDeclarations = declarationNames(originalContent);
  const nextDeclarations = declarationNames(nextContent);
  const retainedDeclarations = [...originalDeclarations].filter((name) =>
    nextDeclarations.has(name)
  ).length;
  const declarationRatio =
    originalDeclarations.size === 0
      ? 1
      : retainedDeclarations / originalDeclarations.size;

  const severeLineLoss =
    originalLines.length >= 12 && removedLines >= 8 && lineRatio < 0.45;
  const severeCharacterLoss =
    originalContent.length >= 400 && charRatio < 0.4;
  const severeDeclarationLoss =
    originalDeclarations.size >= 3 &&
    declarationRatio < 0.5 &&
    lineRatio < 0.8;

  if (
    severeLineLoss ||
    severeCharacterLoss ||
    severeDeclarationLoss
  ) {
    throw new Error(
      `[DESTRUCTIVE_REWRITE] Refusing ${operation} for ${path}: ` +
        `${originalLines.length}→${nextLines.length} nonblank lines, ` +
        `${originalDeclarations.size}→${retainedDeclarations} retained declarations. ` +
        "Read the latest file and use edit_file, patch_file, or replace_lines for a scoped change."
    );
  }
}
