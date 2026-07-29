"""End-to-end benchmark orchestration with isolated repetitions and evidence."""

from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import datetime, timezone
from contextlib import contextmanager
import hashlib
import json
import os
import platform
from pathlib import Path
import time
import sys
from typing import Any, Iterable

from benchmarks.agent.corpus import validate_master_corpus_coverage
from benchmarks.agent.evaluator import RunEvaluation, evaluate_run
from benchmarks.agent.executor import (
    AdapterExecution,
    AgentAdapter,
    AgentExecutionError,
    atomic_write_json,
    redact_log,
)
from benchmarks.agent.metrics import RunMetric, aggregate_metrics, build_run_metric
from benchmarks.agent.schema import (
    AgentAdapterResult,
    AgentRunStatus,
    BenchmarkTask,
)
from benchmarks.agent.workspace import (
    create_isolated_workspace,
    reject_symlinks,
    snapshot_workspace,
    write_post_validation_evidence,
    write_workspace_evidence,
)


@dataclass(frozen=True)
class BenchmarkRunnerConfig:
    output_directory: Path
    repetitions: int = 3
    temporary_parent: Path | None = None
    require_master_coverage: bool = True
    allow_short_runs: bool = False
    suite_name: str = "legacy-single-loop-baseline"

    def validate(self) -> None:
        if self.repetitions < 1 or self.repetitions > 100:
            raise ValueError("repetitions must be in [1, 100]")
        if self.repetitions < 3 and not self.allow_short_runs:
            raise ValueError(
                "baseline measurements require at least 3 repetitions; "
                "use allow_short_runs only in harness tests"
            )
        if not self.suite_name.strip():
            raise ValueError("suite_name must be non-empty")


@dataclass(frozen=True)
class BenchmarkRunRecord:
    task: BenchmarkTask
    repetition: int
    execution: AdapterExecution
    evaluation: RunEvaluation
    metric: RunMetric
    harness_error: str | None
    artifact_directory: Path

    def to_dict(self) -> dict[str, Any]:
        result = self.execution.result
        return {
            "schema_version": 1,
            "task": {
                "id": self.task.id,
                "title": self.task.title,
                "language": self.task.language.value,
                "category": self.task.category.value,
                "tags": list(self.task.tags),
                "manifest": str(self.task.manifest_path),
            },
            "repetition": self.repetition,
            "adapter": {
                "result": {
                    "run_id": result.run_id,
                    "status": result.status.value,
                    "started_at_ms": result.started_at_ms,
                    "ended_at_ms": result.ended_at_ms,
                    "first_valid_edit_ms": result.first_valid_edit_ms,
                    "replans": result.replans,
                    "diagnostics_retries": result.diagnostics_retries,
                    "input_tokens": result.input_tokens,
                    "output_tokens": result.output_tokens,
                    "user_undo_count": result.user_undo_count,
                    "dropped_tool_calls": result.dropped_tool_calls,
                    "dropped_model_calls": result.dropped_model_calls,
                    "dropped_failures": result.dropped_failures,
                    "error": result.error,
                },
                "command": list(self.execution.command),
                "process_exit_code": self.execution.process_exit_code,
                "process_duration_ms": self.execution.process_duration_ms,
                "stdout": self.execution.stdout,
                "stderr": self.execution.stderr,
                "stdout_truncated": self.execution.stdout_truncated,
                "stderr_truncated": self.execution.stderr_truncated,
            },
            "evaluation": self.evaluation.to_dict(),
            "metric": self.metric.to_dict(),
            "harness_error": self.harness_error,
            "artifact_directory": str(self.artifact_directory),
        }


