import { describe, expect, it } from "vitest";
import { RunContinuityLedger } from "../runContinuity";

describe("RunContinuityLedger — master abort policy", () => {
  it("never terminals FILE_MISSING on App.tsx until write_file was attempted", () => {
    const ledger = new RunContinuityLedger();

    const first = ledger.decide({
      toolName: "read_file",
      path: "src/App.tsx",
      executionError: '[FILE_MISSING] Entry "src/App.tsx" does not exist yet.',
      loopCount: 5,
      intent: "implement",
      phase: "wire",
      maxRepairsPerTask: 2,
      canRepairTask: true,
      activeTaskPath: "src/App.tsx",
    });
    expect(first.terminal).toBe(false);
    expect(first.requestRepair).toBe(true);
    expect(first.suppressRepeatTerminal).toBe(true);
    expect(first.prescribedAction).toMatch(/write_file/);

    // Same error next loop — still no write attempt → still not terminal
    const second = ledger.decide({
      toolName: "edit_file",
      path: "src/App.tsx",
      executionError: '[FILE_MISSING] Entry "src/App.tsx" does not exist yet.',
      loopCount: 6,
      intent: "implement",
      phase: "wire",
      maxRepairsPerTask: 2,
      canRepairTask: true,
      activeTaskPath: "src/App.tsx",
    });
    expect(second.terminal).toBe(false);
    expect(second.prescribedAction).toMatch(/write_file/);
  });

  it("allows terminal only after write_file was attempted and still fails repeatedly", () => {
    const ledger = new RunContinuityLedger();
    ledger.noteAttempt("write_file", "src/App.tsx");

    // First recovery after write was attempted
    const d1 = ledger.decide({
      toolName: "write_file",
      path: "src/App.tsx",
      executionError: "[FILE_MISSING]: somehow still missing",
      loopCount: 3,
      intent: "implement",
      phase: "wire",
      maxRepairsPerTask: 2,
      canRepairTask: true,
    });
    expect(d1.terminal).toBe(false);
    expect(d1.requestRepair).toBe(true);

    // Exhaust actionable recoveries
    for (let loop = 4; loop <= 10; loop++) {
      ledger.decide({
        toolName: "write_file",
        path: "src/App.tsx",
        executionError: "[FILE_MISSING]: somehow still missing",
        loopCount: loop,
        intent: "implement",
        phase: "wire",
        maxRepairsPerTask: 2,
        canRepairTask: true,
      });
    }
    const last = ledger.decide({
      toolName: "write_file",
      path: "src/App.tsx",
      executionError: "[FILE_MISSING]: somehow still missing",
      loopCount: 11,
      intent: "implement",
      phase: "wire",
      maxRepairsPerTask: 2,
      canRepairTask: true,
    });
    expect(last.terminal).toBe(true);
    expect(last.terminalReason).toMatch(/FILE_MISSING/);
  });

  it("prescribes edit_file when write_file is blocked on an existing entry", () => {
    const ledger = new RunContinuityLedger();
    const d = ledger.decide({
      toolName: "write_file",
      path: "src/App.tsx",
      executionError:
        '[WIRE_REQUIRED] write_file on existing entry "src/App.tsx" is forbidden. Use edit_file.',
      loopCount: 2,
      intent: "implement",
      phase: "wire",
      maxRepairsPerTask: 3,
      canRepairTask: true,
    });
    expect(d.terminal).toBe(false);
    expect(d.requestRepair).toBe(true);
    expect(d.prescribedAction).toMatch(/edit_file|replace_lines/);
    expect(d.clearFingerprintPrefixes.some((p) => p.includes("edit_file"))).toBe(
      true
    );
  });

  it("terminals quality failures only when repair budget is exhausted", () => {
    const ledger = new RunContinuityLedger();
    const ok = ledger.decide({
      toolName: "write_file",
      path: "src/Feature.tsx",
      executionError: "[CANDIDATE_REJECTED] PLACEHOLDER_CONTENT",
      loopCount: 1,
      intent: "implement",
      phase: "create",
      maxRepairsPerTask: 3,
      canRepairTask: true,
      activeTaskPath: "src/Feature.tsx",
    });
    expect(ok.terminal).toBe(false);
    expect(ok.requestRepair).toBe(true);

    const dead = ledger.decide({
      toolName: "write_file",
      path: "src/Feature.tsx",
      executionError: "[CANDIDATE_REJECTED] PLACEHOLDER_CONTENT",
      loopCount: 2,
      intent: "implement",
      phase: "create",
      maxRepairsPerTask: 3,
      canRepairTask: false,
      activeTaskPath: "src/Feature.tsx",
    });
    expect(dead.terminal).toBe(true);
    expect(dead.terminalReason).toMatch(/품질 복구/);
  });

  it("clears recovery state after a successful write on the path", () => {
    const ledger = new RunContinuityLedger();
    ledger.decide({
      toolName: "read_file",
      path: "src/App.tsx",
      executionError: "[FILE_MISSING] missing",
      loopCount: 1,
      intent: "implement",
      phase: "wire",
      maxRepairsPerTask: 2,
      canRepairTask: true,
    });
    ledger.noteSuccess("write_file", "src/App.tsx");
    expect(ledger.hasSucceeded("write_file", "src/App.tsx")).toBe(true);
  });
});
