"""Unit tests for PyTorch hook registration and activation capturing in Genesis AI.

Uses HookManager to register forward/backward callbacks and intercept hidden states.
"""

import pytest
import torch
import torch.nn as nn
from genesis_ai.layers.hook_manager import HookManager
from genesis_ai.utils.errors import SurgeryError


class HookToyModel(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.fc = nn.Linear(5, 5)
        # Initialize weights with predictable values
        self.fc.weight.data.fill_(1.0)
        self.fc.bias.data.zero_()

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.fc(x)


def test_forward_and_activation_hooks() -> None:
    """Verifies that activation capture forward hooks intercept outputs correctly."""
    model = HookToyModel()
    hook_mgr = HookManager()
    
    storage = {}
    hook_id = "test_fc_activation"
    
    # Register activation capture hook
    hook_mgr.register_activation_hook(model, "fc", hook_id, storage)
    
    # Run forward pass
    x = torch.ones(1, 5)
    _ = model(x)
    
    # Check that activations were captured
    assert hook_id in storage
    captured = storage[hook_id]
    assert isinstance(captured, torch.Tensor)
    # 5 inputs all=1.0 times weights all=1.0 = output 5.0
    assert torch.allclose(captured, torch.tensor([[5.0, 5.0, 5.0, 5.0, 5.0]]))

    # Remove hook and run pass again
    hook_mgr.remove_hook(hook_id)
    storage.clear()
    
    _ = model(x)
    assert hook_id not in storage


def test_multiple_hooks_cleanup() -> None:
    """Verifies that clearing all hooks safely detaches all handles."""
    model = HookToyModel()
    hook_mgr = HookManager()
    
    storage = {}
    hook_mgr.register_activation_hook(model, "fc", "hook1", storage)
    hook_mgr.register_activation_hook(model, "fc", "hook2", storage)
    
    assert len(hook_mgr.get_registered_hook_ids()) == 2
    
    hook_mgr.remove_all_hooks()
    assert len(hook_mgr.get_registered_hook_ids()) == 0


def test_hook_duplicate_prevention() -> None:
    """Ensures same hook ID cannot be registered twice concurrently."""
    model = HookToyModel()
    hook_mgr = HookManager()
    storage = {}

    hook_mgr.register_activation_hook(model, "fc", "dup_hook", storage)
    with pytest.raises(SurgeryError):
        hook_mgr.register_activation_hook(model, "fc", "dup_hook", storage)

    hook_mgr.remove_all_hooks()