class BenchmarkRunner:
    def __init__(
        self,
        adapter: AgentAdapter,
        config: BenchmarkRunnerConfig,
    ) -> None:
        config.validate()
        self._adapter = adapter
        self._config = config

    def run(self, tasks: Iterable[BenchmarkTask]) -> dict[str, Any]:
        task_list = list(tasks)
        if not task_list:
            raise ValueError("benchmark suite requires at least one task")
        if self._config.require_master_coverage:
            validate_master_corpus_coverage(task_list)

        output = self._config.output_directory.resolve()
        output.mkdir(parents=True, exist_ok=True)
        with benchmark_output_lock(output):
            return self._run_locked(task_list, output)

    def _run_locked(
        self,
        task_list: list[BenchmarkTask],
        output: Path,
    ) -> dict[str, Any]:
        batch_started = datetime.now(timezone.utc)
        batch_id = batch_started.strftime("%Y%m%dT%H%M%S.%fZ")
        batch_directory = output / "batches" / batch_id
        batch_directory.mkdir(parents=True, exist_ok=False)
        reset_json_lines(output / "runs.jsonl")
        records: list[BenchmarkRunRecord] = []
        task_positions = {
            task.id: index for index, task in enumerate(task_list, start=1)
        }

        for repetition in range(1, self._config.repetitions + 1):
            offset = (repetition - 1) % len(task_list)
            ordered_tasks = task_list[offset:] + task_list[:offset]
            for task in ordered_tasks:
                task_index = task_positions[task.id]
                run_id = (
                    f"{batch_id}-{task_index:03d}-{task.id}-r{repetition:02d}"
                )
                artifact_directory = batch_directory / "runs" / run_id
                record = self._run_once(
                    task=task,
                    repetition=repetition,
                    run_id=run_id,
                    artifact_directory=artifact_directory,
                )
                records.append(record)
                atomic_write_json(
                    artifact_directory / "run-report.json",
                    record.to_dict(),
                )
                append_json_line(batch_directory / "runs.jsonl", record.to_dict())
                append_json_line(output / "runs.jsonl", record.to_dict())

        metrics = [record.metric for record in records]
        describe_adapter = getattr(self._adapter, "describe", None)
        adapter_metadata = (
            describe_adapter()
            if callable(describe_adapter)
            else {"type": type(self._adapter).__name__}
        )
        summary = {
            "schema_version": 1,
            "suite_name": self._config.suite_name,
            "batch_id": batch_id,
            "started_at": batch_started.isoformat(),
            "ended_at": datetime.now(timezone.utc).isoformat(),
            "repetitions": self._config.repetitions,
            "task_ids": [task.id for task in task_list],
            "batch_directory": str(batch_directory),
            "experiment": {
                "corpus_digest": corpus_digest(task_list),
                "harness_digest": benchmark_harness_digest(),
                "task_ids": [task.id for task in task_list],
                "repetitions": self._config.repetitions,
                "execution_order": [
                    {
                        "task_id": record.task.id,
                        "repetition": record.repetition,
                    }
                    for record in records
                ],
                "adapter": adapter_metadata,
                "runtime_providers": runtime_provider_identities(records),
                "environment": environment_manifest(),
            },
            "metrics": aggregate_metrics(metrics),
            "failed_runs": [
                {
                    "task_id": record.task.id,
                    "repetition": record.repetition,
                    "run_id": record.execution.result.run_id,
                    "failure_reasons": list(record.evaluation.failure_reasons),
                    "harness_error": record.harness_error,
                }
                for record in records
                if not record.evaluation.success
            ],
        }
        atomic_write_json(batch_directory / "summary.json", summary)
        atomic_write_json(output / "summary.json", summary)
        return summary

    def _run_once(
        self,
        task: BenchmarkTask,
        repetition: int,
        run_id: str,
        artifact_directory: Path,
    ) -> BenchmarkRunRecord:
        artifact_directory.mkdir(parents=True, exist_ok=True)
        with create_isolated_workspace(
            fixture_directory=task.fixture_directory,
            run_id=run_id,
            parent_directory=self._config.temporary_parent,
        ) as workspace:
            before = snapshot_workspace(workspace.root)
            harness_error: str | None = None
            started_at_ms = int(time.time() * 1000)
            try:
                execution = self._adapter.execute(
                    task=task,
                    workspace=workspace.root,
                    run_id=run_id,
                    artifact_directory=artifact_directory,
                )
            except Exception as error:
                harness_error = normalize_error(error)
                ended_at_ms = int(time.time() * 1000)
                execution = failed_adapter_execution(
                    task=task,
                    run_id=run_id,
                    started_at_ms=started_at_ms,
                    ended_at_ms=ended_at_ms,
                    error=harness_error,
                )

            try:
                reject_symlinks(workspace.root)
            except Exception as error:
                safety_error = normalize_error(error)
                harness_error = (
                    f"{harness_error}; {safety_error}"
                    if harness_error
                    else safety_error
                )
                execution = replace(
                    execution,
                    result=replace(
                        execution.result,
                        status=AgentRunStatus.FAILED,
                        error=harness_error,
                    ),
                )
            after = snapshot_workspace(workspace.root)
            write_workspace_evidence(
                fixture_root=task.fixture_directory,
                workspace_root=workspace.root,
                before=before,
                after=after,
                artifact_directory=artifact_directory,
            )
            changed_paths = before.changed_paths(after)
            evaluation = evaluate_run(
                task=task,
                workspace=workspace.root,
                changed_paths=changed_paths,
                adapter_execution=execution,
            )
            post_validation = snapshot_workspace(workspace.root)
            write_post_validation_evidence(
                workspace_root=workspace.root,
                agent_snapshot=after,
                post_validation_snapshot=post_validation,
                artifact_directory=artifact_directory,
            )
            metric = build_run_metric(
                task=task,
                repetition=repetition,
                execution=execution,
                evaluation=evaluation,
            )
            return BenchmarkRunRecord(
                task=task,
                repetition=repetition,
                execution=execution,
                evaluation=evaluation,
                metric=metric,
                harness_error=harness_error,
                artifact_directory=artifact_directory,
            )


