"""Stable benchmark metric extraction, aggregation, and regression comparison."""

from __future__ import annotations

from dataclasses import dataclass
import math
import statistics
from typing import Any, Iterable, Mapping

from benchmarks.agent.evaluator import RunEvaluation
from benchmarks.agent.executor import AdapterExecution
from benchmarks.agent.schema import BenchmarkTask


@dataclass(frozen=True)
class RunMetric:
    task_id: str
    language: str
    category: str
    repetition: int
    success: bool
    test_pass_rate: float
    first_valid_edit_ms: int | None
    ttft_model_ms: float | None
    ttft_server_ms: float | None
    ttft_client_ms: float | None
    tps: float | None
    fallbacks: int
    replans: int
    duplicate_tool_calls: int
    failed_tool_calls: int
    diagnostics_retries: int
    wall_time_ms: int
    input_tokens: int
    output_tokens: int
    user_undo_count: int
    model_calls_by_stage: Mapping[str, Mapping[str, int]]

    def to_dict(self) -> dict[str, Any]:
        return {
            "task_id": self.task_id,
            "language": self.language,
            "category": self.category,
            "repetition": self.repetition,
            "success": self.success,
            "test_pass_rate": self.test_pass_rate,
            "first_valid_edit_ms": self.first_valid_edit_ms,
            "ttft_model_ms": self.ttft_model_ms,
            "ttft_server_ms": self.ttft_server_ms,
            "ttft_client_ms": self.ttft_client_ms,
            "tps": self.tps,
            "fallbacks": self.fallbacks,
            "replans": self.replans,
            "duplicate_tool_calls": self.duplicate_tool_calls,
            "failed_tool_calls": self.failed_tool_calls,
            "diagnostics_retries": self.diagnostics_retries,
            "wall_time_ms": self.wall_time_ms,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "user_undo_count": self.user_undo_count,
            "model_calls_by_stage": dict(self.model_calls_by_stage),
        }


def build_run_metric(
    task: BenchmarkTask,
    repetition: int,
    execution: AdapterExecution,
    evaluation: RunEvaluation,
) -> RunMetric:
    result = execution.result
    return RunMetric(
        task_id=task.id,
        language=task.language.value,
        category=task.category.value,
        repetition=repetition,
        success=evaluation.success,
        test_pass_rate=evaluation.test_pass_rate,
        first_valid_edit_ms=result.first_valid_edit_ms,
        ttft_model_ms=getattr(result, "ttft_model_ms", None),
        ttft_server_ms=getattr(result, "ttft_server_ms", None),
        ttft_client_ms=getattr(result, "ttft_client_ms", None),
        tps=getattr(result, "tps", None),
        fallbacks=getattr(result, "fallbacks", 0),
        replans=result.replans,
        duplicate_tool_calls=evaluation.duplicate_tool_calls,
        failed_tool_calls=evaluation.failed_tool_calls,
        diagnostics_retries=result.diagnostics_retries,
        wall_time_ms=execution.process_duration_ms,
        input_tokens=result.input_tokens,
        output_tokens=result.output_tokens,
        user_undo_count=result.user_undo_count,
        model_calls_by_stage=getattr(result, "model_calls_by_stage", {}),
    )


