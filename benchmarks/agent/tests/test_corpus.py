"""Corpus completeness and oracle executability tests."""

from __future__ import annotations

from collections import Counter
from pathlib import Path
import shutil

from benchmarks.agent.corpus import load_corpus, validate_master_corpus_coverage
from benchmarks.agent.evaluator import execute_validation
from benchmarks.agent.materialize_corpus import (
    CORPUS_ROOT,
    TASKS,
    make_oracle_patch,
)
from benchmarks.agent.schema import Language, TaskCategory


def test_master_corpus_has_every_language_category_pair() -> None:
    tasks = load_corpus(CORPUS_ROOT)

    validate_master_corpus_coverage(tasks)
    assert len(tasks) == 15
    pairs = Counter((task.language, task.category) for task in tasks)
    assert set(pairs) == {
        (language, category)
        for language in Language
        for category in TaskCategory
    }
    assert all(count == 1 for count in pairs.values())


def test_materialized_fixtures_and_oracles_match_canonical_specs() -> None:
    by_id = {task.id: task for task in load_corpus(CORPUS_ROOT)}

    for definition in TASKS:
        loaded = by_id[definition.id]
        materialized_files = {
            path.relative_to(loaded.fixture_directory).as_posix(): path.read_text(
                encoding="utf-8"
            )
            for path in sorted(loaded.fixture_directory.rglob("*"))
            if path.is_file()
        }
        assert materialized_files == dict(definition.seed)
        assert loaded.oracle_patch.read_text(encoding="utf-8") == make_oracle_patch(
            definition
        )


def test_every_oracle_solution_passes_real_validation(
    tmp_path: Path,
) -> None:
    tasks_by_id = {task.id: task for task in load_corpus(CORPUS_ROOT)}

    for definition in TASKS:
        task = tasks_by_id[definition.id]
        workspace = tmp_path / definition.id
        workspace.mkdir()
        for relative_path, content in definition.solution.items():
            path = workspace / relative_path
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8", newline="\n")

        results = [
            execute_validation(command, workspace)
            for command in task.validation_commands
        ]
        failures = [
            (
                result.id,
                result.exit_code,
                result.stdout[-1000:],
                result.stderr[-1000:],
            )
            for result in results
            if not result.passed
        ]
        assert not failures, f"{definition.id} oracle failed: {failures}"
        shutil.rmtree(workspace)
