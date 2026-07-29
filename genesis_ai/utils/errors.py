"""Exception hierarchy for Genesis AI.

This module defines the custom exceptions raised across the Genesis AI framework,
ensuring unified error handling, logging, and graceful degradation.
"""

class GenesisAIError(Exception):
    """Base exception for all Genesis AI errors."""
    pass

class ModelLoadError(GenesisAIError):
    """Exception raised when a model fails to load."""
    pass

class ModelNotFoundError(GenesisAIError):
    """Exception raised when a model registry entry or path cannot be found."""
    pass

class ModelUnloadError(GenesisAIError):
    """Exception raised when a model fails to unload cleanly."""
    pass

class AdapterError(GenesisAIError):
    """Exception raised when PEFT adapter operations fail."""
    pass

class SurgeryError(GenesisAIError):
    """Exception raised during layer editing, weights manipulation, or hooks insertion."""
    pass

class InferenceError(GenesisAIError):
    """Exception raised during generation, streaming, or scheduling."""
    pass

class TrainingError(GenesisAIError):
    """Exception raised during training, SFT, or distillation."""
    pass
