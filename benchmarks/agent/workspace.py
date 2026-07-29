"""Isolated fixture materialization and deterministic change detection."""

from __future__ import annotations

from dataclasses import dataclass
import difflib
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import tempfile
from typing import Iterable


DEFAULT_IGNORED_PARTS = frozenset(
    {
        ".git",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        "__pycache__",
        "node_modules",
        "target",
    }
)


class WorkspaceError(RuntimeError):
    """Raised when an isolated workspace cannot be created safely."""


@dataclass(frozen=True)
class FileState:
    sha256: str
    size: int


@dataclass(frozen=True)
class WorkspaceSnapshot:
    files: dict[str, FileState]

    def changed_paths(self, other: "WorkspaceSnapshot") -> tuple[str, ...]:
        all_paths = set(self.files) | set(other.files)
        return tuple(
            sorted(
                path
                for path in all_paths
                if self.files.get(path) != other.files.get(path)
            )
        )

    def to_dict(self) -> dict[str, dict[str, int | str]]:
        return {
            path: {"sha256": state.sha256, "size": state.size}
            for path, state in sorted(self.files.items())
        }


@dataclass
class IsolatedWorkspace:
    root: Path
    _temporary_directory: tempfile.TemporaryDirectory[str]

    def cleanup(self) -> None:
        self._temporary_directory.cleanup()

    def __enter__(self) -> "IsolatedWorkspace":
        return self

    def __exit__(self, exc_type: object, exc: object, traceback: object) -> None:
        self.cleanup()


def create_isolated_workspace(
    fixture_directory: Path,
    run_id: str,
    parent_directory: Path | None = None,
) -> IsolatedWorkspace:
    """Copy a fixture into a unique temporary root after rejecting symlinks."""
    fixture = fixture_directory.resolve()
    if not fixture.is_dir():
        raise WorkspaceError(f"fixture directory does not exist: {fixture}")
    reject_symlinks(fixture)

    prefix = f"genesis-bench-{safe_component(run_id)}-"
    temp = tempfile.TemporaryDirectory(
        prefix=prefix,
        dir=str(parent_directory.resolve()) if parent_directory else None,
    )
    root = Path(temp.name).resolve()
    try:
        shutil.copytree(fixture, root, dirs_exist_ok=True, copy_function=shutil.copy2)
    except Exception:
        temp.cleanup()
        raise
    return IsolatedWorkspace(root=root, _temporary_directory=temp)


def snapshot_workspace(
    root: Path,
    ignored_parts: Iterable[str] = DEFAULT_IGNORED_PARTS,
) -> WorkspaceSnapshot:
    """Hash every relevant regular file without following links."""
    workspace_root = root.resolve()
    ignored = frozenset(ignored_parts)
    files: dict[str, FileState] = {}
    for current_root, directory_names, file_names in os.walk(
        workspace_root, topdown=True, followlinks=False
    ):
        current = Path(current_root)
        directory_names[:] = sorted(
            name
            for name in directory_names
            if name not in ignored and not is_link_like(current / name)
        )
        for name in sorted(file_names):
            path = current / name
            if is_link_like(path) or not path.is_file():
                continue
            relative = path.relative_to(workspace_root).as_posix()
            if any(part in ignored for part in PurePosixPath(relative).parts):
                continue
            digest = hashlib.sha256()
            size = 0
            with path.open("rb") as stream:
                while chunk := stream.read(1024 * 1024):
                    digest.update(chunk)
                    size += len(chunk)
            files[relative] = FileState(sha256=digest.hexdigest(), size=size)
    return WorkspaceSnapshot(files=files)


def reject_symlinks(root: Path) -> None:
    for current_root, directory_names, file_names in os.walk(
        root, topdown=True, followlinks=False
    ):
        current = Path(current_root)
        for name in [*directory_names, *file_names]:
            path = current / name
            if is_link_like(path):
                raise WorkspaceError(
                    f"fixture must not contain symlinks or junctions: {path}"
                )


