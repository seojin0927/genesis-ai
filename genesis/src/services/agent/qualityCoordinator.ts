import { ExecutionPlan, ProjectStack } from "./planner";
import { QualityTier } from "./qualityTier";
import { assertEliteModuleQuality, assertElitePerf, assertEliteDoneContract } from "./eliteGates";
import { contentLooksLikeStub, assertManifestComplete } from "./completionGates";
import { findUnwiredModules } from "./implementPhase";
import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { RunTransaction } from "./runTransaction";

export type IssueSeverity = "error" | "warn";

export interface QualityIssue {
  code: string;
  path: string;
  stage: "manifest" | "mutation" | "stub" | "wiring" | "diagnostics" | "performance" | "contract";
  severity: IssueSeverity;
  repairable: boolean;
  evidenceHash?: string;
  message: string;
}

export interface QualityVerificationReport {
  pass: boolean;
  issues: QualityIssue[];
}

export class QualityCoordinator {
  static async buildReport(
    plan: ExecutionPlan,
    changedFiles: string[],
    projectRoot: string,
    tier: QualityTier,
    stack: ProjectStack,
    opts?: {
      doneMessage?: string;
      diagnostics?: any[]; // Simplified for placeholder
      intent?: string;
      userGoal?: string;
    }
  ): Promise<QualityVerificationReport> {
    const issues: QualityIssue[] = [];

    // 0. Manifest & Reachability Checks (Pass A equivalency)
    let manifestCheck = { pass: true, missing: [] as string[], stubs: [] as string[] };
    try {
      manifestCheck = await assertManifestComplete(
        plan,
        projectRoot,
        (opts?.intent as any) || "implement",
        opts?.userGoal || "",
        tier
      );
    } catch (e: any) {
      issues.push({ code: "MANIFEST_ERROR", path: "global", stage: "manifest", severity: "error", repairable: true, message: `Manifest check failed: ${e.message}` });
    }

    if (!manifestCheck.pass) {
      for (const m of manifestCheck.missing) {
        issues.push({
          code: "MANIFEST_MISSING", path: m, stage: "manifest", severity: "error", repairable: true, message: `Required file is missing.`
        });
      }
      for (const s of manifestCheck.stubs) {
        issues.push({
          code: "MANIFEST_STUB", path: s, stage: "manifest", severity: "error", repairable: true, message: `File is an incomplete stub.`
        });
      }
    }

    const actualMutations = RunTransaction.getMutations().flatMap(m => m.paths);
    const allChangedFiles = [...new Set([...actualMutations, ...changedFiles])];

    try {
      const unwired = await findUnwiredModules(allChangedFiles, projectRoot);
      for (const w of unwired) {
        issues.push({
          code: "UNWIRED_MODULE", path: w, stage: "wiring", severity: "error", repairable: true, message: `Module is not wired into the application entry.`
        });
      }
    } catch (e: any) {
      issues.push({ code: "WIRING_ERROR", path: "global", stage: "wiring", severity: "error", repairable: true, message: `Wiring check failed: ${e.message}` });
    }

    // If Manifest or Wiring (Pass A) has errors, return early to enforce A -> B -> C
    if (issues.some((i) => i.severity === "error" && (i.stage === "manifest" || i.stage === "wiring"))) {
      return { pass: false, issues };
    }

    // 1. Stub & Mutation Checks (Pass A / B)
    for (const rel of allChangedFiles) {
      try {
        const abs = PathResolver.resolvePath(rel, projectRoot);
        const body = await FileSystemService.readFile(abs);

        if (contentLooksLikeStub(body, rel)) {
          issues.push({
            code: "STUB_CONTENT",
            path: rel,
            stage: "stub",
            severity: "error",
            repairable: true,
            message: `File contains stub/placeholder content.`,
          });
          continue;
        }

        const qr = assertEliteModuleQuality(rel, body, tier);
        if (!qr.pass) {
          issues.push({
            code: "LOW_QUALITY",
            path: rel,
            stage: "mutation",
            severity: "error",
            repairable: true,
            message: qr.reason || "Module quality failed",
          });
        }

        const perfSmells = assertElitePerf(rel, body);
        for (const smell of perfSmells) {
          issues.push({
            code: `PERF_${smell.pattern.toUpperCase()}`,
            path: rel,
            stage: "performance",
            severity: smell.severity,
            repairable: true,
            message: smell.detail,
          });
        }
      } catch {
        issues.push({
          code: "FILE_MISSING",
          path: rel,
          stage: "manifest",
          severity: "error",
          repairable: true,
          message: `File was not created.`,
        });
      }
    }

    // Enforce Pass A -> B -> C barrier
    if (issues.some((i) => i.severity === "error" && (i.stage === "stub" || i.stage === "mutation"))) {
      return { pass: false, issues };
    }

    // 2. Contract Checks (Pass C)
    let contractResult = { pass: true, failures: [] as string[] };
    try {
      contractResult = await assertEliteDoneContract(plan, projectRoot, tier, {
        elitePass: "C",
        doneMessage: opts?.doneMessage,
        stack,
      } as any);
    } catch (e: any) {
      contractResult = { pass: false, failures: [`Contract check failed: ${e.message}`] };
    }

    if (!contractResult.pass) {
      for (const fail of contractResult.failures) {
        issues.push({
          code: "CONTRACT_VIOLATION",
          path: "global",
          stage: "contract",
          severity: "error",
          repairable: true,
          message: fail,
        });
      }
    }

    // Diagnostics would go here if provided

    // Deduplicate issues by path + code to prevent spamming the model in one repair cycle
    const uniqueIssues: QualityIssue[] = [];
    const seen = new Set<string>();
    for (const issue of issues) {
      const key = `${issue.path}::${issue.code}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueIssues.push(issue);
      }
    }

    // If any error severity exists, pass = false
    const pass = !uniqueIssues.some((i) => i.severity === "error");

    return {
      pass,
      issues: uniqueIssues,
    };
  }
}
