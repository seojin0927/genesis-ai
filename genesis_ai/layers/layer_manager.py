"""Model surgery and layer editing utilities for Genesis AI.

This module provides the LayerManager class and helper functions to inspect,
replace, insert, delete, duplicate, slice, and prune PyTorch model layers.
"""

import copy
from typing import Tuple, Union, Optional
import torch
import torch.nn as nn
import torch.nn.utils.prune as prune

from genesis_ai.utils.errors import SurgeryError

def _get_parent_and_key(model: nn.Module, path: str) -> Tuple[nn.Module, str]:
    """Helper to traverse a path and retrieve the parent module and target key.

    Args:
        model: The root PyTorch module.
        path: The dot-separated attribute path (e.g. 'transformer.h.0').

    Returns:
        Tuple[nn.Module, str]: The parent module and the attribute key or index.

    Raises:
        SurgeryError: If the path is invalid or cannot be traversed.
    """
    if not path:
        raise SurgeryError("Path cannot be empty.")
    
    parts = path.split(".")
    parent = model
    
    try:
        for i in range(len(parts) - 1):
            part = parts[i]
            if isinstance(parent, (nn.ModuleList, nn.Sequential)):
                parent = parent[int(part)]
            elif isinstance(parent, nn.ModuleDict):
                parent = parent[part]
            else:
                parent = getattr(parent, part)
        return parent, parts[-1]
    except Exception as e:
        raise SurgeryError(f"Failed to resolve path '{path}' in model: {str(e)}") from e


