"""Activation capture, attention hook, and hidden state tracking utilities for Genesis AI.

This module provides the HookManager class, which acts as a registry for
PyTorch model hooks. It simplifies registering forward/backward hooks, capturing
activations/gradients/attention maps, and removing hooks dynamically.
"""

import logging
import threading
from typing import Any, Callable, Dict, List, Optional
import torch
import torch.nn as nn
from torch.utils.hooks import RemovableHandle

from genesis_ai.utils.errors import SurgeryError

logger = logging.getLogger(__name__)


class HookManager:
    """Singleton registry and manager for PyTorch model hooks.

    Allows user to register, monitor, and clear hooks on specific submodules.
    Keeps track of RemovableHandles to avoid leaking hook callbacks.
    """

    _instance: Optional["HookManager"] = None
    _singleton_lock = threading.Lock()

    def __new__(cls) -> "HookManager":
        with cls._singleton_lock:
            if cls._instance is None:
                cls._instance = super().__new__(cls)
                cls._instance._initialized = False
        return cls._instance

    def __init__(self) -> None:
        if getattr(self, "_initialized", False):
            return
            
        self._lock = threading.Lock()
        # Registry mapping hook_id -> PyTorch RemovableHandle
        self._handles: Dict[str, RemovableHandle] = {}
        self._initialized = True

    def register_forward_hook(
        self,
        model: nn.Module,
        layer_path: str,
        hook_id: str,
        callback: Callable[[nn.Module, Any, Any], Any],
    ) -> None:
        """Registers a custom forward hook on a module.

        Args:
            model: The PyTorch module containing the target layer.
            layer_path: Path of the layer to attach the hook to.
            hook_id: Unique identifier for this hook.
            callback: Hook function with signature (module, input, output) -> None or modified output.

        Raises:
            SurgeryError: If the layer is not found or hook_id is duplicated.
        """
        with self._lock:
            if hook_id in self._handles:
                raise SurgeryError(f"Hook ID '{hook_id}' is already registered.")

            try:
                module = model.get_submodule(layer_path)
                handle = module.register_forward_hook(callback)
                self._handles[hook_id] = handle
                logger.info("Registered forward hook '%s' on layer: %s", hook_id, layer_path)
            except Exception as e:
                raise SurgeryError(
                    f"Failed to register forward hook '{hook_id}' on layer '{layer_path}': {str(e)}"
                ) from e

    def register_backward_hook(
        self,
        model: nn.Module,
        layer_path: str,
        hook_id: str,
        callback: Callable[[nn.Module, Any, Any], Any],
    ) -> None:
        """Registers a custom backward hook on a module.

        Args:
            model: The PyTorch module containing the target layer.
            layer_path: Path of the layer to attach the hook to.
            hook_id: Unique identifier for this hook.
            callback: Hook function with signature (module, grad_input, grad_output) -> None or new grad_input.

        Raises:
            SurgeryError: If the layer is not found or hook_id is duplicated.
        """
        with self._lock:
            if hook_id in self._handles:
                raise SurgeryError(f"Hook ID '{hook_id}' is already registered.")

            try:
                module = model.get_submodule(layer_path)
                # register_full_backward_hook is preferred in PyTorch 1.8+
                if hasattr(module, "register_full_backward_hook"):
                    handle = module.register_full_backward_hook(callback)
                else:
                    handle = module.register_backward_hook(callback)
                self._handles[hook_id] = handle
                logger.info("Registered backward hook '%s' on layer: %s", hook_id, layer_path)
            except Exception as e:
                raise SurgeryError(
                    f"Failed to register backward hook '{hook_id}' on layer '{layer_path}': {str(e)}"
                ) from e

    def register_activation_hook(
        self,
        model: nn.Module,
        layer_path: str,
        hook_id: str,
        storage: Dict[str, Any],
    ) -> None:
        """Registers a forward hook that captures activations (outputs) in a dictionary.

        Args:
            model: The PyTorch module containing the target layer.
            layer_path: Path of the layer.
            hook_id: Unique identifier under which the output tensor will be saved in `storage`.
            storage: A dictionary where the activations will be written.
        """
        def capture_callback(module: nn.Module, input_t: Any, output_t: Any) -> None:
            # Clone and detach to avoid memory leaks and graph dependency
            if isinstance(output_t, torch.Tensor):
                storage[hook_id] = output_t.detach().cpu()
            elif isinstance(output_t, tuple) and len(output_t) > 0 and isinstance(output_t[0], torch.Tensor):
                storage[hook_id] = output_t[0].detach().cpu()
            else:
                storage[hook_id] = output_t

        self.register_forward_hook(model, layer_path, hook_id, capture_callback)

    def register_hidden_state_hook(
        self,
        model: nn.Module,
        layer_path: str,
        hook_id: str,
        storage: Dict[str, Any],
    ) -> None:
        """Registers a forward hook that captures the output hidden states of a layer block.

        Identical in operation to register_activation_hook, but tailored semantically
        for intermediate Transformer blocks.

        Args:
            model: The PyTorch module containing the target layer.
            layer_path: Path of the layer block.
            hook_id: Unique identifier under which the hidden state tensor will be saved.
            storage: A dictionary where the hidden state tensor will be written.
        """
        self.register_activation_hook(model, layer_path, hook_id, storage)

    def register_attention_hook(
        self,
        model: nn.Module,
        layer_path: str,
        hook_id: str,
        storage: Dict[str, Any],
    ) -> None:
        """Registers a forward hook that captures attention scores/maps of an attention block.

        Attempts to extract attention maps if they are part of the module output.

        Args:
            model: The PyTorch module containing the target layer.
            layer_path: Path of the attention block.
            hook_id: Unique identifier under which attention weights will be saved.
            storage: A dictionary where the attention weights will be written.
        """
        def attention_callback(module: nn.Module, input_t: Any, output_t: Any) -> None:
            # Many attention layers in HF transformers return a tuple (attn_output, attn_weights, past_key_value)
            # If output is a tuple, we search for the attention weights tensor (typically index 1)
            if isinstance(output_t, tuple):
                for idx, val in enumerate(output_t):
                    if isinstance(val, torch.Tensor) and val.ndim >= 3:
                        storage[hook_id] = val.detach().cpu()
                        return
                # If no multi-dim tensor found, store the second element or the whole output
                if len(output_t) > 1:
                    storage[hook_id] = output_t[1]
                else:
                    storage[hook_id] = output_t[0]
            elif isinstance(output_t, torch.Tensor):
                storage[hook_id] = output_t.detach().cpu()
            else:
                storage[hook_id] = output_t

        self.register_forward_hook(model, layer_path, hook_id, attention_callback)

    def remove_hook(self, hook_id: str) -> None:
        """Removes a registered hook and deletes it from the manager.

        Args:
            hook_id: The identifier of the hook to remove.

        Raises:
            SurgeryError: If the hook_id is not registered.
        """
        with self._lock:
            if hook_id not in self._handles:
                raise SurgeryError(f"Hook '{hook_id}' is not registered.")
            
            try:
                self._handles[hook_id].remove()
                del self._handles[hook_id]
                logger.info("Successfully removed hook '%s'", hook_id)
            except Exception as e:
                raise SurgeryError(f"Failed to remove hook '{hook_id}': {str(e)}") from e

    def remove_all_hooks(self) -> None:
        """Removes all registered hooks from their respective modules and clears the registry."""
        with self._lock:
            active_ids = list(self._handles.keys())
            for hook_id in active_ids:
                try:
                    self._handles[hook_id].remove()
                    del self._handles[hook_id]
                except Exception as e:
                    logger.error("Failed to remove hook '%s' during batch cleanup: %s", hook_id, e)
            logger.info("Cleared all registered model hooks.")

    def get_registered_hook_ids(self) -> List[str]:
        """Returns a list of all currently registered hook IDs."""
        with self._lock:
            return list(self._handles.keys())
