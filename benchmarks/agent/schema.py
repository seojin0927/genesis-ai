"""Strict benchmark task and agent-result contracts."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
import json
import math
from pathlib import Path, PurePosixPath
import re
from typing import Any, Mapping, Sequence


TASK_ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9._-]{2,79}$")
SUPPORTED_SCHEMA_VERSION = 1


class SchemaError(ValueError):
    """Raised when a corpus manifest or adapter result violates its contract."""


class Language(str, Enum):
    TYPESCRIPT = "typescript"
    PYTHON = "python"
    RUST = "rust"


class TaskCategory(str, Enum):
    TARGETED_EDIT = "targeted-edit"
    MULTI_FILE_FEATURE = "multi-file-feature"
    REFACTOR = "refactor"
    RUNTIME_DEBUG = "runtime-debug"
    FAILURE_RECOVERY = "failure-recovery"


class AgentRunStatus(str, Enum):
    COMPLETED = "completed"
    FAILED = "failed"
    ABORTED = "aborted"


@dataclass(frozen=True)
class ValidationCommand:
    id: str
    argv: tuple[str, ...]
    timeout_seconds: float = 60.0
    expected_exit_code: int = 0
    environment: Mapping[str, str] = field(default_factory=dict)

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any]) -> "ValidationCommand":
        command_id = require_string(value, "id")
        argv_value = value.get("argv")
        if (
            not isinstance(argv_value, list)
            or not argv_value
            or not all(isinstance(item, str) and item for item in argv_value)
        ):
            raise SchemaError(f"validation command {command_id!r} requires non-empty argv")
        timeout = require_number(value, "timeout_seconds", default=60.0)
        if timeout <= 0 or timeout > 900:
            raise SchemaError(
                f"validation command {command_id!r} timeout must be in (0, 900]"
            )
        expected_exit_code = value.get("expected_exit_code", 0)
        if not isinstance(expected_exit_code, int):
            raise SchemaError(
                f"validation command {command_id!r} expected_exit_code must be int"
            )
        environment = value.get("environment", {})
        if not isinstance(environment, dict) or not all(
            isinstance(key, str) and isinstance(item, str)
            for key, item in environment.items()
        ):
            raise SchemaError(
                f"validation command {command_id!r} environment must be string map"
            )
        return cls(
            id=command_id,
            argv=tuple(argv_value),
            timeout_seconds=float(timeout),
            expected_exit_code=expected_exit_code,
            environment=dict(environment),
        )


@dataclass(frozen=True)
class BenchmarkTask:
    schema_version: int
    id: str
    title: str
    language: Language
    category: TaskCategory
    prompt: str
    fixture_directory: Path
    oracle_patch: Path
    allowed_change_globs: tuple[str, ...]
    forbidden_change_globs: tuple[str, ...]
    required_paths: tuple[str, ...]
    validation_commands: tuple[ValidationCommand, ...]
    agent_timeout_seconds: float
    tags: tuple[str, ...]
    manifest_path: Path


@dataclass(frozen=True)
class ToolCallSummary:
    name: str
    fingerprint: str
    success: bool

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any]) -> "ToolCallSummary":
        return cls(
            name=require_string(value, "name"),
            fingerprint=require_string(value, "fingerprint"),
            success=require_bool(value, "success"),
        )


@dataclass(frozen=True)
class AgentAdapterResult:
    schema_version: int
    run_id: str
    task_id: str
    model_id: str
    provider_type: str
    provider_endpoint_sha256: str
    status: AgentRunStatus
    started_at_ms: int
    ended_at_ms: int
    first_valid_edit_ms: int | None

    replans: int
    diagnostics_retries: int
    input_tokens: int
    output_tokens: int
    user_undo_count: int
    dropped_tool_calls: int
    dropped_model_calls: int
    dropped_failures: int
    tool_calls: tuple[ToolCallSummary, ...]
    error: str | None = None
    ttft_model_ms: float | None = None
    ttft_server_ms: float | None = None
    ttft_client_ms: float | None = None
    tps: float | None = None
    model_calls_by_stage: Mapping[str, Mapping[str, int]] = field(default_factory=dict)

    @property
    def wall_time_ms(self) -> int:
        return max(0, self.ended_at_ms - self.started_at_ms)

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any]) -> "AgentAdapterResult":
        schema_version = require_int(value, "schema_version")
        if schema_version != SUPPORTED_SCHEMA_VERSION:
            raise SchemaError(
                f"unsupported adapter schema_version={schema_version}"
            )
        status_raw = require_string(value, "status")
        try:
            status = AgentRunStatus(status_raw)
        except ValueError as error:
            raise SchemaError(f"invalid adapter status={status_raw!r}") from error

        first_edit = value.get("first_valid_edit_ms")
        if first_edit is not None and (
            not isinstance(first_edit, int) or isinstance(first_edit, bool) or first_edit < 0
        ):
            raise SchemaError("first_valid_edit_ms must be a non-negative int or null")
        tool_calls_raw = value.get("tool_calls", [])
        if not isinstance(tool_calls_raw, list):
            raise SchemaError("tool_calls must be an array")
        if len(tool_calls_raw) > 1_000:
            raise SchemaError("tool_calls must contain at most 1000 entries")

        endpoint_sha256 = (
            optional_string(value, "provider_endpoint_sha256") or "0" * 64
        )
        if not re.fullmatch(r"[a-f0-9]{64}", endpoint_sha256):
            raise SchemaError(
                "provider_endpoint_sha256 must be a lowercase SHA-256 digest"
            )
        result = cls(
            schema_version=schema_version,
            run_id=require_string(value, "run_id"),
            task_id=require_string(value, "task_id"),
            model_id=optional_string(value, "model_id") or "unknown",
            provider_type=optional_string(value, "provider_type") or "unknown",
            provider_endpoint_sha256=endpoint_sha256,
            status=status,
            started_at_ms=require_non_negative_int(value, "started_at_ms"),
            ended_at_ms=require_non_negative_int(value, "ended_at_ms"),
            first_valid_edit_ms=first_edit,
            replans=require_non_negative_int(value, "replans", default=0),
            diagnostics_retries=require_non_negative_int(
                value, "diagnostics_retries", default=0
            ),
            input_tokens=require_non_negative_int(value, "input_tokens", default=0),
            output_tokens=require_non_negative_int(value, "output_tokens", default=0),
            user_undo_count=require_non_negative_int(
                value, "user_undo_count", default=0
            ),
            dropped_tool_calls=require_non_negative_int(
                value, "dropped_tool_calls", default=0
            ),
            dropped_model_calls=require_non_negative_int(
                value, "dropped_model_calls", default=0
            ),
            dropped_failures=require_non_negative_int(
                value, "dropped_failures", default=0
            ),
            tool_calls=tuple(
                ToolCallSummary.from_mapping(require_mapping(item, "tool_call"))
                for item in tool_calls_raw
            ),
            model_calls_by_stage=value.get("model_calls_by_stage", {}),
            ttft_model_ms=value.get("ttft_model_ms"),
            ttft_server_ms=value.get("ttft_server_ms"),
            ttft_client_ms=value.get("ttft_client_ms"),
            tps=value.get("tps"),
            error=optional_string(value, "error"),
        )
        if result.ended_at_ms < result.started_at_ms:
            raise SchemaError("ended_at_ms must be greater than or equal to started_at_ms")
        if (
            result.first_valid_edit_ms is not None
            and result.first_valid_edit_ms > result.wall_time_ms
        ):
            raise SchemaError(
                "first_valid_edit_ms must not exceed adapter wall time"
            )
        return result


def load_benchmark_task(manifest_path: Path) -> BenchmarkTask:
    """Load and validate one task manifest without accepting implicit defaults."""
    path = manifest_path.resolve()
    try:
        raw = json.loads(
            path.read_text(encoding="utf-8"),
            parse_constant=reject_json_constant,
        )
    except (OSError, json.JSONDecodeError) as error:
        raise SchemaError(f"cannot read task manifest {path}: {error}") from error
    data = require_mapping(raw, str(path))

    schema_version = require_int(data, "schema_version")
    if schema_version != SUPPORTED_SCHEMA_VERSION:
        raise SchemaError(f"{path}: unsupported schema_version={schema_version}")

    task_id = require_string(data, "id")
    if not TASK_ID_PATTERN.fullmatch(task_id):
        raise SchemaError(f"{path}: invalid task id {task_id!r}")

    try:
        language = Language(require_string(data, "language"))
        category = TaskCategory(require_string(data, "category"))
    except ValueError as error:
        raise SchemaError(f"{path}: unsupported language or category") from error

    task_root = path.parent
    fixture_directory = resolve_child(task_root, require_string(data, "fixture_directory"))
    oracle_patch = resolve_child(task_root, require_string(data, "oracle_patch"))
    if not fixture_directory.is_dir():
        raise SchemaError(f"{path}: fixture directory does not exist: {fixture_directory}")
    if not oracle_patch.is_file():
        raise SchemaError(f"{path}: oracle patch does not exist: {oracle_patch}")

    allowed = require_string_list(data, "allowed_change_globs")
    if not allowed:
        raise SchemaError(f"{path}: allowed_change_globs must not be empty")
    forbidden = require_string_list(data, "forbidden_change_globs", default=[])
    required_paths = require_string_list(data, "required_paths", default=[])
    for pattern in [*allowed, *forbidden]:
        validate_relative_corpus_path(pattern, "change glob", allow_glob=True)
    for required_path in required_paths:
        validate_relative_corpus_path(required_path, "required path", allow_glob=False)
    if len(required_paths) != len(set(required_paths)):
        raise SchemaError(f"{path}: required_paths contains duplicates")
    validations_raw = data.get("validation_commands")
    if not isinstance(validations_raw, list) or not validations_raw:
        raise SchemaError(f"{path}: validation_commands must not be empty")

    timeout = require_number(data, "agent_timeout_seconds")
    if timeout <= 0 or timeout > 3600:
        raise SchemaError(f"{path}: agent_timeout_seconds must be in (0, 3600]")

    validations = tuple(
        ValidationCommand.from_mapping(require_mapping(item, "validation_command"))
        for item in validations_raw
    )
    validation_ids = [validation.id for validation in validations]
    if len(validation_ids) != len(set(validation_ids)):
        raise SchemaError(f"{path}: validation command ids must be unique")

    return BenchmarkTask(
        schema_version=schema_version,
        id=task_id,
        title=require_string(data, "title"),
        language=language,
        category=category,
        prompt=require_string(data, "prompt"),
        fixture_directory=fixture_directory,
        oracle_patch=oracle_patch,
        allowed_change_globs=tuple(allowed),
        forbidden_change_globs=tuple(forbidden),
        required_paths=tuple(required_paths),
        validation_commands=validations,
        agent_timeout_seconds=float(timeout),
        tags=tuple(require_string_list(data, "tags", default=[])),
        manifest_path=path,
    )


def validate_relative_corpus_path(
    value: str,
    label: str,
    *,
    allow_glob: bool,
) -> None:
    normalized = value.replace("\\", "/")
    if (
        "\x00" in normalized
        or normalized.startswith("/")
        or re.match(r"^[A-Za-z]:", normalized)
        or ".." in PurePosixPath(normalized).parts
    ):
        raise SchemaError(f"{label} must stay inside the workspace: {value!r}")
    if not allow_glob and any(character in normalized for character in "*?[]"):
        raise SchemaError(f"{label} must not contain glob syntax: {value!r}")
    if allow_glob and any(character in normalized for character in "[]{}!"):
        raise SchemaError(
            f"{label} uses unsupported glob syntax; only *, **, and ? are allowed: "
            f"{value!r}"
        )


def load_adapter_result(path: Path) -> AgentAdapterResult:
    try:
        raw = json.loads(
            path.read_text(encoding="utf-8"),
            parse_constant=reject_json_constant,
        )
    except (OSError, json.JSONDecodeError) as error:
        raise SchemaError(f"cannot read adapter result {path}: {error}") from error
    return AgentAdapterResult.from_mapping(require_mapping(raw, str(path)))


def resolve_child(parent: Path, relative: str) -> Path:
    candidate = (parent / relative).resolve()
    try:
        candidate.relative_to(parent.resolve())
    except ValueError as error:
        raise SchemaError(f"path escapes task directory: {relative!r}") from error
    return candidate


def require_mapping(value: Any, label: str) -> Mapping[str, Any]:
    if not isinstance(value, dict) or not all(isinstance(key, str) for key in value):
        raise SchemaError(f"{label} must be an object")
    return value


def require_string(value: Mapping[str, Any], key: str) -> str:
    item = value.get(key)
    if not isinstance(item, str) or not item.strip():
        raise SchemaError(f"{key} must be a non-empty string")
    return item


def optional_string(value: Mapping[str, Any], key: str) -> str | None:
    item = value.get(key)
    if item is None:
        return None
    if not isinstance(item, str):
        raise SchemaError(f"{key} must be a string or null")
    return item


def require_bool(value: Mapping[str, Any], key: str) -> bool:
    item = value.get(key)
    if not isinstance(item, bool):
        raise SchemaError(f"{key} must be a boolean")
    return item


def require_int(value: Mapping[str, Any], key: str) -> int:
    item = value.get(key)
    if not isinstance(item, int) or isinstance(item, bool):
        raise SchemaError(f"{key} must be an int")
    return item


def require_non_negative_int(
    value: Mapping[str, Any], key: str, default: int | None = None
) -> int:
    item = value.get(key, default)
    if not isinstance(item, int) or isinstance(item, bool) or item < 0:
        raise SchemaError(f"{key} must be a non-negative int")
    return item


def require_number(
    value: Mapping[str, Any], key: str, default: float | None = None
) -> float:
    item = value.get(key, default)
    if (
        not isinstance(item, (int, float))
        or isinstance(item, bool)
        or not math.isfinite(float(item))
    ):
        raise SchemaError(f"{key} must be a number")
    return float(item)


def reject_json_constant(value: str) -> None:
    raise SchemaError(f"non-finite JSON number is forbidden: {value}")


def require_string_list(
    value: Mapping[str, Any],
    key: str,
    default: Sequence[str] | None = None,
) -> list[str]:
    item = value.get(key, list(default) if default is not None else None)
    if not isinstance(item, list) or not all(
        isinstance(entry, str) and entry for entry in item
    ):
        raise SchemaError(f"{key} must be an array of non-empty strings")
    return list(item)
