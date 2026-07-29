"""Weight surgery and parameter mutation utilities for Genesis AI.

This module provides the WeightManager class and helper functions to inspect,
mutate, scale, merge, export, import, perturb, and compare parameter weights.
"""

from typing import Dict, Any
import torch
import torch.nn as nn
from safetensors.torch import save_file, load_file

from genesis_ai.utils.errors import SurgeryError

def _resolve_parameter(model: nn.Module, path: str) -> nn.Parameter:
    """Resolves a parameter path into a nn.Parameter object.

    Handles cases where the path points to a Parameter directly, or to a
    Module containing a `.weight` attribute.

    Args:
        model: The root PyTorch module.
        path: Path to the target parameter.

    Returns:
        nn.Parameter: The resolved parameter tensor.

    Raises:
        SurgeryError: If the parameter cannot be found.
    """
    try:
        return model.get_parameter(path)
    except AttributeError:
        try:
            module = model.get_submodule(path)
            if hasattr(module, "weight") and isinstance(module.weight, nn.Parameter):
                return module.weight
            raise SurgeryError(f"Submodule at '{path}' does not contain a 'weight' Parameter.")
        except Exception as e:
            raise SurgeryError(f"No parameter or weight found at path '{path}': {str(e)}") from e


class WeightManager:
    """Manager for parameter weight inspection and surgical modification."""

    @staticmethod
    def get_weight(model: nn.Module, param_path: str) -> torch.Tensor:
        """Retrieves a detached copy of a parameter tensor.

        Args:
            model: The PyTorch module containing the parameter.
            param_path: Path of the parameter.

        Returns:
            torch.Tensor: The detached tensor representation.
        """
        param = _resolve_parameter(model, param_path)
        return param.detach()

    @staticmethod
    def set_weight(model: nn.Module, param_path: str, new_weight: torch.Tensor) -> None:
        """Overwrites the parameter weight tensor.

        Ensures that shapes match before writing to prevent structure corruption.

        Args:
            model: The PyTorch module to modify.
            param_path: Path of the parameter.
            new_weight: The replacement tensor.

        Raises:
            SurgeryError: If shape mismatch occurs.
        """
        param = _resolve_parameter(model, param_path)
        if param.shape != new_weight.shape:
            raise SurgeryError(
                f"Shape mismatch: cannot replace parameter of shape {param.shape} "
                f"with tensor of shape {new_weight.shape}"
            )
        with torch.no_grad():
            param.copy_(new_weight.to(param.device))

    @staticmethod
    def scale_weight(model: nn.Module, param_path: str, scale_factor: float) -> None:
        """Scales a parameter's weight values by a scalar factor.

        Args:
            model: The PyTorch module to modify.
            param_path: Path of the parameter.
            scale_factor: The multiplicative scaling factor.
        """
        param = _resolve_parameter(model, param_path)
        with torch.no_grad():
            param.mul_(scale_factor)

    @staticmethod
    def merge_weight(
        model: nn.Module,
        target_path: str,
        source_path: str,
        alpha: float = 1.0,
    ) -> None:
        """Merges (adds) scaled weights from a source parameter into a target parameter.

        target_weight = target_weight + alpha * source_weight

        Args:
            model: The PyTorch module containing both parameters.
            target_path: Path to parameter being updated.
            source_path: Path to source parameter.
            alpha: Scaling coefficient for the source weight.

        Raises:
            SurgeryError: If shapes do not match.
        """
        target = _resolve_parameter(model, target_path)
        source = _resolve_parameter(model, source_path)
        
        if target.shape != source.shape:
            raise SurgeryError(
                f"Shape mismatch during merge: target {target.shape} vs source {source.shape}"
            )
            
        with torch.no_grad():
            target.add_(source.to(target.device), alpha=alpha)

    @staticmethod
    def export_weight(model: nn.Module, param_path: str, output_path: str) -> None:
        """Exports a single parameter to a file using safetensors format.

        Args:
            model: The PyTorch module containing the parameter.
            param_path: Path of the parameter.
            output_path: Path to the target file.

        Raises:
            SurgeryError: If saving fails.
        """
        param = _resolve_parameter(model, param_path)
        try:
            save_file({param_path: param.detach().cpu()}, output_path)
        except Exception as e:
            raise SurgeryError(f"Failed to export weight to '{output_path}': {str(e)}") from e

    @staticmethod
    def import_weight(model: nn.Module, param_path: str, input_path: str) -> None:
        """Imports a parameter from a safetensors file and overwrites the active weight.

        Args:
            model: The PyTorch module to modify.
            param_path: Path of the parameter.
            input_path: Path to the safetensors file.

        Raises:
            SurgeryError: If loading or shape validation fails.
        """
        param = _resolve_parameter(model, param_path)
        try:
            tensors = load_file(input_path)
            if param_path in tensors:
                new_weight = tensors[param_path]
            else:
                new_weight = list(tensors.values())[0]
                
            if param.shape != new_weight.shape:
                raise SurgeryError(
                    f"Shape mismatch on import: expected {param.shape}, got {new_weight.shape}"
                )
                
            with torch.no_grad():
                param.copy_(new_weight.to(param.device))
        except Exception as e:
            raise SurgeryError(f"Failed to import weight from '{input_path}': {str(e)}") from e

    @staticmethod
    def noise_weight(
        model: nn.Module,
        param_path: str,
        std: float = 0.01,
        mean: float = 0.0,
    ) -> None:
        """Perturbs parameter weights by adding Gaussian noise.

        Useful for parameter exploration or weight regularization experiments.

        Args:
            model: The PyTorch module to modify.
            param_path: Path of the parameter.
            std: Standard deviation of the Gaussian noise.
            mean: Mean of the Gaussian noise.
        """
        param = _resolve_parameter(model, param_path)
        with torch.no_grad():
            noise = torch.randn_like(param) * std + mean
            param.add_(noise)

    @staticmethod
    def reset_weight(model: nn.Module, param_path: str) -> None:
        """Resets the weight to its original initialization state.

        Attempts to call `reset_parameters` on the parent module if it exists.
        Otherwise falls back to zero-init for biases and Gaussian-init for weights.

        Args:
            model: The PyTorch module to modify.
            param_path: Path of the parameter to reset.

        Raises:
            SurgeryError: If resetting fails.
        """
        try:
            parts = param_path.split(".")
            parent = model
            for part in parts[:-1]:
                if isinstance(parent, (nn.ModuleList, nn.Sequential)):
                    parent = parent[int(part)]
                else:
                    parent = getattr(parent, part)
            
            if hasattr(parent, "reset_parameters"):
                parent.reset_parameters()
                return
                
            param = _resolve_parameter(model, param_path)
            with torch.no_grad():
                if "bias" in param_path:
                    param.zero_()
                else:
                    nn.init.normal_(param, std=0.02)
        except Exception as e:
            raise SurgeryError(f"Failed to reset weight at '{param_path}': {str(e)}") from e

    @staticmethod
    def compare_weight(
        model: nn.Module,
        param_path_1: str,
        param_path_2: str,
    ) -> Dict[str, float]:
        """Compares two weights and returns analytical metrics.

        Computes L2 distance, cosine similarity, max absolute difference,
        and mean absolute difference.

        Args:
            model: The PyTorch module containing parameters.
            param_path_1: Path of first parameter.
            param_path_2: Path of second parameter.

        Returns:
            Dict[str, float]: Analytical metrics mapping.

        Raises:
            SurgeryError: If weight shapes do not match.
        """
        p1 = _resolve_parameter(model, param_path_1)
        p2 = _resolve_parameter(model, param_path_2)
        
        if p1.shape != p2.shape:
            raise SurgeryError(
                f"Cannot compare weights with different shapes: {p1.shape} vs {p2.shape}"
            )
            
        t1 = p1.detach().float()
        t2 = p2.detach().float()
        
        l2_dist = torch.norm(t1 - t2).item()
        cos_sim = torch.nn.functional.cosine_similarity(
            t1.view(-1),
            t2.view(-1),
            dim=0,
        ).item()
        max_diff = torch.max(torch.abs(t1 - t2)).item()
        mean_diff = torch.mean(torch.abs(t1 - t2)).item()
        
        return {
            "l2_distance": l2_dist,
            "cosine_similarity": cos_sim,
            "max_absolute_difference": max_diff,
            "mean_absolute_difference": mean_diff,
        }
