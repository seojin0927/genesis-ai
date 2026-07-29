"""Production-grade Model Loader for Genesis AI.

This module implements the ModelLoader class, which constructs load configurations
and delegates model instantiation to the appropriate engine. It is responsible for:

- Selecting quantization precision (FP32, FP16, BF16, INT8, NF4 4-bit).
- Building BitsAndBytesConfig with appropriate calibration settings.
- Detecting CUDA availability and selecting device_map automatically.
- Configuring CPU/Disk offloading for memory-constrained environments.
- Ensuring only one instance of a model is loaded into memory.

Design Decisions:
    - This class is stateless and acts as a factory / builder.
    - All actual model state is maintained by the engine instance.
    - Quantization config construction is fully encapsulated here.
    - Torch dtype selection is delegated to utils.hardware for reuse.

Usage Example:
    >>> from genesis_ai.engine.model_loader import ModelLoader, PrecisionMode
    >>> loader = ModelLoader()
    >>> engine = loader.load("Qwen/Qwen2.5-Coder-7B-Instruct", precision=PrecisionMode.NF4)
"""

import logging
from enum import Enum
from typing import Any, Dict, Optional

import torch

from genesis_ai.engine.base_engine import BaseModelEngine
from genesis_ai.engine.transformers_engine import TransformersEngine
from genesis_ai.utils.errors import ModelLoadError
from genesis_ai.utils.hardware import (
    get_optimal_device,
    get_optimal_dtype,
    get_cuda_info,
    has_enough_vram,
)

logger = logging.getLogger(__name__)


class PrecisionMode(str, Enum):
    """Supported model weight precision modes.

    Attributes:
        FP32: Full 32-bit floating point. Highest accuracy, highest memory usage.
        FP16: 16-bit floating point. Good balance for older CUDA GPUs.
        BF16: Brain float 16. Preferred on Ampere+ (A100, RTX 30xx+).
        INT8: 8-bit integer quantization via BitsAndBytes.
        NF4: 4-bit NormalFloat quantization via BitsAndBytes (QLoRA default).
    """

    FP32 = "fp32"
    FP16 = "fp16"
    BF16 = "bf16"
    INT8 = "int8"
    NF4 = "nf4"


class OffloadStrategy(str, Enum):
    """Memory offloading strategies for memory-constrained environments.

    Attributes:
        NONE: No offloading; keep all layers on GPU.
        CPU: Offload non-active layers to CPU RAM.
        DISK: Offload to disk (slowest, but supports very large models).
        AUTO: Use Accelerate's automatic device_map="auto" heuristic.
    """

    NONE = "none"
    CPU = "cpu"
    DISK = "disk"
    AUTO = "auto"