def aggregate_metrics(metrics: Iterable[RunMetric]) -> dict[str, Any]:
    rows = list(metrics)
    if not rows:
        raise ValueError("cannot aggregate an empty metric set")
    task_rows: dict[str, list[RunMetric]] = {}
    for row in rows:
        task_rows.setdefault(row.task_id, []).append(row)
    task_successes = [
        float(all(repetition.success for repetition in repetitions))
        for repetitions in task_rows.values()
    ]
    
    stage_metrics: dict[str, dict[str, list[float]]] = {}
    for row in rows:
        for stage, stats in row.model_calls_by_stage.items():
            if stage not in stage_metrics:
                stage_metrics[stage] = {"prompt_tokens": [], "completion_tokens": [], "calls": []}
            stage_metrics[stage]["prompt_tokens"].append(float(stats.get("prompt_tokens", 0)))
            stage_metrics[stage]["completion_tokens"].append(float(stats.get("completion_tokens", 0)))
            stage_metrics[stage]["calls"].append(float(stats.get("calls", 0)))

    stage_summary = {
        stage: {
            "prompt_tokens": numeric_summary(stats["prompt_tokens"]),
            "completion_tokens": numeric_summary(stats["completion_tokens"]),
            "calls": numeric_summary(stats["calls"]),
        }
        for stage, stats in stage_metrics.items()
    }

    return {
        "run_count": len(rows),
        "task_count": len(task_rows),
        "run_success_rate": mean([float(row.success) for row in rows]),
        "task_success_rate": mean(task_successes),
        "test_pass_rate": mean([row.test_pass_rate for row in rows]),
        "first_valid_edit_ms": {
            **numeric_summary(
                [
                    float(row.first_valid_edit_ms)
                    for row in rows
                    if row.first_valid_edit_ms is not None
                ]
            ),
            "source": "adapter_reported",
            "missing_count": sum(
                1 for row in rows if row.first_valid_edit_ms is None
            ),
        },
        "ttft_model_ms": {
            **numeric_summary(
                [float(row.ttft_model_ms) for row in rows if row.ttft_model_ms is not None]
            ),
            "source": "adapter_reported",
        },
        "ttft_server_ms": {
            **numeric_summary(
                [float(row.ttft_server_ms) for row in rows if row.ttft_server_ms is not None]
            ),
            "source": "adapter_reported",
        },
        "ttft_client_ms": {
            **numeric_summary(
                [float(row.ttft_client_ms) for row in rows if row.ttft_client_ms is not None]
            ),
            "source": "adapter_reported",
        },
        "tps": {
            **numeric_summary(
                [float(row.tps) for row in rows if row.tps is not None]
            ),
            "source": "adapter_reported",
        },
        "replans": numeric_summary([float(row.replans) for row in rows]),
        "duplicate_tool_calls": numeric_summary(
            [float(row.duplicate_tool_calls) for row in rows]
        ),
        "failed_tool_calls": numeric_summary(
            [float(row.failed_tool_calls) for row in rows]
        ),
        "diagnostics_retries": numeric_summary(
            [float(row.diagnostics_retries) for row in rows]
        ),
        "wall_time_ms": {
            **numeric_summary([float(row.wall_time_ms) for row in rows]),
            "source": "harness_process",
        },
        "input_tokens": {
            **numeric_summary([float(row.input_tokens) for row in rows]),
            "source": "adapter_reported",
        },
        "output_tokens": {
            **numeric_summary([float(row.output_tokens) for row in rows]),
            "source": "adapter_reported",
        },
        "user_undo_count": {
            **numeric_summary([float(row.user_undo_count) for row in rows]),
            "source": "adapter_reported_during_run",
        },
        "model_calls_by_stage": stage_summary,
        "by_language": aggregate_groups(rows, "language"),
        "by_category": aggregate_groups(rows, "category"),
        "by_task": aggregate_groups(rows, "task_id"),
    }


def aggregate_groups(
    metrics: list[RunMetric],
    attribute: str,
) -> dict[str, dict[str, Any]]:
    grouped: dict[str, list[RunMetric]] = {}
    for metric in metrics:
        grouped.setdefault(str(getattr(metric, attribute)), []).append(metric)
    return {
        key: {
            "run_count": len(values),
            "success_rate": mean([float(value.success) for value in values]),
            "test_pass_rate": mean([value.test_pass_rate for value in values]),
            "wall_time_ms": numeric_summary(
                [float(value.wall_time_ms) for value in values]
            ),
        }
        for key, values in sorted(grouped.items())
    }


def compare_to_baseline(
    baseline: dict[str, Any],
    candidate: dict[str, Any],
    allowed_success_regression_points: float = 0.0,
) -> dict[str, Any]:
    baseline_success = require_rate(baseline, "task_success_rate")
    candidate_success = require_rate(candidate, "task_success_rate")
    delta_points = (candidate_success - baseline_success) * 100
    baseline_tests = require_rate(baseline, "test_pass_rate")
    candidate_tests = require_rate(candidate, "test_pass_rate")
    test_delta_points = (candidate_tests - baseline_tests) * 100
    baseline_tasks = baseline.get("by_task", {})
    candidate_tasks = candidate.get("by_task", {})
    critical_regressions = sorted(
        task_id
        for task_id, task_baseline in baseline_tasks.items()
        if task_baseline.get("success_rate", 0.0) == 1.0
        and candidate_tasks.get(task_id, {}).get("success_rate", 0.0) < 1.0
    )
    passed = (
        delta_points >= -allowed_success_regression_points
        and test_delta_points >= 0
        and not critical_regressions
    )
    return {
        "passed": passed,
        "success_rate_delta_points": delta_points,
        "test_pass_rate_delta_points": test_delta_points,
        "allowed_success_regression_points": allowed_success_regression_points,
        "critical_regressions": critical_regressions,
    }


def numeric_summary(values: list[float]) -> dict[str, float | int | None]:
    if not values:
        return {
            "count": 0,
            "mean": None,
            "median": None,
            "p95": None,
            "min": None,
            "max": None,
        }
    ordered = sorted(values)
    p95_index = max(0, math.ceil(len(ordered) * 0.95) - 1)
    return {
        "count": len(ordered),
        "mean": mean(ordered),
        "median": statistics.median(ordered),
        "p95": ordered[p95_index] if len(ordered) >= 20 else None,
        "min": ordered[0],
        "max": ordered[-1],
    }


def mean(values: list[float]) -> float:
    return statistics.fmean(values) if values else 0.0


def require_rate(report: dict[str, Any], key: str) -> float:
    value = report.get(key)
    if not isinstance(value, (int, float)):
        raise ValueError(f"report field {key!r} must be numeric")
    return float(value)
