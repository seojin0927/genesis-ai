"""LoRA adapter lifecycle management for Genesis AI.

This module implements the LoraManager class, providing dynamic LoRA adapter
loading, hot-swapping, merging, unmerging, and multi-adapter coordination
on top of a loaded PEFT-capable model — without reloading the base model.

Design Decisions:
    - The base model is never reloaded during adapter operations (hot-swap).
    - Multiple adapters can coexist simultaneously in the PEFT module graph.
    - Adapter state is tracked per name for safe eviction and auditing.
    - merge_adapter permanently fuses weights (destructive, use with care).
    - unmerge_adapter reverses a merge, restoring adapter parameters.

Usage Example:
    >>> from genesis_ai.adapters.lora_manager import LoraManager
    >>> from peft import LoraConfig, TaskType
    >>> lora_mgr = LoraManager()
    >>> config = LoraConfig(task_type=TaskType.CAUSAL_LM, r=16, lora_alpha=32)
    >>> lora_mgr.load_adapter(model, "code_adapter", config)
    >>> lora_mgr.set_active_adapter(model, "code_adapter")
"""

import logging
import threading
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Set

import torch
import torch.nn as nn
from peft import (
    PeftConfig,
    PeftModel,
    LoraConfig,
    TaskType,
    get_peft_model,
)
from peft.config import PeftConfigMixin

from genesis_ai.utils.errors import AdapterError

logger = logging.getLogger(__name__)


@dataclass
class AdapterRecord:
    """Metadata record for a registered PEFT adapter.

    Attributes:
        name: Unique string identifier for the adapter.
        adapter_type: PEFT adapter type (e.g., 'LORA', 'ADALORA', 'IA3').
        config: The PeftConfig (or subclass) used to create this adapter.
        is_active: Whether this adapter is currently set as the active adapter.
        is_merged: Whether the adapter weights have been merged into the base model.
        source_path: Optional path where this adapter was loaded from.
    """

    name: str
    adapter_type: str
    config: PeftConfigMixin
    is_active: bool = False
    is_merged: bool = False
    source_path: Optional[str] = None


