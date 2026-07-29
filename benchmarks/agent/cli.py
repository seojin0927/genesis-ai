"""Command-line entry point for reproducible Genesis agent benchmarks."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

from benchmarks.agent.corpus import CorpusError, load_corpus
from benchmarks.agent.executor import CommandAgentAdapter
from benchmarks.agent.runner import BenchmarkRunner, BenchmarkRunnerConfig


PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CORPUS = Path(__file__).resolve().parent / "corpus"
DEFAULT_OUTPUT = PROJECT_ROOT / "benchmark-results" / "agent"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Run fixed Genesis agent tasks in isolated workspaces. "
            "The adapter command is argv-only and must write the documented JSON result."
        )
    )
    parser.add_argument("--corpus", type=Path, default=DEFAULT_CORPUS)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--task", action="append", dest="tasks")
    parser.add_argument("--repetitions", type=int, default=3)
    parser.add_argument(
        "--suite-name",
        default="legacy-single-loop-baseline",
    )
    parser.add_argument(
        "--model",
        default=None,
        help="model id written into each adapter request; omit to use adapter default",
    )
    parser.add_argument(
        "--temporary-parent",
        type=Path,
        default=None,
    )
    parser.add_argument(
        "--require-master-coverage",
        action=argparse.BooleanOptionalAction,
        default=True,
    )
    parser.add_argument(
        "--allow-short-runs",
        action="store_true",
        help="allow fewer than three repetitions for harness development only",
    )
    parser.add_argument(
        "--fail-on-task-failure",
        action="store_true",
        help="return exit code 2 if any evaluated task fails",
    )
    parser.add_argument(
        "--trusted-local-adapter",
        action="store_true",
        help=(
            "acknowledge that the local adapter process is trusted; argv execution "
            "isolates the workspace and environment but is not an OS filesystem sandbox"
        ),
    )
    parser.add_argument(
        "--agent-command",
        nargs=argparse.REMAINDER,
        required=True,
        help=(
            "adapter argv; exact placeholders {request}, {result}, {workspace}, "
            "{telemetry}, {run_id}, and {task_id} are supported"
        ),
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    command = list(args.agent_command)
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        print("--agent-command requires executable argv", file=sys.stderr)
        return 64
    if not args.trusted_local_adapter:
        print(
            "--trusted-local-adapter is required because local adapter processes "
            "retain host OS permissions",
            file=sys.stderr,
        )
        return 64

    try:
        tasks = load_corpus(args.corpus, args.tasks)
        runner = BenchmarkRunner(
            adapter=CommandAgentAdapter(command, model=args.model),
            config=BenchmarkRunnerConfig(
                output_directory=args.output,
                repetitions=args.repetitions,
                temporary_parent=args.temporary_parent,
                require_master_coverage=args.require_master_coverage,
                allow_short_runs=args.allow_short_runs,
                suite_name=args.suite_name,
            ),
        )
        summary = runner.run(tasks)
    except (CorpusError, OSError, RuntimeError, ValueError) as error:
        print(f"benchmark configuration failed: {error}", file=sys.stderr)
        return 64

    print(json.dumps(summary, ensure_ascii=False, indent=2, sort_keys=True))
    if args.fail_on_task_failure and summary["failed_runs"]:
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
