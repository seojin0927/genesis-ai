"""Integration tests for the benchmark harness and subprocess contract."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys

import pytest

from benchmarks.agent.corpus import CorpusError, load_corpus
from benchmarks.agent.compare import compare_summaries
from benchmarks.agent.evaluator import execute_validation, workspace_glob_matches
from benchmarks.agent.executor import (
    MAX_CAPTURE_BYTES,
    CommandAgentAdapter,
    adapter_process_timeout_seconds,
    build_safe_environment,
    redact_command,
    redact_log,
    run_process,
)
from benchmarks.agent.metrics import RunMetric, aggregate_metrics, compare_to_baseline
from benchmarks.agent.runner import (
    BenchmarkRunner,
    BenchmarkRunnerConfig,
    benchmark_output_lock,
)
from benchmarks.agent.schema import (
    SchemaError,
    ValidationCommand,
    load_benchmark_task,
)
from benchmarks.agent.workspace import (
    WorkspaceError,
    reject_symlinks,
    snapshot_workspace,
    write_workspace_evidence,
)


def write_task(
    root: Path,
    *,
    allowed: list[str] | None = None,
    required: list[str] | None = None,
    validation_code: str | None = None,
) -> Path:
    fixture = root / "fixture"
    fixture.mkdir(parents=True)
    (fixture / "src").mkdir()
    (fixture / "src" / "value.txt").write_text("before\n", encoding="utf-8")
    oracle = root / "oracle.patch"
    oracle.write_text(
        "--- a/src/value.txt\n"
        "+++ b/src/value.txt\n"
        "@@ -1 +1 @@\n"
        "-before\n"
        "+after\n",
        encoding="utf-8",
    )
    manifest = {
        "schema_version": 1,
        "id": "test-targeted-edit",
        "title": "Change fixture value",
        "language": "python",
        "category": "targeted-edit",
        "prompt": "Change src/value.txt from before to after.",
        "fixture_directory": "fixture",
        "oracle_patch": "oracle.patch",
        "allowed_change_globs": allowed or ["src/**"],
        "forbidden_change_globs": [".genesis/**"],
        "required_paths": required or ["src/value.txt"],
        "agent_timeout_seconds": 10,
        "validation_commands": [
            {
                "id": "content",
                "argv": [
                    sys.executable,
                    "-c",
                    (
                        validation_code
                        or (
                            "from pathlib import Path; "
                            "assert Path('src/value.txt').read_text(encoding='utf-8') == 'after\\n'"
                        )
                    ),
                ],
                "timeout_seconds": 5,
            }
        ],
        "tags": ["harness-test"],
    }
    manifest_path = root / "task.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    return manifest_path


def write_adapter_script(
    root: Path,
    *,
    out_of_scope: bool = False,
    private_state_mutation: bool = False,
) -> Path:
    script = root / "adapter.py"
    extra_edit = (
        "Path(workspace, 'forbidden.txt').write_text('bad', encoding='utf-8')"
        if out_of_scope
        else ""
    )
    private_edit = (
        "Path(workspace, '.genesis').mkdir(); "
        "Path(workspace, '.genesis', 'forbidden').write_text('bad', encoding='utf-8')"
        if private_state_mutation
        else ""
    )
    script.write_text(
        "\n".join(
            [
                "import json",
                "import os",
                "from pathlib import Path",
                "import time",
                "request = json.loads(Path(os.environ['GENESIS_BENCH_REQUEST']).read_text(encoding='utf-8'))",
                "workspace = os.environ['GENESIS_BENCH_WORKSPACE']",
                "started = int(time.time() * 1000)",
                "Path(workspace, 'src', 'value.txt').write_text('after\\n', encoding='utf-8')",
                extra_edit,
                private_edit,
                "ended = int(time.time() * 1000)",
                "result = {",
                "  'schema_version': 1,",
                "  'run_id': request['run_id'],",
                "  'task_id': request['task_id'],",
                "  'model_id': request.get('model') or 'test-model',",
                "  'provider_type': 'test',",
                "  'provider_endpoint_sha256': 'a' * 64,",
                "  'status': 'completed',",
                "  'started_at_ms': started,",
                "  'ended_at_ms': ended,",
                "  'first_valid_edit_ms': max(0, ended - started),",
                "  'replans': 0,",
                "  'diagnostics_retries': 0,",
                "  'input_tokens': 10,",
                "  'output_tokens': 5,",
                "  'user_undo_count': 0,",
                "  'tool_calls': [",
                "    {'name': 'write_file', 'fingerprint': 'write:src/value.txt', 'success': True}",
                "  ],",
                "  'error': None,",
                "}",
                "Path(os.environ['GENESIS_BENCH_RESULT']).write_text(json.dumps(result), encoding='utf-8')",
            ]
        ),
        encoding="utf-8",
    )
    return script


def test_command_adapter_runner_executes_real_process_and_validation(
    tmp_path: Path,
) -> None:
    task_root = tmp_path / "task"
    task_root.mkdir()
    task = load_benchmark_task(write_task(task_root))
    adapter_script = write_adapter_script(tmp_path)
    output = tmp_path / "results"
    runner = BenchmarkRunner(
        adapter=CommandAgentAdapter([sys.executable, str(adapter_script)]),
        config=BenchmarkRunnerConfig(
            output_directory=output,
            repetitions=1,
            require_master_coverage=False,
            allow_short_runs=True,
        ),
    )

    summary = runner.run([task])

    assert summary["metrics"]["task_success_rate"] == 1.0
    assert summary["metrics"]["test_pass_rate"] == 1.0
    assert summary["metrics"]["input_tokens"]["mean"] == 10.0
    assert summary["failed_runs"] == []
    assert (output / "summary.json").is_file()
    lines = (output / "runs.jsonl").read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1
    run_report = json.loads(lines[0])
    assert run_report["evaluation"]["changed_paths"] == ["src/value.txt"]
    artifact_directory = Path(run_report["artifact_directory"])
    assert (artifact_directory / "before-manifest.json").is_file()
    assert (artifact_directory / "after-manifest.json").is_file()
    assert "after" in (artifact_directory / "changes.patch").read_text(
        encoding="utf-8"
    )
    assert (
        artifact_directory / "workspace-final" / "src" / "value.txt"
    ).read_text(encoding="utf-8") == "after\n"


def test_out_of_scope_mutation_fails_even_when_tests_pass(tmp_path: Path) -> None:
    task_root = tmp_path / "task"
    task_root.mkdir()
    task = load_benchmark_task(write_task(task_root))
    adapter_script = write_adapter_script(tmp_path, out_of_scope=True)
    runner = BenchmarkRunner(
        adapter=CommandAgentAdapter([sys.executable, str(adapter_script)]),
        config=BenchmarkRunnerConfig(
            output_directory=tmp_path / "results",
            repetitions=1,
            require_master_coverage=False,
            allow_short_runs=True,
        ),
    )

    summary = runner.run([task])

    assert summary["metrics"]["task_success_rate"] == 0.0
    assert summary["metrics"]["test_pass_rate"] == 1.0
    assert len(summary["failed_runs"]) == 1
    assert "out-of-scope changes" in summary["failed_runs"][0]["failure_reasons"][0]


def test_validation_cannot_mutate_source_to_make_run_pass(tmp_path: Path) -> None:
    task_root = tmp_path / "task"
    task_root.mkdir()
    task = load_benchmark_task(
        write_task(
            task_root,
            validation_code=(
                "from pathlib import Path; "
                "path = Path('src/value.txt'); "
                "path.write_text('validation-mutated\\n', encoding='utf-8')"
            ),
        )
    )
    runner = BenchmarkRunner(
        adapter=CommandAgentAdapter(
            [sys.executable, str(write_adapter_script(tmp_path))]
        ),
        config=BenchmarkRunnerConfig(
            output_directory=tmp_path / "results",
            repetitions=1,
            require_master_coverage=False,
            allow_short_runs=True,
        ),
    )

    summary = runner.run([task])

    assert summary["metrics"]["task_success_rate"] == 0.0
    report = json.loads(
        (tmp_path / "results" / "runs.jsonl").read_text(encoding="utf-8")
    )
    assert report["evaluation"]["validation_workspace_clean"] is False
    assert report["evaluation"]["validation_mutated_paths"] == ["src/value.txt"]
    artifact_directory = Path(report["artifact_directory"])
    assert "validation-mutated" in (
        artifact_directory / "validation-changes.patch"
    ).read_text(encoding="utf-8")
    assert len(summary["failed_runs"]) == 1
    assert "validation mutated" in summary["failed_runs"][0]["failure_reasons"][0]


def test_private_genesis_mutation_is_not_hidden_from_scope(tmp_path: Path) -> None:
    task_root = tmp_path / "task"
    task_root.mkdir()
    task = load_benchmark_task(write_task(task_root))
    runner = BenchmarkRunner(
        adapter=CommandAgentAdapter(
            [
                sys.executable,
                str(
                    write_adapter_script(
                        tmp_path,
                        private_state_mutation=True,
                    )
                ),
            ]
        ),
        config=BenchmarkRunnerConfig(
            output_directory=tmp_path / "results",
            repetitions=1,
            require_master_coverage=False,
            allow_short_runs=True,
        ),
    )

    summary = runner.run([task])

    assert summary["metrics"]["task_success_rate"] == 0.0
    report = json.loads(
        (tmp_path / "results" / "runs.jsonl").read_text(encoding="utf-8")
    )
    assert ".genesis/forbidden" in report["evaluation"]["scope_violations"]


def test_manifest_rejects_fixture_path_escape(tmp_path: Path) -> None:
    task_root = tmp_path / "task"
    task_root.mkdir()
    manifest_path = write_task(task_root)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["fixture_directory"] = "../outside"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    with pytest.raises(SchemaError, match="escapes task directory"):
        load_benchmark_task(manifest_path)


def test_manifest_rejects_outside_required_paths_and_duplicate_validators(
    tmp_path: Path,
) -> None:
    task_root = tmp_path / "task"
    task_root.mkdir()
    manifest_path = write_task(task_root)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["required_paths"] = ["../outside.txt"]
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    with pytest.raises(SchemaError, match="must stay inside"):
        load_benchmark_task(manifest_path)

    manifest["required_paths"] = ["src/value.txt"]
    manifest["validation_commands"].append(
        dict(manifest["validation_commands"][0])
    )
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    with pytest.raises(SchemaError, match="ids must be unique"):
        load_benchmark_task(manifest_path)


def test_corpus_rejects_duplicate_task_ids(tmp_path: Path) -> None:
    first = tmp_path / "first"
    second = tmp_path / "second"
    first.mkdir()
    second.mkdir()
    write_task(first)
    write_task(second)

    with pytest.raises(CorpusError, match="duplicate task id"):
        load_corpus(tmp_path)


def test_snapshot_ignores_build_cache_but_tracks_private_project_state(
    tmp_path: Path,
) -> None:
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "main.py").write_text("print('ok')\n", encoding="utf-8")
    (tmp_path / ".genesis").mkdir()
    (tmp_path / ".genesis" / "telemetry.json").write_text("{}", encoding="utf-8")
    (tmp_path / "__pycache__").mkdir()
    (tmp_path / "__pycache__" / "main.pyc").write_bytes(b"cache")

    snapshot = snapshot_workspace(tmp_path)

    assert tuple(snapshot.files) == (
        ".genesis/telemetry.json",
        "src/main.py",
    )


def test_regression_gate_blocks_success_drop_and_task_regression() -> None:
    baseline = {
        "task_success_rate": 1.0,
        "test_pass_rate": 1.0,
        "by_task": {"stable": {"success_rate": 1.0}},
    }
    candidate = {
        "task_success_rate": 0.5,
        "test_pass_rate": 0.5,
        "by_task": {"stable": {"success_rate": 0.0}},
    }

    comparison = compare_to_baseline(baseline, candidate)

    assert comparison["passed"] is False
    assert comparison["success_rate_delta_points"] == -50.0
    assert comparison["test_pass_rate_delta_points"] == -50.0
    assert comparison["critical_regressions"] == ["stable"]


def test_process_output_limit_terminates_noisy_commands(tmp_path: Path) -> None:
    capture = run_process(
        command=[
            sys.executable,
            "-c",
            f"import sys; sys.stdout.write('x' * {MAX_CAPTURE_BYTES + 4096})",
        ],
        cwd=tmp_path,
        environment=dict(os.environ),
        timeout_seconds=10,
    )

    assert capture.output_limit_exceeded is True
    assert capture.timed_out is False
    assert len(capture.stdout.encode("utf-8")) <= MAX_CAPTURE_BYTES


def test_task_success_requires_every_repetition_to_pass() -> None:
    def metric(repetition: int, success: bool) -> RunMetric:
        return RunMetric(
            task_id="task",
            language="python",
            category="runtime-debug",
            repetition=repetition,
            success=success,
            test_pass_rate=1.0 if success else 0.0,
            first_valid_edit_ms=10,
            replans=0,
            duplicate_tool_calls=0,
            failed_tool_calls=0,
            diagnostics_retries=0,
            wall_time_ms=100,
            input_tokens=10,
            output_tokens=5,
            user_undo_count=0,
        )

    report = aggregate_metrics(
        [metric(1, True), metric(2, False), metric(3, True)]
    )

    assert report["run_success_rate"] == pytest.approx(2 / 3)
    assert report["task_success_rate"] == 0.0


def test_missing_validation_executable_fails_closed(tmp_path: Path) -> None:
    result = execute_validation(
        ValidationCommand(
            id="missing",
            argv=("definitely-not-a-real-genesis-command",),
        ),
        tmp_path,
    )

    assert result.passed is False
    assert result.exit_code == -1
    assert "FileNotFoundError" in result.stderr


def test_output_lock_rejects_concurrent_writers(tmp_path: Path) -> None:
    with benchmark_output_lock(tmp_path):
        with pytest.raises(RuntimeError, match="already in use"):
            with benchmark_output_lock(tmp_path):
                pass

    assert not (tmp_path / ".benchmark.lock").exists()


def test_artifact_redaction_removes_command_and_log_secrets(
    tmp_path: Path,
) -> None:
    command = redact_command(
        ["agent", "--api-key", "sk-abcdefghijklmnopqrstuvwxyz", "--token=value"]
    )
    log = redact_log(
        'Authorization: Bearer abcdefghijklmnop password="visible-secret" '
        "AKIAIOSFODNN7EXAMPLE eyJheader123.payload123.signature123 "
        "https://user:password@example.com/path "
        f"{tmp_path / 'private.txt'}",
        tmp_path,
    )

    assert command == (
        "agent",
        "--api-key",
        "[REDACTED]",
        "--token=[REDACTED]",
    )
    assert "abcdefghijklmnop" not in log
    assert "visible-secret" not in log
    assert "AKIAIOSFODNN7EXAMPLE" not in log
    assert "eyJheader123" not in log
    assert "user:password" not in log
    assert str(tmp_path) not in log
    safe_environment = build_safe_environment(
        {"PATH": "bin", "HOME": "home", "OPENAI_API_KEY": "secret"}
    )
    assert safe_environment == {"PATH": "bin", "HOME": "home"}


def test_post_run_symlink_is_rejected(tmp_path: Path) -> None:
    outside = tmp_path / "outside.txt"
    outside.write_text("outside", encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    link = workspace / "escape.txt"
    try:
        link.symlink_to(outside)
    except OSError:
        pytest.skip("symlink creation is unavailable on this platform")

    with pytest.raises(WorkspaceError, match="symlinks or junctions"):
        reject_symlinks(workspace)


def test_summary_comparison_rejects_different_corpus() -> None:
    metrics = {
        "task_success_rate": 1.0,
        "test_pass_rate": 1.0,
        "by_task": {"task": {"success_rate": 1.0}},
    }
    experiment = {
        "corpus_digest": "baseline",
        "harness_digest": "harness",
        "task_ids": ["task"],
        "repetitions": 3,
        "execution_order": [
            {"task_id": "task", "repetition": repetition}
            for repetition in range(1, 4)
        ],
        "adapter": {
            "type": "Genesis",
            "model": "model",
            "protocol_arguments": ["--genesis-benchmark-request", "{request}"],
        },
        "runtime_providers": [
            {
                "model_id": "model",
                "provider_type": "genesis",
                "provider_endpoint_sha256": "a" * 64,
            }
        ],
        "environment": {
            "platform": "platform",
            "python_version": "3.12",
            "lock_hashes": {"lock": "hash"},
        },
    }
    baseline = {"metrics": metrics, "experiment": experiment}
    candidate = {
        "metrics": metrics,
        "experiment": {**experiment, "corpus_digest": "candidate"},
    }

    comparison = compare_summaries(baseline, candidate, 0.0)

    assert comparison["passed"] is False
    assert comparison["experiment_mismatches"] == ["corpus_digest"]


def test_adapter_process_timeout_includes_startup_and_shutdown_grace() -> None:
    assert adapter_process_timeout_seconds(180.0) == 300.0
    assert adapter_process_timeout_seconds(600.0) == 750.0


def test_workspace_patch_preserves_missing_final_newline(tmp_path: Path) -> None:
    fixture = tmp_path / "fixture"
    workspace = tmp_path / "workspace"
    artifacts = tmp_path / "artifacts"
    fixture.mkdir()
    workspace.mkdir()
    (fixture / "value.txt").write_text("before", encoding="utf-8")
    (workspace / "value.txt").write_text("after", encoding="utf-8")

    write_workspace_evidence(
        fixture,
        workspace,
        snapshot_workspace(fixture),
        snapshot_workspace(workspace),
        artifacts,
    )

    patch = (artifacts / "changes.patch").read_text(encoding="utf-8")
    assert "-before\n\\ No newline at end of file\n" in patch
    assert "+after\n\\ No newline at end of file\n" in patch


def test_workspace_glob_semantics_are_segment_aware() -> None:
    assert workspace_glob_matches("src/app.ts", "src/*.ts")
    assert not workspace_glob_matches("src/nested/app.ts", "src/*.ts")
    assert workspace_glob_matches("src/nested/app.ts", "src/**/*.ts")
    assert workspace_glob_matches("test/a.py", "test/?.py")
