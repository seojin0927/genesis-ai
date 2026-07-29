"""Hardware detection and device utilities for Genesis AI.

This module provides runtime CUDA/CPU detection, VRAM capability checks,
and dtype selection heuristics used by the model loader and memory manager.
"""

import platform
from typing import Optional, Tuple
import torch


def get_optimal_device() -> torch.device:
    """Determines the best available compute device.

    Checks for CUDA availability first, then falls back to CPU.

    Returns:
        torch.device: The optimal device ("cuda:0" or "cpu").

    Example:
        >>> device = get_optimal_device()
        >>> print(device)
        device(type='cuda', index=0)
    """
    if torch.cuda.is_available():
        return torch.device("cuda:0")
    return torch.device("cpu")


def get_optimal_dtype(device: Optional[torch.device] = None) -> torch.dtype:
    """Returns the most performant dtype supported by the hardware.

    Prefers bfloat16 on CUDA (Ampere+), falls back to float16 on older
    CUDA GPUs, and float32 on CPU.

    Args:
        device: The compute device to query. If None, auto-detected.

    Returns:
        torch.dtype: The optimal dtype.

    Example:
        >>> dtype = get_optimal_dtype()
        >>> print(dtype)
        torch.bfloat16
    """
    if device is None:
        device = get_optimal_device()

    if device.type == "cpu":
        return torch.float32

    # Check bfloat16 support (requires compute capability >= 8.0, i.e., Ampere+)
    if torch.cuda.is_bf16_supported():
        return torch.bfloat16

    return torch.float16


def get_cuda_info() -> dict:
    """Returns a dictionary with CUDA device information.

    Returns:
        dict: A mapping with CUDA availability, device count, device names,
              VRAM (in GB), and compute capability.

    Example:
        >>> info = get_cuda_info()
        >>> print(info["vram_gb"])
        12.0
    """
    if not torch.cuda.is_available():
        return {
            "available": False,
            "device_count": 0,
            "devices": [],
        }

    devices = []
    for i in range(torch.cuda.device_count()):
        props = torch.cuda.get_device_properties(i)
        total_vram_bytes = props.total_memory
        devices.append({
            "index": i,
            "name": props.name,
            "vram_gb": round(total_vram_bytes / (1024 ** 3), 2),
            "compute_capability": f"{props.major}.{props.minor}",
            "multi_processor_count": props.multi_processor_count,
        })

    return {
        "available": True,
        "device_count": torch.cuda.device_count(),
        "devices": devices,
        "bf16_supported": torch.cuda.is_bf16_supported(),
    }


def get_system_info() -> dict:
    """Returns a snapshot of system-level hardware details.

    Returns:
        dict: A mapping with OS name, Python version, PyTorch version,
              CUDA version, and GPU info.

    Example:
        >>> info = get_system_info()
        >>> print(info["torch_version"])
        2.3.0
    """
    import sys

    return {
        "os": platform.system(),
        "os_version": platform.version(),
        "python_version": sys.version,
        "torch_version": torch.__version__,
        "cuda_version": torch.version.cuda if torch.cuda.is_available() else None,
        "cuda": get_cuda_info(),
    }


def estimate_model_vram_gb(
    param_count_billions: float,
    dtype: torch.dtype,
    load_factor: float = 1.2,
) -> float:
    """Estimates the VRAM required to hold a model in memory.

    Args:
        param_count_billions: Number of model parameters in billions.
        dtype: The weight precision dtype.
        load_factor: Additional overhead multiplier (default 1.2 = 20% overhead).

    Returns:
        float: Estimated VRAM requirement in gigabytes.

    Example:
        >>> vram = estimate_model_vram_gb(7.0, torch.float16)
        >>> print(f"{vram:.1f} GB")
        16.8 GB
    """
    bytes_per_param: dict = {
        torch.float32: 4,
        torch.float16: 2,
        torch.bfloat16: 2,
        torch.int8: 1,
    }
    # NF4 / 4-bit quantization approximation
    bits_per_param = bytes_per_param.get(dtype, 2)
    params = param_count_billions * 1e9
    raw_bytes = params * bits_per_param
    return round((raw_bytes * load_factor) / (1024 ** 3), 2)


def has_enough_vram(required_gb: float, device_index: int = 0) -> Tuple[bool, float]:
    """Checks whether a CUDA device has sufficient available VRAM.

    Args:
        required_gb: Required VRAM in gigabytes.
        device_index: The CUDA device index to query.

    Returns:
        Tuple[bool, float]: (has_enough, available_vram_gb).

    Example:
        >>> ok, avail = has_enough_vram(8.0)
        >>> print(ok, avail)
        True 10.5
    """
    if not torch.cuda.is_available():
        return False, 0.0

    free_bytes, _ = torch.cuda.mem_get_info(device_index)
    available_gb = round(free_bytes / (1024 ** 3), 2)
    return available_gb >= required_gb, available_gb