def is_link_like(path: Path) -> bool:
    if path.is_symlink():
        return True
    is_junction = getattr(path, "is_junction", None)
    return bool(is_junction and is_junction())


def write_workspace_evidence(
    fixture_root: Path,
    workspace_root: Path,
    before: WorkspaceSnapshot,
    after: WorkspaceSnapshot,
    artifact_directory: Path,
) -> None:
    """Persist manifests, canonical patch, and final tracked sources for every run."""
    artifact_directory.mkdir(parents=True, exist_ok=True)
    (artifact_directory / "before-manifest.json").write_text(
        json.dumps(before.to_dict(), indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    (artifact_directory / "after-manifest.json").write_text(
        json.dumps(after.to_dict(), indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    patch_lines = render_workspace_patch(
        fixture_root,
        workspace_root,
        before,
        after,
    )
    (artifact_directory / "changes.patch").write_text(
        "".join(patch_lines),
        encoding="utf-8",
        newline="\n",
    )

    final_root = artifact_directory / "workspace-final"
    if final_root.exists():
        shutil.rmtree(final_root)
    for relative in after.files:
        source = workspace_root / relative
        destination = final_root / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)


def write_post_validation_evidence(
    workspace_root: Path,
    agent_snapshot: WorkspaceSnapshot,
    post_validation_snapshot: WorkspaceSnapshot,
    artifact_directory: Path,
) -> None:
    (artifact_directory / "post-validation-manifest.json").write_text(
        json.dumps(
            post_validation_snapshot.to_dict(),
            indent=2,
            sort_keys=True,
        )
        + "\n",
        encoding="utf-8",
    )
    patch_lines = render_workspace_patch(
        artifact_directory / "workspace-final",
        workspace_root,
        agent_snapshot,
        post_validation_snapshot,
    )
    (artifact_directory / "validation-changes.patch").write_text(
        "".join(patch_lines),
        encoding="utf-8",
        newline="\n",
    )


def render_workspace_patch(
    before_root: Path,
    after_root: Path,
    before: WorkspaceSnapshot,
    after: WorkspaceSnapshot,
) -> list[str]:
    patch_lines: list[str] = []
    for relative in before.changed_paths(after):
        before_path = before_root / relative
        after_path = after_root / relative
        before_bytes = before_path.read_bytes() if before_path.is_file() else b""
        after_bytes = after_path.read_bytes() if after_path.is_file() else b""
        try:
            before_text = before_bytes.decode("utf-8")
            after_text = after_bytes.decode("utf-8")
        except UnicodeDecodeError:
            patch_lines.append(
                f"Binary files differ: {relative} "
                f"({hashlib.sha256(before_bytes).hexdigest()} -> "
                f"{hashlib.sha256(after_bytes).hexdigest()})\n"
            )
            continue
        patch_lines.extend(
            unified_text_diff(
                before_text,
                after_text,
                fromfile=f"a/{relative}" if before_path.is_file() else "/dev/null",
                tofile=f"b/{relative}" if after_path.is_file() else "/dev/null",
            )
        )
    return patch_lines


def unified_text_diff(
    before: str,
    after: str,
    *,
    fromfile: str,
    tofile: str,
) -> list[str]:
    marker = "\0GENESIS_NO_NEWLINE"
    while marker in before or marker in after:
        marker += "_"

    def prepared_lines(value: str) -> list[str]:
        lines = value.splitlines()
        if value and not value.endswith(("\n", "\r")):
            lines[-1] += marker
        return lines

    output: list[str] = []
    for line in difflib.unified_diff(
        prepared_lines(before),
        prepared_lines(after),
        fromfile=fromfile,
        tofile=tofile,
        lineterm="",
    ):
        missing_newline = marker in line
        output.append(line.replace(marker, "") + "\n")
        if missing_newline and line[:1] in {"+", "-"}:
            output.append("\\ No newline at end of file\n")
    return output


def safe_component(value: str) -> str:
    cleaned = "".join(
        character if character.isalnum() or character in "-_" else "_"
        for character in value
    )
    return cleaned[:80] or "run"
