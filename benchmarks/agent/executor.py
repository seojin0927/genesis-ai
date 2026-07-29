"""Real subprocess adapter for invoking an agent without shell interpolation."""

from __future__ import annotations

from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import time
from typing import Mapping, Protocol, Sequence

from benchmarks.agent.schema import (
    AgentAdapterResult,
    BenchmarkTask,
    SchemaError,
    load_adapter_result,
)


MAX_CAPTURE_BYTES = 2 * 1024 * 1024
ADAPTER_STARTUP_GRACE_SECONDS = 30.0
ADAPTER_PROVIDER_GRACE_CAP_SECONDS = 120.0
SENSITIVE_COMMAND_FLAGS = frozenset(
    {
        "--api-key",
        "--password",
        "--secret",
        "--token",
        "--access-token",
        "--refresh-token",
    }
)
SAFE_ENVIRONMENT_KEYS = frozenset(
    {
        "APPDATA",
        "DBUS_SESSION_BUS_ADDRESS",
        "DISPLAY",
        "HOME",
        "LANG",
        "LC_ALL",
        "LOCALAPPDATA",
        "PATH",
        "PATHEXT",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "TMPDIR",
        "USERPROFILE",
        "WAYLAND_DISPLAY",
        "WINDIR",
        "XDG_RUNTIME_DIR",
    }
)


class AgentExecutionError(RuntimeError):
    """Raised when the external adapter cannot produce a valid run result."""


@dataclass(frozen=True)
class AdapterExecution:
    result: AgentAdapterResult
    command: tuple[str, ...]
    process_exit_code: int
    process_duration_ms: int
    stdout: str
    stderr: str
    stdout_truncated: bool
    stderr_truncated: bool


class AgentAdapter(Protocol):
    def execute(
        self,
        task: BenchmarkTask,
        workspace: Path,
        run_id: str,
        artifact_directory: Path,
    ) -> AdapterExecution:
        """Execute one real agent run and return its structured result."""


