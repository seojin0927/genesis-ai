"""Corpus discovery and coverage validation."""

from __future__ import annotations

from collections import Counter
from pathlib import Path
from typing import Iterable

from benchmarks.agent.schema import (
    BenchmarkTask,
    Language,
    SchemaError,
    TaskCategory,
    load_benchmark_task,
)


class CorpusError(RuntimeError):
    """Raised when corpus discovery or required coverage fails."""


def load_corpus(
    corpus_root: Path,
    task_ids: Iterable[str] | None = None,
) -> tuple[BenchmarkTask, ...]:
    root = corpus_root.resolve()
    if not root.is_dir():
        raise CorpusError(f"corpus directory does not exist: {root}")
    selected_ids = set(task_ids or [])
    manifests = sorted(root.glob("**/task.json"))
    if not manifests:
        raise CorpusError(f"no task.json manifests found under {root}")

    tasks: list[BenchmarkTask] = []
    seen: set[str] = set()
    try:
        for manifest in manifests:
            task = load_benchmark_task(manifest)
            if task.id in seen:
                raise CorpusError(f"duplicate task id: {task.id}")
            seen.add(task.id)
            if not selected_ids or task.id in selected_ids:
                tasks.append(task)
    except SchemaError as error:
        raise CorpusError(str(error)) from error

    missing = selected_ids - seen
    if missing:
        raise CorpusError("unknown task ids: " + ", ".join(sorted(missing)))
    if not tasks:
        raise CorpusError("task selection is empty")
    return tuple(tasks)


def validate_master_corpus_coverage(tasks: Iterable[BenchmarkTask]) -> None:
    """Require every language and task category before accepting a master corpus."""
    task_list = list(tasks)
    language_counts = Counter(task.language for task in task_list)
    category_counts = Counter(task.category for task in task_list)
    missing_languages = [
        language.value for language in Language if language_counts[language] == 0
    ]
    missing_categories = [
        category.value
        for category in TaskCategory
        if category_counts[category] == 0
    ]
    if missing_languages or missing_categories:
        details: list[str] = []
        if missing_languages:
            details.append("languages=" + ",".join(missing_languages))
        if missing_categories:
            details.append("categories=" + ",".join(missing_categories))
        raise CorpusError("master corpus coverage incomplete: " + "; ".join(details))
