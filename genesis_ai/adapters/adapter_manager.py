"""High-level PEFT adapter manager for Genesis AI.

This module implements the AdapterManager class, which acts as the unified
orchestrator for all PEFT adapter types (LoRA, QLoRA, AdaLoRA, IA3, etc.).

While LoraManager handles the low-level PEFT API, AdapterManager owns
the relationship between a loaded model engine and its adapters, coordinating
with the ModelRegistry and providing a single point of entry for all adapter ops.

Design Decisions:
    - AdapterManager owns one LoraManager per model instance (keyed by model_id).
    - Model-to-adapter associations are explicit, preventing cross-model contamination.
    - The create_lora_config() factory method enforces sensible defaults.
    - Automatic dtype selection for LoRA matrices follows the base model's dtype.

Usage Example:
    >>> from genesis_ai.adapters.adapter_manager import AdapterManager
    >>> from genesis_ai.engine.model_registry import ModelRegistry
    >>> registry = ModelRegistry()
    >>> adapter_mgr = AdapterManager()
    >>> peft_model = adapter_mgr.attach_lora(
    ...     model_id="Qwen/Qwen2.5-Coder-7B-Instruct",
    ...     adapter_name="coding_v1",
    ...     r=16,
    ...     lora_alpha=32,
    ...     target_modules=["q_proj", "v_proj"],
    ... )
"""

import logging
import threading
from typing import Any, Dict, List, Optional, Union

import torch
from peft import (
    LoraConfig,
    TaskType,
    PeftModel,
)

from genesis_ai.adapters.lora_manager import LoraManager, AdapterRecord
from genesis_ai.engine.base_engine import BaseModelEngine
from genesis_ai.engine.model_registry import ModelRegistry
from genesis_ai.utils.errors import AdapterError

logger = logging.getLogger(__name__)


