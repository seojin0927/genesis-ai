"""Public engine API with dependency-safe lazy exports.

Importing a lightweight module such as ``genesis_ai.engine.scheduler`` must not
initialize PyTorch, Transformers, CUDA, or NumPy. Python executes this package
module before loading a child module, so eager re-exports made isolated
scheduler tests and CPU-only tooling depend on the full model runtime.
"""

from importlib import import_module
from typing import Dict, Tuple

__all__ = [
    "BaseModelEngine",
    "TransformersEngine",
    "ModelRegistry",
    "ModelLoader",
    "PrecisionMode",
    "OffloadStrategy",
    "MemoryManager",
    "MemoryThresholds",
    "VRAMStats",
    "RAMStats",
    "MemorySnapshot",
    "MemoryLeakAlert",
    "InferenceScheduler",
    "InferenceRequest",
    "InferenceResult",
    "Priority",
    "InferenceEngine",
    "ChatMessage",
    "GenerationConfig",
    "InferenceMetrics",
]

_EXPORTS: Dict[str, Tuple[str, str]] = {
    "BaseModelEngine": ("genesis_ai.engine.base_engine", "BaseModelEngine"),
    "TransformersEngine": (
        "genesis_ai.engine.transformers_engine",
        "TransformersEngine",
    ),
    "ModelRegistry": ("genesis_ai.engine.model_registry", "ModelRegistry"),
    "ModelLoader": ("genesis_ai.engine.model_loader", "ModelLoader"),
    "PrecisionMode": ("genesis_ai.engine.model_loader", "PrecisionMode"),
    "OffloadStrategy": ("genesis_ai.engine.model_loader", "OffloadStrategy"),
    "MemoryManager": ("genesis_ai.engine.memory_manager", "MemoryManager"),
    "MemoryThresholds": ("genesis_ai.engine.memory_manager", "MemoryThresholds"),
    "VRAMStats": ("genesis_ai.engine.memory_manager", "VRAMStats"),
    "RAMStats": ("genesis_ai.engine.memory_manager", "RAMStats"),
    "MemorySnapshot": ("genesis_ai.engine.memory_manager", "MemorySnapshot"),
    "MemoryLeakAlert": ("genesis_ai.engine.memory_manager", "MemoryLeakAlert"),
    "InferenceScheduler": (
        "genesis_ai.engine.scheduler",
        "InferenceScheduler",
    ),
    "InferenceRequest": ("genesis_ai.engine.scheduler", "InferenceRequest"),
    "InferenceResult": ("genesis_ai.engine.scheduler", "InferenceResult"),
    "Priority": ("genesis_ai.engine.scheduler", "Priority"),
    "InferenceEngine": (
        "genesis_ai.engine.inference_engine",
        "InferenceEngine",
    ),
    "ChatMessage": ("genesis_ai.engine.inference_engine", "ChatMessage"),
    "GenerationConfig": (
        "genesis_ai.engine.inference_engine",
        "GenerationConfig",
    ),
    "InferenceMetrics": (
        "genesis_ai.engine.inference_engine",
        "InferenceMetrics",
    ),
}


def __getattr__(name: str) -> object:
    """Resolve a public engine symbol only when a caller first requests it."""
    target = _EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

    module_name, attribute_name = target
    value = getattr(import_module(module_name), attribute_name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    """Expose lazy public names to IDEs and interactive introspection."""
    return sorted(set(globals()) | set(__all__))