def failed_adapter_execution(
    task: BenchmarkTask,
    run_id: str,
    started_at_ms: int,
    ended_at_ms: int,
    error: str,
) -> AdapterExecution:
    result = AgentAdapterResult(
        schema_version=1,
        run_id=run_id,
        task_id=task.id,
        model_id="unknown",
        provider_type="unknown",
        provider_endpoint_sha256="0" * 64,
        status=AgentRunStatus.FAILED,
        started_at_ms=started_at_ms,
        ended_at_ms=max(started_at_ms, ended_at_ms),
        first_valid_edit_ms=None,
        replans=0,
        diagnostics_retries=0,
        input_tokens=0,
        output_tokens=0,
        user_undo_count=0,
        dropped_tool_calls=0,
        dropped_model_calls=0,
        dropped_failures=0,
        tool_calls=(),
        error=error,
    )
    return AdapterExecution(
        result=result,
        command=(),
        process_exit_code=-1,
        process_duration_ms=result.wall_time_ms,
        stdout="",
        stderr=error,
        stdout_truncated=False,
        stderr_truncated=False,
    )


def append_json_line(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n"
    with path.open("a", encoding="utf-8", newline="\n") as stream:
        stream.write(encoded)
        stream.flush()
        os.fsync(stream.fileno())


def reset_json_lines(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text("", encoding="utf-8")
    os.replace(temporary, path)


@contextmanager
def benchmark_output_lock(output: Path):
    lock_path = output / ".benchmark.lock"
    descriptor: int | None = None
    for _ in range(2):
        try:
            descriptor = os.open(
                lock_path,
                os.O_CREAT | os.O_EXCL | os.O_WRONLY,
            )
            os.write(
                descriptor,
                json.dumps(
                    {
                        "pid": os.getpid(),
                        "started_at": datetime.now(timezone.utc).isoformat(),
                    }
                ).encode("utf-8"),
            )
            break
        except FileExistsError:
            stale_pid = read_lock_pid(lock_path)
            if stale_pid is not None and process_is_running(stale_pid):
                raise RuntimeError(
                    f"benchmark output is already in use by pid {stale_pid}: {output}"
                )
            if stale_pid is None:
                try:
                    age_seconds = time.time() - lock_path.stat().st_mtime
                except FileNotFoundError:
                    continue
                if age_seconds < 30:
                    raise RuntimeError(
                        f"benchmark output has an active or incomplete lock: {output}"
                    )
            try:
                lock_path.unlink()
            except FileNotFoundError:
                pass
    if descriptor is None:
        raise RuntimeError(f"could not acquire benchmark output lock: {output}")
    try:
        yield
    finally:
        os.close(descriptor)
        try:
            lock_path.unlink()
        except FileNotFoundError:
            pass


def read_lock_pid(path: Path) -> int | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    pid = value.get("pid") if isinstance(value, dict) else None
    return pid if isinstance(pid, int) and pid > 0 else None


def process_is_running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def corpus_digest(tasks: list[BenchmarkTask]) -> str:
    digest = hashlib.sha256()
    for task in sorted(tasks, key=lambda item: item.id):
        digest.update(task.id.encode("utf-8"))
        digest.update(task.manifest_path.read_bytes())
        digest.update(task.oracle_patch.read_bytes())
        snapshot = snapshot_workspace(task.fixture_directory)
        digest.update(
            json.dumps(
                snapshot.to_dict(),
                sort_keys=True,
                separators=(",", ":"),
            ).encode("utf-8")
        )
    return digest.hexdigest()


def environment_manifest() -> dict[str, object]:
    repository_root = Path(__file__).resolve().parents[2]
    lock_paths = (
        repository_root / "genesis" / "package-lock.json",
        repository_root / "genesis" / "src-tauri" / "Cargo.lock",
        repository_root / "genesis_ai" / "requirements.txt",
        repository_root / "requirements-ci.txt",
    )
    lock_hashes = {
        path.relative_to(repository_root).as_posix(): hashlib.sha256(
            path.read_bytes()
        ).hexdigest()
        for path in lock_paths
        if path.is_file()
    }
    return {
        "platform": platform.platform(),
        "python_version": platform.python_version(),
        "python_executable": Path(sys.executable).name,
        "lock_hashes": lock_hashes,
    }


def benchmark_harness_digest() -> str:
    source_root = Path(__file__).resolve().parent
    digest = hashlib.sha256()
    for path in sorted(source_root.glob("*.py")):
        digest.update(path.name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def runtime_provider_identities(
    records: list[BenchmarkRunRecord],
) -> list[dict[str, str]]:
    identities = {
        (
            record.execution.result.model_id,
            record.execution.result.provider_type,
            record.execution.result.provider_endpoint_sha256,
        )
        for record in records
    }
    return [
        {
            "model_id": model_id,
            "provider_type": provider_type,
            "provider_endpoint_sha256": endpoint_sha256,
        }
        for model_id, provider_type, endpoint_sha256 in sorted(identities)
    ]


def normalize_error(error: Exception) -> str:
    if isinstance(error, AgentExecutionError):
        return redact_log(str(error))
    return redact_log(f"{type(error).__name__}: {error}")