class AdapterManager:
    """Unified PEFT adapter orchestrator tied to the active model engine.

    Process-wide singleton so attach/list/activate share the same PEFT state.
    """

    _instance: Optional["AdapterManager"] = None
    _singleton_lock = threading.Lock()

    def __new__(cls) -> "AdapterManager":
        with cls._singleton_lock:
            if cls._instance is None:
                cls._instance = super().__new__(cls)
                cls._instance._initialized = False
        return cls._instance

    def __init__(self) -> None:
        if getattr(self, "_initialized", False):
            return
        self._lock = threading.Lock()
        self._lora_managers: Dict[str, LoraManager] = {}
        self._peft_models: Dict[str, PeftModel] = {}
        self._initialized = True

    def clear_model(self, model_id: str) -> None:
        """Drops PEFT wrappers for a model so unload can free VRAM."""
        with self._lock:
            self._peft_models.pop(model_id, None)
            self._lora_managers.pop(model_id, None)
    def _get_engine(self, model_id: str) -> BaseModelEngine:
        """Retrieves the loaded engine from the ModelRegistry.

        Args:
            model_id: The registered model ID.

        Returns:
            BaseModelEngine: The active engine.

        Raises:
            AdapterError: If the model is not loaded.
        """
        registry = ModelRegistry()
        loaded = registry.get_loaded_models()
        if model_id not in loaded:
            raise AdapterError(
                f"Model '{model_id}' is not loaded. Load it via ModelRegistry first."
            )
        return loaded[model_id]

    def _get_lora_manager(self, model_id: str) -> LoraManager:
        """Returns or creates a LoraManager for the given model_id."""
        with self._lock:
            if model_id not in self._lora_managers:
                self._lora_managers[model_id] = LoraManager()
            return self._lora_managers[model_id]

    # ------------------------------------------------------------------
    # LoRA Initialization and Attachment
    # ------------------------------------------------------------------

    def attach_lora(
        self,
        model_id: str,
        adapter_name: str,
        r: int = 16,
        lora_alpha: int = 32,
        lora_dropout: float = 0.05,
        target_modules: Optional[List[str]] = None,
        bias: str = "none",
        task_type: TaskType = TaskType.CAUSAL_LM,
    ) -> PeftModel:
        """Creates a LoRA config and wraps the specified model engine with PEFT.

        Args:
            model_id: Registered model ID in the ModelRegistry.
            adapter_name: Name to assign to the new adapter.
            r: LoRA rank (dimensionality of the low-rank matrices).
            lora_alpha: Scaling factor for LoRA weights.
            lora_dropout: Dropout probability on the LoRA layers.
            target_modules: List of module names to apply LoRA to.
                            If None, PEFT selects query/value projections by default.
            bias: Bias handling ('none', 'all', 'lora_only').
            task_type: HuggingFace PEFT TaskType for the model.

        Returns:
            PeftModel: The PEFT-wrapped model ready for training or inference.

        Raises:
            AdapterError: If PEFT initialization fails or model is not loaded.
        """
        engine = self._get_engine(model_id)

        config = self.create_lora_config(
            r=r,
            lora_alpha=lora_alpha,
            lora_dropout=lora_dropout,
            target_modules=target_modules,
            bias=bias,
            task_type=task_type,
        )

        lora_mgr = self._get_lora_manager(model_id)
        peft_model = lora_mgr.initialize_peft_model(
            engine.model, config, adapter_name=adapter_name
        )

        with self._lock:
            self._peft_models[model_id] = peft_model

        logger.info(
            "LoRA adapter '%s' attached to model '%s' (r=%d, alpha=%d).",
            adapter_name,
            model_id,
            r,
            lora_alpha,
        )
        return peft_model

    def load_pretrained_adapter(
        self,
        model_id: str,
        adapter_name: str,
        adapter_path: str,
        is_trainable: bool = False,
    ) -> None:
        """Loads a pretrained adapter from disk or Hugging Face Hub.

        Args:
            model_id: The model to attach the adapter to.
            adapter_name: Name to register this adapter under.
            adapter_path: Local directory path or HF Hub repo ID.
            is_trainable: Whether to make adapter parameters trainable.

        Raises:
            AdapterError: If the model has no PeftModel wrapper or load fails.
        """
        peft_model = self._require_peft_model(model_id)
        lora_mgr = self._get_lora_manager(model_id)
        lora_mgr.load_adapter(peft_model, adapter_name, adapter_path, is_trainable)

    # ------------------------------------------------------------------
    # Adapter State Control
    # ------------------------------------------------------------------

    def set_active_adapter(self, model_id: str, adapter_name: str) -> None:
        """Switches the active adapter for the specified model.

        Args:
            model_id: The model whose adapter to switch.
            adapter_name: The adapter to activate.
        """
        peft_model = self._require_peft_model(model_id)
        lora_mgr = self._get_lora_manager(model_id)
        lora_mgr.set_active_adapter(peft_model, adapter_name)

    def disable_adapters(self, model_id: str) -> None:
        """Disables all adapters for the model to run pure base weights.

        Args:
            model_id: The model ID whose adapters to disable.
        """
        peft_model = self._require_peft_model(model_id)
        lora_mgr = self._get_lora_manager(model_id)
        lora_mgr.disable_adapter(peft_model)

    def enable_adapters(self, model_id: str) -> None:
        """Re-enables adapter layers for the model.

        Args:
            model_id: The model ID whose adapters to enable.
        """
        peft_model = self._require_peft_model(model_id)
        lora_mgr = self._get_lora_manager(model_id)
        lora_mgr.enable_adapter(peft_model)

    def merge_adapter(self, model_id: str, adapter_name: Optional[str] = None) -> None:
        """Merges adapter weights into base model for faster inference.

        Args:
            model_id: The model ID.
            adapter_name: The adapter to merge. If None, merges the active adapter.
        """
        peft_model = self._require_peft_model(model_id)
        lora_mgr = self._get_lora_manager(model_id)
        lora_mgr.merge_adapter(peft_model, adapter_name)

    def unmerge_adapter(self, model_id: str, adapter_name: Optional[str] = None) -> None:
        """Separates a previously merged adapter from the base model.

        Args:
            model_id: The model ID.
            adapter_name: The adapter to unmerge. If None, uses the active adapter.
        """
        peft_model = self._require_peft_model(model_id)
        lora_mgr = self._get_lora_manager(model_id)
        lora_mgr.unmerge_adapter(peft_model, adapter_name)

    def delete_adapter(self, model_id: str, adapter_name: str) -> None:
        """Deletes an adapter from the PeftModel and registry.

        Args:
            model_id: The model ID.
            adapter_name: The adapter to delete.
        """
        peft_model = self._require_peft_model(model_id)
        lora_mgr = self._get_lora_manager(model_id)
        lora_mgr.delete_adapter(peft_model, adapter_name)

    def save_adapter(self, model_id: str, adapter_name: str, save_path: str) -> None:
        """Saves a named adapter to a local directory.

        Args:
            model_id: The model ID.
            adapter_name: The adapter to save.
            save_path: Directory path to save the adapter files.
        """
        peft_model = self._require_peft_model(model_id)
        lora_mgr = self._get_lora_manager(model_id)
        lora_mgr.save_adapter(peft_model, adapter_name, save_path)

    # ------------------------------------------------------------------
    # Introspection
    # ------------------------------------------------------------------

    def list_adapters(self, model_id: str) -> Dict[str, AdapterRecord]:
        """Returns all registered adapters for a model.

        Args:
            model_id: The model ID to query.

        Returns:
            Dict[str, AdapterRecord]: The adapter registry for this model.
        """
        lora_mgr = self._get_lora_manager(model_id)
        return lora_mgr.list_adapters()

    def get_active_adapters(self, model_id: str) -> List[str]:
        """Returns a list of currently active adapter names for a model.

        Args:
            model_id: The model ID to query.

        Returns:
            List[str]: Names of active adapters.
        """
        lora_mgr = self._get_lora_manager(model_id)
        return lora_mgr.get_active_adapters()

    def get_peft_model(self, model_id: str) -> Optional[PeftModel]:
        """Returns the PeftModel instance for a given model ID.

        Args:
            model_id: The model ID to query.

        Returns:
            Optional[PeftModel]: The PeftModel, or None if not initialized.
        """
        with self._lock:
            return self._peft_models.get(model_id)

    # ------------------------------------------------------------------
    # Config Factory
    # ------------------------------------------------------------------

    @staticmethod
    def create_lora_config(
        r: int = 16,
        lora_alpha: int = 32,
        lora_dropout: float = 0.05,
        target_modules: Optional[List[str]] = None,
        bias: str = "none",
        task_type: TaskType = TaskType.CAUSAL_LM,
        use_rslora: bool = False,
        use_dora: bool = False,
    ) -> LoraConfig:
        """Factory method to create a LoraConfig with sensible defaults.

        Args:
            r: LoRA rank.
            lora_alpha: LoRA scaling factor.
            lora_dropout: Dropout probability for LoRA layers.
            target_modules: Modules to apply LoRA to.
            bias: Bias handling strategy.
            task_type: PEFT TaskType (CAUSAL_LM for decoder-only models).
            use_rslora: If True, use rank-stabilized LoRA (rsLoRA).
            use_dora: If True, use DoRA (Decomposed LoRA) instead of standard LoRA.

        Returns:
            LoraConfig: A fully populated PEFT LoraConfig.

        Example:
            >>> config = AdapterManager.create_lora_config(r=8, lora_alpha=16)
        """
        return LoraConfig(
            r=r,
            lora_alpha=lora_alpha,
            lora_dropout=lora_dropout,
            target_modules=target_modules,
            bias=bias,
            task_type=task_type,
            use_rslora=use_rslora,
            use_dora=use_dora,
        )

    # ------------------------------------------------------------------
    # Private Helpers
    # ------------------------------------------------------------------

    def _require_peft_model(self, model_id: str) -> PeftModel:
        """Returns the PeftModel for a model_id, raising if not initialized.

        Args:
            model_id: The model ID.

        Returns:
            PeftModel: The active PeftModel.

        Raises:
            AdapterError: If PeftModel has not been initialized.
        """
        with self._lock:
            peft_model = self._peft_models.get(model_id)
        if peft_model is None:
            raise AdapterError(
                f"No PeftModel found for model '{model_id}'. "
                "Call attach_lora() first to initialize the PEFT wrapper."
            )
        return peft_model