class LayerManager:
    """Manager for dynamic model surgery and layer-level modifications.

    Provides high-level actions to edit the topology and gradient settings
    of PyTorch models.
    """

    @staticmethod
    def get_layer(model: nn.Module, layer_path: str) -> nn.Module:
        """Retrieves a layer (submodule) from a model using its dot-separated path.

        Args:
            model: The PyTorch module to inspect.
            layer_path: Path to the target submodule (e.g. 'model.layers.0.self_attn').

        Returns:
            nn.Module: The requested layer submodule.

        Raises:
            SurgeryError: If the layer path does not exist.
        """
        try:
            return model.get_submodule(layer_path)
        except Exception as e:
            raise SurgeryError(f"Layer not found at path '{layer_path}': {str(e)}") from e

    @staticmethod
    def replace_layer(model: nn.Module, layer_path: str, new_layer: nn.Module) -> None:
        """Replaces a layer at the specified path with a new layer.

        Args:
            model: The PyTorch module to modify.
            layer_path: Path of the layer to replace.
            new_layer: The new replacement module.

        Raises:
            SurgeryError: If replacement fails.
        """
        try:
            parent, key = _get_parent_and_key(model, layer_path)
            if isinstance(parent, (nn.ModuleList, nn.Sequential)):
                parent[int(key)] = new_layer
            elif isinstance(parent, nn.ModuleDict):
                parent[key] = new_layer
            else:
                setattr(parent, key, new_layer)
        except Exception as e:
            raise SurgeryError(f"Failed to replace layer at '{layer_path}': {str(e)}") from e

    @staticmethod
    def insert_layer(model: nn.Module, list_path: str, index: int, new_layer: nn.Module) -> None:
        """Inserts a layer into a Sequential or ModuleList container at a specific index.

        Args:
            model: The PyTorch module to modify.
            list_path: Path to the ModuleList or Sequential container. If empty, uses the root.
            index: The index position at which to insert the layer.
            new_layer: The new module to insert.

        Raises:
            SurgeryError: If insertion fails.
        """
        try:
            container = model.get_submodule(list_path) if list_path else model
            
            if isinstance(container, nn.ModuleList):
                layers = list(container)
                layers.insert(index, new_layer)
                new_container = nn.ModuleList(layers)
                if list_path:
                    LayerManager.replace_layer(model, list_path, new_container)
                else:
                    raise SurgeryError("Cannot insert directly into root if root is not a list/sequential container.")
            elif isinstance(container, nn.Sequential):
                layers = list(container.children())
                layers.insert(index, new_layer)
                new_container = nn.Sequential(*layers)
                if list_path:
                    LayerManager.replace_layer(model, list_path, new_container)
                else:
                    raise SurgeryError("Cannot insert directly into root if root is not a list/sequential container.")
            else:
                raise TypeError(f"Target container at '{list_path}' must be ModuleList or Sequential, got {type(container)}")
        except Exception as e:
            raise SurgeryError(f"Failed to insert layer into '{list_path}' at index {index}: {str(e)}") from e

    @staticmethod
    def delete_layer(model: nn.Module, layer_path: str) -> None:
        """Deletes a layer by removing it from its container or replacing it with nn.Identity.

        If the parent is a ModuleList or Sequential container, it is removed entirely.
        Otherwise, it is replaced with `nn.Identity()` to preserve execution paths.

        Args:
            model: The PyTorch module to modify.
            layer_path: Path to the layer to delete.

        Raises:
            SurgeryError: If deletion fails.
        """
        try:
            parent, key = _get_parent_and_key(model, layer_path)
            if isinstance(parent, (nn.ModuleList, nn.Sequential)):
                idx = int(key)
                layers = list(parent)
                del layers[idx]
                
                if isinstance(parent, nn.ModuleList):
                    new_container = nn.ModuleList(layers)
                else:
                    new_container = nn.Sequential(*layers)
                
                parent_path = ".".join(layer_path.split(".")[:-1])
                if parent_path:
                    LayerManager.replace_layer(model, parent_path, new_container)
                else:
                    raise SurgeryError("Cannot delete direct element of root module list.")
            else:
                # Replace with Identity to bypass forward execution cleanly
                setattr(parent, key, nn.Identity())
        except Exception as e:
            raise SurgeryError(f"Failed to delete layer at '{layer_path}': {str(e)}") from e

    @staticmethod
    def freeze_layer(layer: nn.Module) -> None:
        """Freezes all parameters within the specified layer (requires_grad = False).

        Args:
            layer: The module layer to freeze.
        """
        for param in layer.parameters():
            param.requires_grad = False

    @staticmethod
    def unfreeze_layer(layer: nn.Module) -> None:
        """Unfreezes all parameters within the specified layer (requires_grad = True).

        Args:
            layer: The module layer to unfreeze.
        """
        for param in layer.parameters():
            param.requires_grad = True

    @staticmethod
    def duplicate_layer(model: nn.Module, layer_path: str) -> nn.Module:
        """Duplicates a layer using a deep copy.

        Args:
            model: The PyTorch module containing the layer.
            layer_path: Path of the layer to duplicate.

        Returns:
            nn.Module: The duplicated module.
        """
        layer = LayerManager.get_layer(model, layer_path)
        return copy.deepcopy(layer)

    @staticmethod
    def slice_layer(model: nn.Module, list_path: str, start_idx: int, end_idx: int) -> None:
        """Slices a Sequential or ModuleList container, keeping only layers from start to end index.

        Args:
            model: The PyTorch module to slice.
            list_path: Path to the ModuleList or Sequential container.
            start_idx: Start index (inclusive).
            end_idx: End index (exclusive).

        Raises:
            SurgeryError: If slicing fails.
        """
        try:
            container = model.get_submodule(list_path) if list_path else model
            if isinstance(container, nn.ModuleList):
                layers = list(container)[start_idx:end_idx]
                new_container = nn.ModuleList(layers)
                LayerManager.replace_layer(model, list_path, new_container)
            elif isinstance(container, nn.Sequential):
                layers = list(container.children())[start_idx:end_idx]
                new_container = nn.Sequential(*layers)
                LayerManager.replace_layer(model, list_path, new_container)
            else:
                raise TypeError(f"Target container at '{list_path}' must be ModuleList or Sequential, got {type(container)}")
        except Exception as e:
            raise SurgeryError(f"Failed to slice container at '{list_path}': {str(e)}") from e

    @staticmethod
    def prune_layer(layer: nn.Module, amount: float, name: str = "weight") -> None:
        """Applies unstructured L1 weight pruning to the layer parameters.

        Removes weight connections permanently.

        Args:
            layer: The module layer to prune.
            amount: Fraction of weights to prune (between 0.0 and 1.0).
            name: Name of the parameter to prune (defaults to 'weight').

        Raises:
            SurgeryError: If pruning fails.
        """
        if not (0.0 <= amount <= 1.0):
            raise SurgeryError("Pruning amount must be between 0.0 and 1.0")
            
        try:
            for _, module in layer.named_modules():
                if hasattr(module, name) and getattr(module, name) is not None:
                    # Apply L1 unstructured pruning
                    prune.l1_unstructured(module, name=name, amount=amount)
                    # Make pruning permanent by removing original reparameterization
                    prune.remove(module, name)
        except Exception as e:
            raise SurgeryError(f"Failed to prune layer: {str(e)}") from e