class CommandAgentAdapter:
    """Invoke a user-supplied argv command implementing the adapter contract.

    The command receives request and output locations through both placeholders
    and environment variables. It must write a schema-valid JSON result file.
    No shell is used, so pipes, redirects, and command substitution are never
    interpreted by the benchmark harness.
    """

    def __init__(
        self,
        command: Sequence[str],
        model: str | None = None,
        base_environment: dict[str, str] | None = None,
    ) -> None:
        if not command or not all(isinstance(item, str) and item for item in command):
            raise ValueError("agent adapter command must be non-empty argv")
        self._command = tuple(command)
        self._model = model
        self._base_environment = (
            dict(base_environment)
            if base_environment is not None
            else build_safe_environment(os.environ)
        )

    def describe(self) -> dict[str, object]:
        return {
            "type": type(self).__name__,
            "command": list(redact_command(self._command)),
            "protocol_arguments": list(redact_command(self._command[1:])),
            "model": self._model,
        }

    def execute(
        self,
        task: BenchmarkTask,
        workspace: Path,
        run_id: str,
        artifact_directory: Path,
    ) -> AdapterExecution:
        artifact_directory.mkdir(parents=True, exist_ok=True)
        request_path = artifact_directory / "request.json"
        result_path = artifact_directory / "adapter-result.json"
        telemetry_path = artifact_directory / "telemetry.json"
        request = {
            "schema_version": 1,
            "run_id": run_id,
            "task_id": task.id,
            "model_request": task.prompt,
            "model": self._model,
            "workspace": str(workspace.resolve()),
            "result_path": str(result_path.resolve()),
            "telemetry_path": str(telemetry_path.resolve()),
            "timeout_seconds": task.agent_timeout_seconds,
            "allowed_change_globs": list(task.allowed_change_globs),
        }
        atomic_write_json(request_path, request)

        substitutions = {
            "{request}": str(request_path.resolve()),
            "{result}": str(result_path.resolve()),
            "{workspace}": str(workspace.resolve()),
            "{telemetry}": str(telemetry_path.resolve()),
            "{run_id}": run_id,
            "{task_id}": task.id,
        }
        command = tuple(
            substitutions.get(argument, argument) for argument in self._command
        )
        environment = dict(self._base_environment)
        environment.update(
            {
                "GENESIS_BENCH_REQUEST": str(request_path.resolve()),
                "GENESIS_BENCH_RESULT": str(result_path.resolve()),
                "GENESIS_BENCH_WORKSPACE": str(workspace.resolve()),
                "GENESIS_BENCH_TELEMETRY": str(telemetry_path.resolve()),
                "GENESIS_BENCH_RUN_ID": run_id,
                "GENESIS_BENCH_TASK_ID": task.id,
            }
        )

        started = time.monotonic()
        process_result = run_process(
            command=command,
            cwd=workspace,
            environment=environment,
            timeout_seconds=adapter_process_timeout_seconds(
                task.agent_timeout_seconds
            ),
        )
        duration_ms = round((time.monotonic() - started) * 1000)

        if process_result.timed_out:
            process_timeout = adapter_process_timeout_seconds(
                task.agent_timeout_seconds
            )
            raise AgentExecutionError(
                f"adapter process timed out after {process_timeout:.1f}s "
                f"(agent budget {task.agent_timeout_seconds:.1f}s)"
            )
        if process_result.output_limit_exceeded:
            raise AgentExecutionError(
                f"adapter exceeded the {MAX_CAPTURE_BYTES}-byte output limit"
            )
        if not result_path.is_file():
            raise AgentExecutionError(
                "adapter did not write GENESIS_BENCH_RESULT; "
                f"exit={process_result.exit_code}, "
                f"stderr={redact_log(process_result.stderr[-500:], workspace)}"
            )
        try:
            result = load_adapter_result(result_path)
        except SchemaError as error:
            raise AgentExecutionError(f"invalid adapter result: {error}") from error
        if result.run_id != run_id or result.task_id != task.id:
            raise AgentExecutionError(
                "adapter result identity mismatch: "
                f"expected run={run_id!r} task={task.id!r}, "
                f"received run={result.run_id!r} task={result.task_id!r}"
            )
        if result.error is not None:
            result = replace(
                result,
                error=redact_log(result.error, workspace),
            )

        return AdapterExecution(
            result=result,
            command=redact_command(command),
            process_exit_code=process_result.exit_code,
            process_duration_ms=duration_ms,
            stdout=redact_log(process_result.stdout, workspace),
            stderr=redact_log(process_result.stderr, workspace),
            stdout_truncated=process_result.stdout_truncated,
            stderr_truncated=process_result.stderr_truncated,
        )


@dataclass(frozen=True)
class ProcessCapture:
    exit_code: int
    stdout: str
    stderr: str
    stdout_truncated: bool
    stderr_truncated: bool
    timed_out: bool
    output_limit_exceeded: bool


def run_process(
    command: Sequence[str],
    cwd: Path,
    environment: dict[str, str],
    timeout_seconds: float,
) -> ProcessCapture:
    """Run argv directly and terminate the full process tree on timeout."""
    creation_flags = (
        subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
    )
    with tempfile.TemporaryFile() as stdout_file, tempfile.TemporaryFile() as stderr_file:
        process = subprocess.Popen(
            list(command),
            cwd=str(cwd),
            env=environment,
            stdin=subprocess.DEVNULL,
            stdout=stdout_file,
            stderr=stderr_file,
            shell=False,
            creationflags=creation_flags,
            start_new_session=os.name != "nt",
        )
        timed_out = False
        output_limit_exceeded = False
        deadline = time.monotonic() + timeout_seconds
        while process.poll() is None:
            if (
                os.fstat(stdout_file.fileno()).st_size > MAX_CAPTURE_BYTES
                or os.fstat(stderr_file.fileno()).st_size > MAX_CAPTURE_BYTES
            ):
                output_limit_exceeded = True
                terminate_process_tree(process)
                break
            if time.monotonic() >= deadline:
                timed_out = True
                terminate_process_tree(process)
                break
            time.sleep(0.02)
        if (
            os.fstat(stdout_file.fileno()).st_size > MAX_CAPTURE_BYTES
            or os.fstat(stderr_file.fileno()).st_size > MAX_CAPTURE_BYTES
        ):
            output_limit_exceeded = True
        if process.poll() is None:
            terminate_process_tree(process)
        exit_code = process.wait(timeout=10)

        stdout, stdout_truncated = read_capped(stdout_file)
        stderr, stderr_truncated = read_capped(stderr_file)
        return ProcessCapture(
            exit_code=exit_code,
            stdout=stdout,
            stderr=stderr,
            stdout_truncated=stdout_truncated,
            stderr_truncated=stderr_truncated,
            timed_out=timed_out,
            output_limit_exceeded=output_limit_exceeded,
        )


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
            shell=False,
        )
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=3)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def read_capped(stream: object) -> tuple[str, bool]:
    stream.seek(0)
    content = stream.read(MAX_CAPTURE_BYTES + 1)
    truncated = len(content) > MAX_CAPTURE_BYTES
    return content[:MAX_CAPTURE_BYTES].decode("utf-8", errors="replace"), truncated


