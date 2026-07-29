"""Base model engine module defining the abstract interface for all model engines.

This module provides the BaseModelEngine class, which serves as the base contract
for loading, unloading, and executing inference on AI models.
"""

from abc import ABC, abstractmethod
from typing import Any, Dict, Generator, Optional
import torch

class BaseModelEngine(ABC):
    """Abstract base class for all model execution engines.

    Every model type (Transformers, GGUF, TensorRT-LLM, etc.) must implement
    this interface to ensure compatibility with the model registry, inference scheduler,
    and training pipeline.

    Attributes:
        model_id (Optional[str]): The identifier of the currently loaded model.
    """

    def __init__(self) -> None:
        """Initializes the base model engine."""
        self.model_id: Optional[str] = None

    @abstractmethod
    def load(self, model_id: str, load_config: Dict[str, Any]) -> None:
        """Loads a model and tokenizer into memory based on the provided configuration.

        Args:
            model_id: The Hugging Face repo ID or a local path to the model.
            load_config: A dictionary of loading parameters (e.g., precision, device mapping).

        Raises:
            ModelLoadError: If the model cannot be loaded.
        """
        pass

    @abstractmethod
    def unload(self) -> None:
        """Unloads the model and tokenizer, releasing all associated memory/GPU resources.

        This method must perform garbage collection and empty CUDA cache where applicable.
        """
        pass

    @abstractmethod
    def generate(self, prompt: str, gen_config: Dict[str, Any]) -> str:
        """Generates a complete response for a given text prompt.

        Args:
            prompt: The input text prompt.
            gen_config: Generation parameters (e.g., temperature, max_new_tokens).

        Returns:
            The generated text response.
        """
        pass

    @abstractmethod
    def generate_stream(self, prompt: str, gen_config: Dict[str, Any]) -> Generator[str, None, None]:
        """Streams the response tokens one by one as they are generated.

        Args:
            prompt: The input text prompt.
            gen_config: Generation parameters.

        Yields:
            The generated token strings.
        """
        pass

    @property
    @abstractmethod
    def model(self) -> Any:
        """Returns the underlying model instance.

        Returns:
            The PyTorch/Transformers model object.
        """
        pass

    @property
    @abstractmethod
    def tokenizer(self) -> Any:
        """Returns the underlying tokenizer instance.

        Returns:
            The tokenizer object.
        """
        pass

    @property
    @abstractmethod
    def device(self) -> torch.device:
        """Returns the device on which the model resides.

        Returns:
            The torch.device object.
        """
        pass

    @property
    @abstractmethod
    def dtype(self) -> torch.dtype:
        """Returns the tensor data type of the model weights.

        Returns:
            The torch.dtype object.
        """
        pass
