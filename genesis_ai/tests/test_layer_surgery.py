"""Unit tests for model surgery and layer management in Genesis AI.

Uses a lightweight PyTorch neural network to test structure mutation,
layer replacement, duplication, freezing, slicing, and pruning.
"""

import pytest
import torch
import torch.nn as nn
from genesis_ai.layers.layer_manager import LayerManager
from genesis_ai.layers.weight_manager import WeightManager
from genesis_ai.utils.errors import SurgeryError


class ToyModel(nn.Module):
    """Simple PyTorch model with linear, sequential, and modulelist submodules."""

    def __init__(self) -> None:
        super().__init__()
        self.fc1 = nn.Linear(10, 20)
        self.fc2 = nn.Linear(20, 10)
        self.blocks = nn.ModuleList([
            nn.Linear(10, 10),
            nn.Linear(10, 10),
            nn.Linear(10, 10)
        ])
        self.seq = nn.Sequential(
            nn.ReLU(),
            nn.Linear(10, 5)
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = self.fc1(x)
        x = self.fc2(x)
        return x


def test_get_layer() -> None:
    """Verifies that retrieval of child layers works recursively."""
    model = ToyModel()
    layer = LayerManager.get_layer(model, "fc1")
    assert isinstance(layer, nn.Linear)
    assert layer.in_features == 10

    # Nested check
    nested = LayerManager.get_layer(model, "blocks.1")
    assert isinstance(nested, nn.Linear)
    assert nested.out_features == 10

    # Expect error for invalid paths
    with pytest.raises(SurgeryError):
        LayerManager.get_layer(model, "invalid_path")


def test_replace_layer() -> None:
    """Tests replacing a linear layer with a custom layer or identity mapping."""
    model = ToyModel()
    replacement = nn.Linear(10, 30)
    
    # Replace single attribute
    LayerManager.replace_layer(model, "fc1", replacement)
    assert model.fc1 is replacement
    assert model.fc1.out_features == 30

    # Replace element in ModuleList
    list_replacement = nn.Linear(10, 5)
    LayerManager.replace_layer(model, "blocks.1", list_replacement)
    assert model.blocks[1] is list_replacement
    assert model.blocks[1].out_features == 5


def test_insert_layer() -> None:
    """Tests dynamic insertion of layers into ModuleList containers."""
    model = ToyModel()
    new_block = nn.Linear(10, 15)
    
    # Insert at index 1
    LayerManager.insert_layer(model, "blocks", 1, new_block)
    assert len(model.blocks) == 4
    assert model.blocks[1] is new_block
    assert model.blocks[1].out_features == 15
    assert isinstance(model.blocks[2], nn.Linear)  # pushed forward


def test_delete_layer() -> None:
    """Tests deleting/bypassing layers."""
    model = ToyModel()

    # Deleting an attribute replaces it with Identity to keep forward path valid
    LayerManager.delete_layer(model, "fc2")
    assert isinstance(model.fc2, nn.Identity)

    # Deleting from ModuleList decreases length
    assert len(model.blocks) == 3
    LayerManager.delete_layer(model, "blocks.0")
    assert len(model.blocks) == 2


def test_freeze_and_unfreeze() -> None:
    """Tests gradient tracking toggle configurations."""
    model = ToyModel()
    
    # Freeze
    LayerManager.freeze_layer(model.fc1)
    for p in model.fc1.parameters():
        assert not p.requires_grad

    # Unfreeze
    LayerManager.unfreeze_layer(model.fc1)
    for p in model.fc1.parameters():
        assert p.requires_grad


def test_duplicate_layer() -> None:
    """Tests duplicating layers to separate memory allocations."""
    model = ToyModel()
    duplicated = LayerManager.duplicate_layer(model, "fc1")
    
    assert isinstance(duplicated, nn.Linear)
    # Different object reference
    assert duplicated is not model.fc1
    # Copied weights match
    assert torch.equal(duplicated.weight, model.fc1.weight)


def test_pruning() -> None:
    """Tests unstructured L1 pruning."""
    model = ToyModel()
    # Check shape
    weight_before = model.fc1.weight.clone()
    
    LayerManager.prune_layer(model.fc1, amount=0.2)
    
    # Check that some weights are zeroed out
    assert (model.fc1.weight == 0).any()
    # Verify shape is unchanged
    assert model.fc1.weight.shape == weight_before.shape