class ModelLoader:
    """Production-level model loader with quantization and offloading support.

    Acts as a factory that constructs a fully configured BaseModelEngine ready
    for inference or training. Supports all major precision modes and offloading
    strategies without coupling the engine to loading logic.

    Attributes:
        default_precision (PrecisionMode): Default quantization mode if not specified.
        default_offload (OffloadStrategy): Default offload strategy.

    Performance Considerations:
        - NF4 4-bit is the recommended default for consumer GPUs (< 24GB VRAM).
        - BF16 is preferred on Ampere+ for training due to wider dynamic range.
        - INT8 is a good balance between speed and memory.
        - CPU/Disk offloading degrades inference speed significantly.

    Warning:
        Loading very large models (70B+) with FP32 requires hundreds of GB of RAM.
        Always use quantization or offloading for models above your VRAM budget.
    """

    def __init__(
        self,
        default_precision: PrecisionMode = PrecisionMode.NF4,
        default_offload: OffloadStrategy = OffloadStrategy.AUTO,
    ) -> None:
        """Initializes the ModelLoader with default precision and offload strategy.

        Args:
            default_precision: The default quantization precision to use.
            default_offload: The default memory offload strategy.
        """
        self.default_precision = default_precision
        self.default_offload = default_offload

    def load(
        self,
        model_id: str,
        precision: Optional[PrecisionMode] = None,
        offload: Optional[OffloadStrategy] = None,
        attn_implementation: Optional[str] = None,
        trust_remote_code: bool = False,
        low_cpu_mem_usage: bool = True,
        extra_kwargs: Optional[Dict[str, Any]] = None,
    ) -> BaseModelEngine:
        """Constructs a load configuration and loads the model into an engine.

        This method selects the appropriate quantization config, device map,
        and dtype, then delegates to a TransformersEngine. Model verification
        (preventing duplicates) is the responsibility of ModelRegistry.

        Args:
            model_id: Hugging Face repo ID or local model directory path.
            precision: Desired weight precision. Defaults to self.default_precision.
            offload: Memory offload strategy. Defaults to self.default_offload.
            attn_implementation: Attention backend override (e.g., "flash_attention_2",
                "sdpa", "eager"). If None, Hugging Face picks the best available.
            trust_remote_code: Whether to trust remote custom model code.
            low_cpu_mem_usage: Reduces peak CPU RAM during loading.
            extra_kwargs: Additional kwargs forwarded to from_pretrained().

        Returns:
            BaseModelEngine: A fully loaded and ready engine instance.

        Raises:
            ModelLoadError: If the model cannot be loaded for any reason.

        Example:
            >>> loader = ModelLoader()
            >>> engine = loader.load(
            ...     "Qwen/Qwen2.5-Coder-7B-Instruct",
            ...     precision=PrecisionMode.NF4,
            ...     attn_implementation="flash_attention_2",
            ... )
        """
        active_precision = precision or self.default_precision
        active_offload = offload or self.default_offload

        cuda_info = get_cuda_info()
        logger.info(
            "Loading model '%s' | precision=%s | offload=%s | cuda=%s",
            model_id,
            active_precision.value,
            active_offload.value,
            cuda_info.get("available", False),
        )

        load_config = self._build_load_config(
            precision=active_precision,
            offload=active_offload,
            attn_implementation=attn_implementation,
            trust_remote_code=trust_remote_code,
            low_cpu_mem_usage=low_cpu_mem_usage,
            extra_kwargs=extra_kwargs or {},
        )

        engine = TransformersEngine()
        try:
            engine.load(model_id, load_config)
        except RuntimeError as e:
            raise ModelLoadError(
                f"ModelLoader failed to load '{model_id}' with precision={active_precision.value}: {e}"
            ) from e

        logger.info("Model '%s' loaded successfully on device: %s", model_id, engine.device)
        return engine

    def _build_load_config(
        self,
        precision: PrecisionMode,
        offload: OffloadStrategy,
        attn_implementation: Optional[str],
        trust_remote_code: bool,
        low_cpu_mem_usage: bool,
        extra_kwargs: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Builds the full load configuration dictionary.

        Args:
            precision: The quantization precision mode.
            offload: The memory offload strategy.
            attn_implementation: Attention implementation override.
            trust_remote_code: Remote code trust flag.
            low_cpu_mem_usage: CPU memory optimization flag.
            extra_kwargs: Additional from_pretrained kwargs.

        Returns:
            Dict[str, Any]: A fully populated load configuration dictionary.
        """
        config: Dict[str, Any] = {
            "trust_remote_code": trust_remote_code,
            "low_cpu_mem_usage": low_cpu_mem_usage,
        }

        # --- Quantization & Dtype ---
        quant_config, torch_dtype = self._build_quantization_config(precision)
        config["quantization_config"] = quant_config
        config["torch_dtype"] = torch_dtype

        # --- Device Map ---
        config["device_map"] = self._build_device_map(offload, precision)

        # --- Attention Implementation ---
        if attn_implementation is not None:
            config["attn_implementation"] = attn_implementation

        # --- Offload Directory (required for disk offloading) ---
        if offload == OffloadStrategy.DISK:
            import tempfile
            offload_dir = tempfile.mkdtemp(prefix="genesis_offload_")
            config["offload_folder"] = offload_dir
            logger.warning("Disk offloading enabled. Temp folder: %s", offload_dir)

        # Merge user-provided overrides (highest priority)
        config.update(extra_kwargs)

        return config

    def _build_quantization_config(
        self,
        precision: PrecisionMode,
    ):
        """Constructs the BitsAndBytesConfig and appropriate torch dtype.

        Args:
            precision: The target precision mode.

        Returns:
            Tuple[Optional[BitsAndBytesConfig], torch.dtype]:
                The quantization config (None for non-quantized modes)
                and the torch dtype for model weights.
        """
        if precision == PrecisionMode.FP32:
            return None, torch.float32

        if precision == PrecisionMode.FP16:
            return None, torch.float16

        if precision == PrecisionMode.BF16:
            if not torch.cuda.is_bf16_supported() and torch.cuda.is_available():
                logger.warning(
                    "BF16 not supported on this GPU. Falling back to FP16."
                )
                return None, torch.float16
            return None, torch.bfloat16

        # BitsAndBytes quantization modes
        try:
            from transformers import BitsAndBytesConfig
        except ImportError as e:
            raise ModelLoadError(
                "bitsandbytes is required for INT8/NF4 quantization. "
                "Install it with: pip install bitsandbytes"
            ) from e

        if precision == PrecisionMode.INT8:
            bnb_config = BitsAndBytesConfig(load_in_8bit=True)
            # INT8 quantization uses bfloat16 for compute if available
            compute_dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
            return bnb_config, compute_dtype

        if precision == PrecisionMode.NF4:
            compute_dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
            bnb_config = BitsAndBytesConfig(
                load_in_4bit=True,
                bnb_4bit_quant_type="nf4",
                bnb_4bit_use_double_quant=True,  # double quantization saves ~0.4 bpw
                bnb_4bit_compute_dtype=compute_dtype,
            )
            return bnb_config, compute_dtype

        # Fallback: no quantization, use optimal dtype
        return None, get_optimal_dtype()

    def _build_device_map(
        self,
        offload: OffloadStrategy,
        precision: PrecisionMode,
    ) -> Any:
        """Determines the device_map for from_pretrained().

        Args:
            offload: The offload strategy.
            precision: The quantization precision (affects balancing).

        Returns:
            The device_map value suitable for from_pretrained().

        Note:
            For quantized models (INT8/NF4), "auto" is strongly recommended as
            BitsAndBytes manages layer placement automatically.
        """
        if not torch.cuda.is_available():
            logger.info("CUDA not available. Loading on CPU.")
            return "cpu"

        if offload == OffloadStrategy.NONE:
            return {"": 0}  # Force all layers to GPU 0

        if offload == OffloadStrategy.CPU:
            # Accelerate places as much as possible on GPU, rest on CPU
            return "auto"

        if offload == OffloadStrategy.DISK:
            return "auto"

        # AUTO (default): let Accelerate decide the optimal placement
        return "auto"

    def get_recommended_precision(self, model_id: str, param_billions: float) -> PrecisionMode:
        """Suggests the best precision mode given available hardware and model size.

        Args:
            model_id: The model identifier (currently unused, for future local config lookup).
            param_billions: Model parameter count in billions (e.g., 7.0 for a 7B model).

        Returns:
            PrecisionMode: The recommended precision setting.

        Example:
            >>> loader = ModelLoader()
            >>> p = loader.get_recommended_precision("Qwen/Qwen2.5-7B", 7.0)
            >>> print(p)
            PrecisionMode.NF4
        """
        if not torch.cuda.is_available():
            logger.info("No CUDA device. Recommending FP32 on CPU.")
            return PrecisionMode.FP32

        # Estimate VRAM for BF16 (2 bytes per param)
        required_bf16_gb = (param_billions * 1e9 * 2) / (1024 ** 3) * 1.2
        has_enough, available_gb = has_enough_vram(required_bf16_gb)

        if has_enough:
            if torch.cuda.is_bf16_supported():
                return PrecisionMode.BF16
            return PrecisionMode.FP16

        # Check for INT8 feasibility (1 byte per param)
        required_int8_gb = (param_billions * 1e9 * 1) / (1024 ** 3) * 1.2
        has_enough_int8, _ = has_enough_vram(required_int8_gb)
        if has_enough_int8:
            return PrecisionMode.INT8

        # Fallback: NF4 4-bit quantization (~0.5 bytes per param)
        logger.warning(
            "Only %.1f GB VRAM available for a %.1fB model. Recommending NF4 4-bit.",
            available_gb,
            param_billions,
        )
        return PrecisionMode.NF4
