"""Compare candidate benchmark metrics against a locked baseline."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from typing import Any

from benchmarks.agent.metrics import compare_to_baseline


def load_summary(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"cannot read benchmark summary {path}: {error}") from error
    if (
        not isinstance(value, dict)
        or not isinstance(value.get("metrics"), dict)
        or not isinstance(value.get("experiment"), dict)
    ):
        raise ValueError(f"{path} does not contain metrics and experiment objects")
    return value


def compare_summaries(
    baseline: dict[str, Any],
    candidate: dict[str, Any],
    allowed_success_regression_points: float,
) -> dict[str, Any]:
    baseline_experiment = baseline["experiment"]
    candidate_experiment = candidate["experiment"]
    identity_paths = (
        ("corpus_digest",),
        ("harness_digest",),
        ("task_ids",),
        ("repetitions",),
        ("execution_order",),
        ("adapter", "type"),
        ("adapter", "model"),
        ("adapter", "protocol_arguments"),
        ("runtime_providers",),
        ("environment", "platform"),
        ("environment", "python_version"),
        ("environment", "lock_hashes"),
    )
    mismatches: list[str] = []
    for path in identity_paths:
        baseline_value = nested_value(baseline_experiment, path)
        candidate_value = nested_value(candidate_experiment, path)
        if (
            baseline_value is None
            or candidate_value is None
            or baseline_value != candidate_value
        ):
            mismatches.append(".".join(path))
    metrics_comparison = compare_to_baseline(
        baseline["metrics"],
        candidate["metrics"],
        allowed_success_regression_points=allowed_success_regression_points,
    )
    return {
        **metrics_comparison,
        "passed": metrics_comparison["passed"] and not mismatches,
        "experiment_mismatches": mismatches,
    }


def nested_value(value: dict[str, Any], path: tuple[str, ...]) -> Any:
    current: Any = value
    for key in path:
        if not isinstance(current, dict):
            return None
        current = current.get(key)
    return current


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Enforce zero success/test regression and zero critical task regressions."
    )
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument(
        "--allowed-success-regression-points",
        type=float,
        default=0.0,
    )
    parser.add_argument("--output", type=Path, default=None)
    args = parser.parse_args(argv)

    try:
        comparison = compare_summaries(
            load_summary(args.baseline),
            load_summary(args.candidate),
            args.allowed_success_regression_points,
        )
    except ValueError as error:
        print(f"comparison failed: {error}", file=sys.stderr)
        return 64

    encoded = json.dumps(comparison, ensure_ascii=False, indent=2, sort_keys=True)
    print(encoded)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(encoded + "\n", encoding="utf-8")
    return 0 if comparison["passed"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
