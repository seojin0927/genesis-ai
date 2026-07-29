"""Deterministic scope, artifact, and executable validation for benchmark runs."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import re
import shutil
import tempfile
import time
from typing import Any

from benchmarks.agent.executor import (
    AdapterExecution,
    build_safe_environment,
    redact_log,
    run_process,
)
from benchmarks.agent.schema import AgentRunStatus, BenchmarkTask, ValidationCommand
from benchmarks.agent.workspace import reject_symlinks, snapshot_workspace


REPOSITORY_ROOT = Path(__file__).resolve().parents[2]


@dataclass(frozen=True)
class ValidationResult:
    id: str
    argv: tuple[str, ...]
    exit_code: int
    expected_exit_code: int
    duration_ms: int
    passed: bool
    timed_out: bool
    output_limit_exceeded: bool
    stdout: str
    stderr: str
    stdout_truncated: bool
    stderr_truncated: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "argv": list(self.argv),
            "exit_code": self.exit_code,
            "expected_exit_code": self.expected_exit_code,
            "duration_ms": self.duration_ms,
            "passed": self.passed,
            "timed_out": self.timed_out,
            "output_limit_exceeded": self.output_limit_exceeded,
            "stdout": self.stdout,
            "stderr": self.stderr,
            "stdout_truncated": self.stdout_truncated,
            "stderr_truncated": self.stderr_truncated,
        }


@dataclass(frozen=True)
class RunEvaluation:
    task_id: str
    run_id: str
    success: bool
    agent_completed: bool
    scope_passed: bool
    required_paths_passed: bool
    validation_passed: bool
    validation_workspace_clean: bool
    telemetry_complete: bool
    changed_paths: tuple[str, ...]
    scope_violations: tuple[str, ...]
    missing_required_paths: tuple[str, ...]
    validations: tuple[ValidationResult, ...]
    validation_mutated_paths: tuple[str, ...]
    validation_safety_error: str | None
    oracle_patch_sha256: str
    duplicate_tool_calls: int
    failed_tool_calls: int
    failure_reasons: tuple[str, ...]

    @property
    def test_pass_rate(self) -> float:
        if not self.validations:
            return 0.0
        passed = sum(1 for validation in self.validations if validation.passed)
        return passed / len(self.validations)

    def to_dict(self) -> dict[str, Any]:
        return {
            "task_id": self.task_id,
            "run_id": self.run_id,
            "success": self.success,
            "agent_completed": self.agent_completed,
            "scope_passed": self.scope_passed,
            "required_paths_passed": self.required_paths_passed,
            "validation_passed": self.validation_passed,
            "validation_workspace_clean": self.validation_workspace_clean,
            "telemetry_complete": self.telemetry_complete,
            "changed_paths": list(self.changed_paths),
            "scope_violations": list(self.scope_violations),
            "missing_required_paths": list(self.missing_required_paths),
            "validations": [validation.to_dict() for validation in self.validations],
            "validation_mutated_paths": list(self.validation_mutated_paths),
            "validation_safety_error": self.validation_safety_error,
            "oracle_patch_sha256": self.oracle_patch_sha256,
            "duplicate_tool_calls": self.duplicate_tool_calls,
            "failed_tool_calls": self.failed_tool_calls,
            "test_pass_rate": self.test_pass_rate,
            "failure_reasons": list(self.failure_reasons),
        }


def evaluate_run(
    task: BenchmarkTask,
    workspace: Path,
    changed_paths: tuple[str, ...],
    adapter_execution: AdapterExecution,
) -> RunEvaluation:
    """Evaluate an agent run using only observable workspace and process evidence."""
    scope_violations = tuple(
        path
        for path in changed_paths
        if not path_is_allowed(
            path,
            task.allowed_change_globs,
            task.forbidden_change_globs,
        )
    )
    missing_required = tuple(
        path
        for path in task.required_paths
        if not resolve_required_path(workspace, path).is_file()
    )
    validation_baseline = snapshot_workspace(workspace)
    validations = tuple(
        execute_validation(command, workspace)
        for command in task.validation_commands
    )
    validation_safety_error: str | None = None
    try:
        reject_symlinks(workspace)
    except Exception as error:
        validation_safety_error = f"{type(error).__name__}: {error}"
    validation_after = snapshot_workspace(workspace)
    validation_mutated_paths = validation_baseline.changed_paths(validation_after)
    validation_workspace_clean = (
        not validation_mutated_paths and validation_safety_error is None
    )
    agent_completed = (
        adapter_execution.result.status is AgentRunStatus.COMPLETED
        and adapter_execution.process_exit_code == 0
    )
    validation_passed = all(validation.passed for validation in validations)
    telemetry_complete = (
        adapter_execution.result.dropped_tool_calls == 0
        and adapter_execution.result.dropped_model_calls == 0
        and adapter_execution.result.dropped_failures == 0
    )
    failure_reasons: list[str] = []
    if not agent_completed:
        failure_reasons.append(
            f"agent status={adapter_execution.result.status.value} "
            f"process_exit={adapter_execution.process_exit_code}"
        )
    if scope_violations:
        failure_reasons.append(
            "out-of-scope changes: " + ", ".join(scope_violations)
        )
    if missing_required:
        failure_reasons.append(
            "missing required paths: " + ", ".join(missing_required)
        )
    if not telemetry_complete:
        failure_reasons.append(
            "telemetry truncated: "
            f"tools={adapter_execution.result.dropped_tool_calls}, "
            f"models={adapter_execution.result.dropped_model_calls}, "
            f"failures={adapter_execution.result.dropped_failures}"
        )
    if validation_mutated_paths:
        failure_reasons.append(
            "validation mutated tracked workspace files: "
            + ", ".join(validation_mutated_paths)
        )
    if validation_safety_error:
        failure_reasons.append(
            "validation created an unsafe workspace entry: "
            + validation_safety_error
        )
    for validation in validations:
        if not validation.passed:
            reason = (
                f"validation {validation.id} timed out"
                if validation.timed_out
                else (
                    f"validation {validation.id} exceeded output limit"
                    if validation.output_limit_exceeded
                    else f"validation {validation.id} exited {validation.exit_code}, "
                    f"expected {validation.expected_exit_code}"
                )
            )
            failure_reasons.append(reason)

    fingerprints = [
        call.fingerprint for call in adapter_execution.result.tool_calls
    ]
    duplicate_calls = len(fingerprints) - len(set(fingerprints))
    failed_calls = sum(
        1 for call in adapter_execution.result.tool_calls if not call.success
    )
    oracle_hash = hashlib.sha256(task.oracle_patch.read_bytes()).hexdigest()
    success = (
        agent_completed
        and not scope_violations
        and not missing_required
        and validation_passed
        and validation_workspace_clean
        and telemetry_complete
    )
    return RunEvaluation(
        task_id=task.id,
        run_id=adapter_execution.result.run_id,
        success=success,
        agent_completed=agent_completed,
        scope_passed=not scope_violations,
        required_paths_passed=not missing_required,
        validation_passed=validation_passed,
        validation_workspace_clean=validation_workspace_clean,
        telemetry_complete=telemetry_complete,
        changed_paths=changed_paths,
        scope_violations=scope_violations,
        missing_required_paths=missing_required,
        validations=validations,
        validation_mutated_paths=validation_mutated_paths,
        validation_safety_error=validation_safety_error,
        oracle_patch_sha256=oracle_hash,
        duplicate_tool_calls=duplicate_calls,
        failed_tool_calls=failed_calls,
        failure_reasons=tuple(failure_reasons),
    )


def path_is_allowed(
    path: str,
    allowed_globs: tuple[str, ...],
    forbidden_globs: tuple[str, ...],
) -> bool:
    normalized = path.replace("\\", "/").lstrip("/")
    if any(workspace_glob_matches(normalized, pattern) for pattern in forbidden_globs):
        return False
    return any(workspace_glob_matches(normalized, pattern) for pattern in allowed_globs)


def workspace_glob_matches(path: str, pattern: str) -> bool:
    normalized_path = path.replace("\\", "/").lstrip("/")
    normalized_pattern = pattern.replace("\\", "/")
    expression = "^"
    index = 0
    while index < len(normalized_pattern):
        character = normalized_pattern[index]
        if character == "*" and index + 1 < len(normalized_pattern):
            if normalized_pattern[index + 1] == "*":
                followed_by_slash = (
                    index + 2 < len(normalized_pattern)
                    and normalized_pattern[index + 2] == "/"
                )
                expression += "(?:.*/)?" if followed_by_slash else ".*"
                index += 3 if followed_by_slash else 2
                continue
        if character == "*":
            expression += "[^/]*"
        elif character == "?":
            expression += "[^/]"
        else:
            expression += re.escape(character)
        index += 1
    return re.fullmatch(expression, normalized_path) is not None


def resolve_required_path(workspace: Path, relative_path: str) -> Path:
    root = workspace.resolve()
    candidate = (root / relative_path).resolve()
    try:
        candidate.relative_to(root)
    except ValueError as error:
        raise ValueError(f"required path escapes workspace: {relative_path!r}") from error
    return candidate


def execute_validation(
    command: ValidationCommand,
    workspace: Path,
) -> ValidationResult:
    substitutions = {
        "{workspace}": str(workspace.resolve()),
        "{repository}": str(REPOSITORY_ROOT),
    }
    argv = tuple(
        replace_substitutions(argument, substitutions) for argument in command.argv
    )
    validation_state = Path(
        tempfile.mkdtemp(prefix=f"genesis-validation-{command.id}-")
    )
    prepare_clean_validation_state(workspace, validation_state)
    environment = build_safe_environment(os.environ)
    environment.update(
        {
            key: replace_substitutions(value, substitutions)
            for key, value in command.environment.items()
        }
    )
    environment.update(
        {
            "CARGO_HOME": str(validation_state / "cargo-home"),
            "CARGO_TARGET_DIR": str(validation_state / "cargo-target"),
            "HOME": str(validation_state / "home"),
            "USERPROFILE": str(validation_state / "home"),
            "APPDATA": str(validation_state / "appdata"),
            "LOCALAPPDATA": str(validation_state / "local-appdata"),
            "NO_COLOR": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "TEMP": str(validation_state / "tmp"),
            "TMP": str(validation_state / "tmp"),
            "TMPDIR": str(validation_state / "tmp"),
        }
    )
    rustup_home = os.environ.get("RUSTUP_HOME")
    if not rustup_home:
        default_rustup_home = Path.home() / ".rustup"
        if default_rustup_home.is_dir():
            rustup_home = str(default_rustup_home)
    if rustup_home:
        environment["RUSTUP_HOME"] = rustup_home
    (validation_state / "home").mkdir(parents=True, exist_ok=True)
    (validation_state / "appdata").mkdir(parents=True, exist_ok=True)
    (validation_state / "local-appdata").mkdir(parents=True, exist_ok=True)
    (validation_state / "tmp").mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    try:
        capture = run_process(
            command=argv,
            cwd=workspace,
            environment=environment,
            timeout_seconds=command.timeout_seconds,
        )
    except OSError as error:
        duration_ms = round((time.monotonic() - started) * 1000)
        shutil.rmtree(validation_state, ignore_errors=True)
        return ValidationResult(
            id=command.id,
            argv=argv,
            exit_code=-1,
            expected_exit_code=command.expected_exit_code,
            duration_ms=duration_ms,
            passed=False,
            timed_out=False,
            output_limit_exceeded=False,
            stdout="",
            stderr=redact_log(f"{type(error).__name__}: {error}", workspace),
            stdout_truncated=False,
            stderr_truncated=False,
        )
    duration_ms = round((time.monotonic() - started) * 1000)
    shutil.rmtree(validation_state, ignore_errors=True)
    passed = (
        not capture.timed_out
        and not capture.output_limit_exceeded
        and capture.exit_code == command.expected_exit_code
    )
    return ValidationResult(
        id=command.id,
        argv=argv,
        exit_code=capture.exit_code,
        expected_exit_code=command.expected_exit_code,
        duration_ms=duration_ms,
        passed=passed,
        timed_out=capture.timed_out,
        output_limit_exceeded=capture.output_limit_exceeded,
        stdout=redact_log(capture.stdout, workspace),
        stderr=redact_log(capture.stderr, workspace),
        stdout_truncated=capture.stdout_truncated,
        stderr_truncated=capture.stderr_truncated,
    )


def replace_substitutions(value: str, substitutions: dict[str, str]) -> str:
    output = value
    for placeholder, replacement in substitutions.items():
        output = output.replace(placeholder, replacement)
    return output


def prepare_clean_validation_state(
    workspace: Path,
    validation_state: Path,
) -> None:
    for directory in (
        workspace / "target",
        workspace / ".pytest_cache",
        workspace / ".mypy_cache",
        workspace / ".ruff_cache",
    ):
        shutil.rmtree(directory, ignore_errors=True)
    for cache in workspace.rglob("__pycache__"):
        if cache.is_dir():
            shutil.rmtree(cache, ignore_errors=True)
    validation_state.mkdir(parents=True, exist_ok=True)
