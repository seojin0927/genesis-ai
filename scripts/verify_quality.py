"""Run the repository's deterministic TypeScript, Python, corpus, and Rust gates."""

from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


ROOT = Path(__file__).resolve().parents[1]
NPM = "npm.cmd" if os.name == "nt" else "npm"


@dataclass(frozen=True)
class Check:
    name: str
    command: tuple[str, ...]
    cwd: Path
    timeout_seconds: int


CHECKS = (
    Check(
        name="frontend unit tests",
        command=(NPM, "run", "test:run"),
        cwd=ROOT / "genesis",
        timeout_seconds=300,
    ),
    Check(
        name="frontend typecheck and production build",
        command=(NPM, "run", "build"),
        cwd=ROOT / "genesis",
        timeout_seconds=300,
    ),
    Check(
        name="benchmark harness and corpus",
        command=(
            sys.executable,
            "-m",
            "pytest",
            "benchmarks/agent/tests",
            "-q",
        ),
        cwd=ROOT,
        timeout_seconds=900,
    ),
    Check(
        name="backend lightweight regression tests",
        command=(
            sys.executable,
            "-m",
            "pytest",
            "tests/test_engine_imports.py",
            "tests/test_scheduler.py",
            "tests/test_inference_cancellation.py",
            "-q",
        ),
        cwd=ROOT / "genesis_ai",
        timeout_seconds=300,
    ),
    Check(
        name="Tauri Rust check",
        command=("cargo", "check", "--locked"),
        cwd=ROOT / "genesis" / "src-tauri",
        timeout_seconds=900,
    ),
)


def main() -> int:
    failures: list[tuple[str, str]] = []
    suite_started = time.monotonic()
    for index, check in enumerate(CHECKS, start=1):
        print(f"\n[{index}/{len(CHECKS)}] {check.name}", flush=True)
        started = time.monotonic()
        return_code: int | None = None
        failure_detail: str | None = None
        process: subprocess.Popen[bytes] | None = None
        try:
            process = subprocess.Popen(
                list(check.command),
                cwd=check.cwd,
                shell=False,
                stdin=subprocess.DEVNULL,
                creationflags=(
                    subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
                ),
                start_new_session=os.name != "nt",
            )
            return_code = process.wait(timeout=check.timeout_seconds)
        except subprocess.TimeoutExpired:
            failure_detail = f"timeout after {check.timeout_seconds}s"
            if process is not None:
                terminate_process_tree(process)
        except KeyboardInterrupt:
            if process is not None:
                terminate_process_tree(process)
            raise
        except OSError as error:
            failure_detail = f"{type(error).__name__}: {error}"
        elapsed = time.monotonic() - started
        if return_code == 0 and failure_detail is None:
            print(f"[PASS] {check.name} ({elapsed:.2f}s)", flush=True)
        else:
            detail = failure_detail or f"exit {return_code}"
            print(
                f"[FAIL] {check.name} {detail} ({elapsed:.2f}s)",
                flush=True,
            )
            failures.append((check.name, detail))

    total = time.monotonic() - suite_started
    if failures:
        print(f"\nQuality verification failed after {total:.2f}s:", file=sys.stderr)
        for name, detail in failures:
            print(f"- {name}: {detail}", file=sys.stderr)
        return 1
    print(f"\nAll quality gates passed in {total:.2f}s.", flush=True)
    return 0


def terminate_process_tree(process: subprocess.Popen[bytes]) -> None:
    if process.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            check=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    else:
        try:
            os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=5)
        except (ProcessLookupError, subprocess.TimeoutExpired):
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


if __name__ == "__main__":
    raise SystemExit(main())
