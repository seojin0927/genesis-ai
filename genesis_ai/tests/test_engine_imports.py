"""Regression tests for dependency-safe engine package imports."""

import os
from pathlib import Path
import subprocess
import sys


PROJECT_ROOT = Path(__file__).resolve().parents[2]


def run_isolated_import(source: str) -> subprocess.CompletedProcess[str]:
    """Execute an import assertion in a clean interpreter process."""
    environment = os.environ.copy()
    current_python_path = environment.get("PYTHONPATH", "")
    environment["PYTHONPATH"] = os.pathsep.join(
        value
        for value in (str(PROJECT_ROOT), current_python_path)
        if value
    )
    return subprocess.run(
        [sys.executable, "-c", source],
        check=False,
        capture_output=True,
        text=True,
        timeout=15,
        env=environment,
    )


def test_scheduler_import_does_not_load_model_runtime() -> None:
    """Scheduler-only consumers must not initialize heavy model dependencies."""
    result = run_isolated_import(
        "\n".join(
            [
                "import sys",
                "from genesis_ai.engine.scheduler import InferenceScheduler",
                "assert InferenceScheduler is not None",
                "assert 'torch' not in sys.modules",
                "assert 'transformers' not in sys.modules",
                "assert 'numpy' not in sys.modules",
                "assert 'huggingface_hub' not in sys.modules",
            ]
        )
    )

    assert result.returncode == 0, result.stderr


def test_public_scheduler_exports_remain_compatible() -> None:
    """Lazy loading must preserve the existing package-level import contract."""
    result = run_isolated_import(
        "\n".join(
            [
                "import sys",
                "from genesis_ai.engine import InferenceRequest, Priority",
                "request = InferenceRequest(priority=Priority.HIGH, prompt='test')",
                "assert request.prompt == 'test'",
                "assert 'torch' not in sys.modules",
            ]
        )
    )

    assert result.returncode == 0, result.stderr


def test_inference_contract_import_does_not_load_model_frameworks() -> None:
    """Inference data contracts and cancellation tests stay lightweight."""
    result = run_isolated_import(
        "\n".join(
            [
                "import sys",
                "from genesis_ai.engine.inference_engine import ChatMessage, GenerationConfig",
                "assert ChatMessage(role='user', content='x').content == 'x'",
                "assert GenerationConfig().max_new_tokens > 0",
                "assert 'torch' not in sys.modules",
                "assert 'transformers' not in sys.modules",
                "assert 'numpy' not in sys.modules",
                "assert 'huggingface_hub' not in sys.modules",
            ]
        )
    )

    assert result.returncode == 0, result.stderr