def atomic_write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(
        json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True),
        encoding="utf-8",
    )
    os.replace(temporary, path)


def redact_command(command: Sequence[str]) -> tuple[str, ...]:
    redacted: list[str] = []
    hide_next = False
    for argument in command:
        if hide_next:
            redacted.append("[REDACTED]")
            hide_next = False
            continue
        lower = argument.lower()
        if lower in SENSITIVE_COMMAND_FLAGS:
            redacted.append(argument)
            hide_next = True
            continue
        matched_flag = next(
            (
                flag
                for flag in SENSITIVE_COMMAND_FLAGS
                if lower.startswith(f"{flag}=")
            ),
            None,
        )
        if matched_flag:
            redacted.append(f"{argument[:len(matched_flag)]}=[REDACTED]")
            continue
        redacted.append(redact_log(argument))
    return tuple(redacted)


def redact_log(value: str, workspace: Path | None = None) -> str:
    redacted = re.sub(
        r"\b(Bearer|Basic)\s+[A-Za-z0-9+/._=-]{8,}",
        r"\1 [REDACTED]",
        value,
        flags=re.IGNORECASE,
    )
    redacted = re.sub(
        r"(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_-]{12,})",
        "[REDACTED]",
        redacted,
    )
    redacted = re.sub(
        r'(["\']?(?:api[-_]?key|password|secret|access[-_]?token)["\']?\s*[:=]\s*["\']?)[^"\',\s}]+',
        r"\1[REDACTED]",
        redacted,
        flags=re.IGNORECASE,
    )
    redacted = re.sub(r"\bAKIA[0-9A-Z]{16}\b", "[REDACTED]", redacted)
    redacted = re.sub(
        r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b",
        "[REDACTED]",
        redacted,
    )
    redacted = re.sub(
        r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b",
        "[REDACTED]",
        redacted,
    )
    redacted = re.sub(
        r"(https?://[^:/\s]+:)[^@\s]+@",
        r"\1[REDACTED]@",
        redacted,
        flags=re.IGNORECASE,
    )
    if workspace is not None:
        variants = {
            str(workspace.resolve()),
            str(workspace.resolve()).replace("\\", "/"),
        }
        for variant in sorted(variants, key=len, reverse=True):
            redacted = redacted.replace(variant, "[WORKSPACE]")
    redacted = re.sub(r"\b[A-Za-z]:\\[^\s\"'<>]+", "[PATH]", redacted)
    redacted = re.sub(
        r"/(?:Users|home|tmp|var/folders)/[^\s\"'<>]+",
        "[PATH]",
        redacted,
    )
    return redacted.replace("\x00", "")


def build_safe_environment(source: Mapping[str, str]) -> dict[str, str]:
    return {
        key: value
        for key, value in source.items()
        if key.upper() in SAFE_ENVIRONMENT_KEYS
    }


def adapter_process_timeout_seconds(agent_timeout_seconds: float) -> float:
    provider_grace = min(
        ADAPTER_PROVIDER_GRACE_CAP_SECONDS,
        agent_timeout_seconds * 0.5,
    )
    return agent_timeout_seconds + provider_grace + ADAPTER_STARTUP_GRACE_SECONDS
