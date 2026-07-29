import type { QualityTier } from "./qualityTier";

export interface PathQualityContract {
  minimumCodeLines: number;
  summary: string;
}

export function getPathQualityContract(
  path: string,
  tier: QualityTier
): PathQualityContract {
  const normalized = path.replace(/\\/g, "/");
  const elite = tier === "elite";

  if (/\.css$/i.test(normalized)) {
    return {
      minimumCodeLines: 3,
      summary:
        "at least 3 non-comment rules/lines and 40 characters of real layout or visual styling",
    };
  }
  if (/\/types\.ts$/i.test(normalized)) {
    const minimumCodeLines = elite ? 10 : 5;
    return {
      minimumCodeLines,
      summary: `at least ${minimumCodeLines} non-comment lines exporting real interfaces, types, or enums`,
    };
  }
  if (/\/store\.ts$/i.test(normalized)) {
    const minimumCodeLines = elite ? 15 : 8;
    return {
      minimumCodeLines,
      summary:
        `at least ${minimumCodeLines} non-comment lines implementing typed state and executable actions ` +
        "with zustand/create, context/reducer, or equivalent get/set behavior",
    };
  }
  if (/\/engine\//i.test(normalized) && /\.ts$/i.test(normalized)) {
    const minimumCodeLines = elite ? 30 : 15;
    return {
      minimumCodeLines,
      summary:
        `at least ${minimumCodeLines} non-comment lines of simulation/render logic, ` +
        "or concrete requestAnimationFrame/WebGL/Three update and lifecycle APIs",
    };
  }
  if (/\.(tsx|jsx)$/i.test(normalized)) {
    return {
      minimumCodeLines: elite ? 80 : 40,
      summary:
        "typed props, real event/state behavior, styling, loading/error/empty handling, and accessibility; no static demo shell",
    };
  }
  if (/\.ts$/i.test(normalized)) {
    const minimumCodeLines = elite ? 8 : 5;
    return {
      minimumCodeLines,
      summary: `at least ${minimumCodeLines} non-comment lines with real exported declarations and executable domain logic`,
    };
  }
  if (/\.py$/i.test(normalized)) {
    if (normalized.endsWith("__init__.py")) {
      return {
        minimumCodeLines: elite ? 2 : 1,
        summary: "export APIs (e.g. from .foo import bar) or declare __all__",
      };
    }
    const minimumCodeLines = elite ? 4 : 2;
    return {
      minimumCodeLines,
      summary: `at least ${minimumCodeLines} non-comment lines of actual Python logic (must include def/class, docstrings and pass do not count)`,
    };
  }
  return {
    minimumCodeLines: 1,
    summary:
      "complete executable implementation appropriate to the file role, with validation and failure handling",
  };
}