class LoraManager:
    """Dynamic LoRA / PEFT adapter lifecycle manager.

    Manages multiple named PEFT adapters on a single base model instance.
    Supports hot-swapping, merging, unmerging, and safe deletion without
    touching the underlying base model weights.

    Attributes:
        None (all state is held in the adapter registry and the PeftModel).
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # Maps adapter_name -> AdapterRecord
        self._registry: Dict[str, AdapterRecord] = {}

    def initialize_peft_model(
        self,
        base_model: nn.Module,
        config: LoraConfig,
        adapter_name: str = "default",
    ) -> PeftModel:
        """Wraps a base model with PEFT, creating the first adapter.

        Call this once per model to convert a raw model into a PeftModel.
        Subsequent adapters are added via load_adapter().

        Args:
            base_model: The raw PyTorch / Transformers model.
            config: The LoraConfig (or compatible PeftConfig) to apply.
            adapter_name: Name to assign to this initial adapter.

        Returns:
            PeftModel: The model wrapped with PEFT infrastructure.

        Raises:
            AdapterError: If wrapping fails.
        """
        try:
            peft_model = get_peft_model(base_model, config, adapter_name=adapter_name)
            record = AdapterRecord(
                name=adapter_name,
                adapter_type=type(config).__name__,
                config=config,
                is_active=True,
            )
            with self._lock:
                self._registry[adapter_name] = record

            trainable, total = peft_model.get_nb_trainable_parameters()
            logger.info(
                "PeftModel initialized | adapter='%s' | trainable params: %d / %d (%.2f%%)",
                adapter_name,
                trainable,
                total,
                100.0 * trainable / total if total > 0 else 0.0,
            )
            return peft_model
        except Exception as e:
            raise AdapterError(
                f"Failed to initialize PeftModel with adapter '{adapter_name}': {str(e)}"
            ) from e

    def load_adapter(
        self,
        peft_model: PeftModel,
        adapter_name: str,
        adapter_path_or_config,
        is_trainable: bool = False,
    ) -> None:
        """Loads and registers an additional adapter onto an existing PeftModel.

        Supports loading from a local directory or the Hugging Face Hub by path,
        or from a config object for a freshly initialized adapter.

        Args:
            peft_model: The active PeftModel to receive the new adapter.
            adapter_name: Unique name to register this adapter under.
            adapter_path_or_config: Either a string path / HF repo ID to load weights from,
                or a PeftConfig to initialize a new untrained adapter.
            is_trainable: If True, adapter parameters will have requires_grad=True.

        Raises:
            AdapterError: If the adapter name already exists or loading fails.
        """
        with self._lock:
            if adapter_name in self._registry:
                raise AdapterError(
                    f"Adapter '{adapter_name}' is already registered. "
                    "Use set_active_adapter() to switch, or delete first."
                )

        try:
            if isinstance(adapter_path_or_config, str):
                # Load pretrained adapter weights from disk/hub
                peft_model.load_adapter(
                    adapter_path_or_config,
                    adapter_name=adapter_name,
                    is_trainable=is_trainable,
                )
                record = AdapterRecord(
                    name=adapter_name,
                    adapter_type="loaded",
                    config=peft_model.peft_config.get(adapter_name, LoraConfig()),
                    source_path=adapter_path_or_config,
                )
            elif isinstance(adapter_path_or_config, PeftConfigMixin):
                # Add a new, freshly-initialized adapter with given config
                peft_model.add_adapter(adapter_name, adapter_path_or_config)
                record = AdapterRecord(
                    name=adapter_name,
                    adapter_type=type(adapter_path_or_config).__name__,
                    config=adapter_path_or_config,
                )
            else:
                raise AdapterError(
                    f"adapter_path_or_config must be a string path or PeftConfig, "
                    f"got {type(adapter_path_or_config)}"
                )

            with self._lock:
                self._registry[adapter_name] = record

            logger.info("Adapter '%s' loaded and registered.", adapter_name)
        except AdapterError:
            raise
        except Exception as e:
            raise AdapterError(f"Failed to load adapter '{adapter_name}': {str(e)}") from e

    def set_active_adapter(self, peft_model: PeftModel, adapter_name: str) -> None:
        """Sets the named adapter as the active (inference/training) adapter.

        Args:
            peft_model: The active PeftModel.
            adapter_name: The adapter to activate.

        Raises:
            AdapterError: If adapter_name is not registered.
        """
        with self._lock:
            if adapter_name not in self._registry:
                raise AdapterError(
                    f"Adapter '{adapter_name}' is not registered. "
                    f"Registered adapters: {list(self._registry.keys())}"
                )

        try:
            peft_model.set_adapter(adapter_name)

            with self._lock:
                for name, record in self._registry.items():
                    record.is_active = name == adapter_name

            logger.info("Active adapter set to '%s'.", adapter_name)
        except Exception as e:
            raise AdapterError(
                f"Failed to set adapter '{adapter_name}' as active: {str(e)}"
            ) from e

    def disable_adapter(self, peft_model: PeftModel) -> None:
        """Disables all adapters so the model runs on base weights only.

        Useful for baseline comparisons during evaluation or distillation.

        Args:
            peft_model: The active PeftModel.
        """
        try:
            peft_model.disable_adapter_layers()
            with self._lock:
                for record in self._registry.values():
                    record.is_active = False
            logger.info("All adapters disabled. Running on base model weights.")
        except Exception as e:
            raise AdapterError(f"Failed to disable adapters: {str(e)}") from e

    def enable_adapter(self, peft_model: PeftModel) -> None:
        """Re-enables the previously set active adapter layers.

        Args:
            peft_model: The active PeftModel.
        """
        try:
            peft_model.enable_adapter_layers()
            logger.info("Adapter layers re-enabled.")
        except Exception as e:
            raise AdapterError(f"Failed to enable adapters: {str(e)}") from e

    def merge_adapter(self, peft_model: PeftModel, adapter_name: Optional[str] = None) -> None:
        """Merges active (or specified) adapter weights permanently into the base model.

        After merging, the adapter parameters are fused into the base model's
        weight matrices. This is a destructive operation.

        Args:
            peft_model: The PeftModel to perform the merge on.
            adapter_name: Specific adapter to merge. If None, merges the active one.

        Raises:
            AdapterError: If the adapter is already merged or merge fails.

        Warning:
            This operation is not easily reversible. unmerge_adapter() attempts
            to reverse it, but floating-point precision may cause drift.
        """
        target = adapter_name or peft_model.active_adapter
        with self._lock:
            if target not in self._registry:
                raise AdapterError(f"Adapter '{target}' is not registered.")
            if self._registry[target].is_merged:
                raise AdapterError(f"Adapter '{target}' is already merged.")

        try:
            peft_model.merge_adapter()
            with self._lock:
                self._registry[target].is_merged = True
            logger.info("Adapter '%s' merged into base model weights.", target)
        except Exception as e:
            raise AdapterError(f"Failed to merge adapter '{target}': {str(e)}") from e

    def unmerge_adapter(self, peft_model: PeftModel, adapter_name: Optional[str] = None) -> None:
        """Reverses a previous merge, separating adapter weights from the base model.

        Args:
            peft_model: The PeftModel to unmerge on.
            adapter_name: Specific adapter to unmerge. If None, uses the active adapter.

        Raises:
            AdapterError: If the adapter is not merged or unmerge fails.
        """
        target = adapter_name or peft_model.active_adapter
        with self._lock:
            if target not in self._registry:
                raise AdapterError(f"Adapter '{target}' is not registered.")
            if not self._registry[target].is_merged:
                raise AdapterError(f"Adapter '{target}' is not in a merged state.")

        try:
            peft_model.unmerge_adapter()
            with self._lock:
                self._registry[target].is_merged = False
            logger.info("Adapter '%s' unmerged from base model weights.", target)
        except Exception as e:
            raise AdapterError(f"Failed to unmerge adapter '{target}': {str(e)}") from e

    def delete_adapter(self, peft_model: PeftModel, adapter_name: str) -> None:
        """Permanently deletes an adapter from the PeftModel and the registry.

        Args:
            peft_model: The PeftModel to remove the adapter from.
            adapter_name: Name of the adapter to delete.

        Raises:
            AdapterError: If the adapter is not registered or deletion fails.
        """
        with self._lock:
            if adapter_name not in self._registry:
                raise AdapterError(f"Adapter '{adapter_name}' is not registered.")

        try:
            peft_model.delete_adapter(adapter_name)
            with self._lock:
                del self._registry[adapter_name]
            logger.info("Adapter '%s' deleted from model and registry.", adapter_name)
        except Exception as e:
            raise AdapterError(f"Failed to delete adapter '{adapter_name}': {str(e)}") from e

    def save_adapter(
        self, peft_model: PeftModel, adapter_name: str, save_path: str
    ) -> None:
        """Saves adapter weights to disk.

        Args:
            peft_model: The PeftModel containing the adapter.
            adapter_name: Name of adapter to save.
            save_path: Local directory path to save the adapter to.

        Raises:
            AdapterError: If saving fails.
        """
        with self._lock:
            if adapter_name not in self._registry:
                raise AdapterError(f"Adapter '{adapter_name}' is not registered.")

        try:
            peft_model.save_pretrained(save_path, selected_adapters=[adapter_name])
            logger.info("Adapter '%s' saved to '%s'.", adapter_name, save_path)
        except Exception as e:
            raise AdapterError(
                f"Failed to save adapter '{adapter_name}' to '{save_path}': {str(e)}"
            ) from e

    def get_adapter_info(self, adapter_name: str) -> AdapterRecord:
        """Returns the AdapterRecord metadata for a registered adapter.

        Args:
            adapter_name: Name of the adapter to query.

        Returns:
            AdapterRecord: Metadata for the adapter.

        Raises:
            AdapterError: If adapter_name is not registered.
        """
        with self._lock:
            if adapter_name not in self._registry:
                raise AdapterError(f"Adapter '{adapter_name}' is not registered.")
            return self._registry[adapter_name]

    def get_active_adapters(self) -> List[str]:
        """Returns a list of all adapters marked as active."""
        with self._lock:
            return [name for name, rec in self._registry.items() if rec.is_active]

    def list_adapters(self) -> Dict[str, AdapterRecord]:
        """Returns a copy of the full adapter registry."""
        with self._lock:
            return dict(self._registry)
