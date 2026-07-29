"""Fine-tuning engine for Full SFT, LoRA, and QLoRA training in Genesis AI.

This module implements FinetuneEngine — a higher-level orchestrator that
prepares models and datasets for specific fine-tuning strategies (full, LoRA, QLoRA)
and delegates the training loop to the Trainer class.

Design Decisions:
    - FinetuneEngine selects the correct PEFT configuration based on strategy.
    - QLoRA uses NF4 quantization + LoRA adapters; the engine handles both layers.
    - Dataset preparation and column mapping are centralized here.
    - The engine is stateless: it does not hold model or training state.

Usage Example:
    >>> from genesis_ai.training.finetune_engine import FinetuneEngine, FinetuneStrategy
    >>> from genesis_ai.training.training_config import TrainingConfig
    >>> engine = FinetuneEngine()
    >>> result = engine.run(
    ...     strategy=FinetuneStrategy.QLORA,
    ...     model_id="Qwen/Qwen2.5-Coder-7B-Instruct",
    ...     dataset=my_dataset,
    ...     config=TrainingConfig(),
    ... )
"""

import logging
from enum import Enum
from typing import Any, Dict, List, Optional

import torch
from datasets import Dataset

from genesis_ai.engine.model_registry import ModelRegistry
from genesis_ai.engine.model_loader import ModelLoader, PrecisionMode
from genesis_ai.adapters.adapter_manager import AdapterManager
from genesis_ai.training.trainer import Trainer
from genesis_ai.training.training_config import TrainingConfig
from genesis_ai.utils.errors import TrainingError

logger = logging.getLogger(__name__)


class FinetuneStrategy(str, Enum):
    """Supported fine-tuning strategies.

    Attributes:
        FULL: Full parameter fine-tuning (all weights updated).
        LORA: LoRA adapter fine-tuning (base model frozen, adapters trained).
        QLORA: QLoRA = NF4 quantized base + LoRA adapters (most VRAM-efficient).
    """
    FULL = "full"
    LORA = "lora"
    QLORA = "qlora"


class FinetuneEngine:
    """Orchestrates full, LoRA, and QLoRA fine-tuning workflows.

    Selects the correct loading precision and adapter strategy based on
    the requested FinetuneStrategy, then delegates execution to Trainer.
    """

    def __init__(self) -> None:
        self._registry = ModelRegistry()
        self._loader = ModelLoader()
        self._adapter_mgr = AdapterManager()
        self._trainer = Trainer()

    def _ensure_training_load(self, model_id: str, load_config: Dict[str, Any]):
        """Always load with the requested training config (reload if already resident)."""
        loaded = self._registry.get_loaded_models()
        if model_id in loaded:
            logger.info(
                "Model '%s' already loaded — reloading with training config.",
                model_id,
            )
            return self._registry.reload_model(model_id, load_config)
        return self._registry.load_model(model_id, load_config)

    def run(
        self,
        strategy: FinetuneStrategy,
        model_id: str,
        dataset: Dataset,
        config: TrainingConfig,
        eval_dataset: Optional[Dataset] = None,
        lora_r: int = 16,
        lora_alpha: int = 32,
        lora_dropout: float = 0.05,
        lora_target_modules: Optional[List[str]] = None,
        adapter_name: str = "finetune_adapter",
        data_text_field: str = "text",
    ) -> Dict[str, Any]:
        """Executes the full fine-tuning pipeline for the given strategy.

        Args:
            strategy: The fine-tuning strategy to use.
            model_id: The registered model ID or HF repo path.
            dataset: Training dataset with a text column.
            config: Training hyperparameter configuration.
            eval_dataset: Optional evaluation dataset.
            lora_r: LoRA rank for LORA and QLORA strategies.
            lora_alpha: LoRA alpha scaling factor.
            lora_dropout: Dropout probability for LoRA layers.
            lora_target_modules: Specific modules to apply LoRA to.
            adapter_name: Name to assign to the LoRA adapter (LORA/QLORA only).
            data_text_field: Dataset column containing text samples.

        Returns:
            Dict[str, Any]: Training summary from Trainer.run().

        Raises:
            TrainingError: If the strategy is unsupported or setup fails.
        """
        logger.info(
            "FinetuneEngine starting | strategy=%s | model=%s", strategy.value, model_id
        )

        if strategy == FinetuneStrategy.FULL:
            return self._run_full(
                model_id=model_id,
                dataset=dataset,
                config=config,
                eval_dataset=eval_dataset,
                data_text_field=data_text_field,
            )
        elif strategy == FinetuneStrategy.LORA:
            return self._run_lora(
                model_id=model_id,
                dataset=dataset,
                config=config,
                eval_dataset=eval_dataset,
                lora_r=lora_r,
                lora_alpha=lora_alpha,
                lora_dropout=lora_dropout,
                target_modules=lora_target_modules,
                adapter_name=adapter_name,
                data_text_field=data_text_field,
            )
        elif strategy == FinetuneStrategy.QLORA:
            return self._run_qlora(
                model_id=model_id,
                dataset=dataset,
                config=config,
                eval_dataset=eval_dataset,
                lora_r=lora_r,
                lora_alpha=lora_alpha,
                lora_dropout=lora_dropout,
                target_modules=lora_target_modules,
                adapter_name=adapter_name,
                data_text_field=data_text_field,
            )
        else:
            raise TrainingError(f"Unsupported fine-tuning strategy: '{strategy}'.")

    # ------------------------------------------------------------------
    # Strategy Implementations
    # ------------------------------------------------------------------

    def _run_full(
        self,
        model_id: str,
        dataset: Dataset,
        config: TrainingConfig,
        eval_dataset: Optional[Dataset],
        data_text_field: str,
    ) -> Dict[str, Any]:
        """Runs full fine-tuning — all parameters updated.

        Args:
            model_id: Model to fine-tune.
            dataset: Training data.
            config: Training configuration.
            eval_dataset: Optional evaluation data.
            data_text_field: Text column name in dataset.

        Returns:
            Dict[str, Any]: Training results.
        """
        logger.info("Full fine-tune: loading model in BF16 or FP16.")

        # Use BF16 if supported, else FP16 for training stability
        precision = (
            PrecisionMode.BF16
            if torch.cuda.is_available() and torch.cuda.is_bf16_supported()
            else PrecisionMode.FP16
        )
        engine = self._ensure_training_load(
            model_id,
            load_config=self._loader._build_load_config(
                precision=precision,
                offload=__import__(
                    "genesis_ai.engine.model_loader", fromlist=["OffloadStrategy"]
                ).OffloadStrategy.AUTO,
                attn_implementation=None,
                trust_remote_code=False,
                low_cpu_mem_usage=True,
                extra_kwargs={},
            ),
        )

        # Update config for full fine-tune precision flags
        if precision == PrecisionMode.BF16:
            config.bf16 = True
        else:
            config.fp16 = True

        prepared_dataset = self._prepare_dataset(dataset, data_text_field)
        prepared_eval = self._prepare_dataset(eval_dataset, data_text_field) if eval_dataset else None

        return self._trainer.train(
            model=engine.model,
            tokenizer=engine.tokenizer,
            train_dataset=prepared_dataset,
            config=config,
            eval_dataset=prepared_eval,
        )

    def _run_lora(
        self,
        model_id: str,
        dataset: Dataset,
        config: TrainingConfig,
        eval_dataset: Optional[Dataset],
        lora_r: int,
        lora_alpha: int,
        lora_dropout: float,
        target_modules: Optional[List[str]],
        adapter_name: str,
        data_text_field: str,
    ) -> Dict[str, Any]:
        """Runs LoRA fine-tuning on a full-precision base model.

        Args:
            model_id: Model to fine-tune.
            dataset: Training data.
            config: Training configuration.
            eval_dataset: Optional evaluation data.
            lora_r: LoRA rank.
            lora_alpha: LoRA alpha.
            lora_dropout: Dropout for LoRA.
            target_modules: Modules to apply LoRA to.
            adapter_name: Adapter name.
            data_text_field: Text column name.

        Returns:
            Dict[str, Any]: Training results.
        """
        logger.info("LoRA fine-tune: loading model in BF16, attaching LoRA adapter.")

        precision = (
            PrecisionMode.BF16
            if torch.cuda.is_available() and torch.cuda.is_bf16_supported()
            else PrecisionMode.FP16
        )

        self._ensure_training_load(
            model_id,
            load_config=self._loader._build_load_config(
                precision=precision,
                offload=__import__(
                    "genesis_ai.engine.model_loader", fromlist=["OffloadStrategy"]
                ).OffloadStrategy.AUTO,
                attn_implementation=None,
                trust_remote_code=False,
                low_cpu_mem_usage=True,
                extra_kwargs={},
            ),
        )

        peft_model = self._adapter_mgr.attach_lora(
            model_id=model_id,
            adapter_name=adapter_name,
            r=lora_r,
            lora_alpha=lora_alpha,
            lora_dropout=lora_dropout,
            target_modules=target_modules,
        )

        engine = self._registry.get_loaded_models()[model_id]
        tokenizer = engine.tokenizer

        if precision == PrecisionMode.BF16:
            config.bf16 = True
        else:
            config.fp16 = True

        prepared_dataset = self._prepare_dataset(dataset, data_text_field)
        prepared_eval = self._prepare_dataset(eval_dataset, data_text_field) if eval_dataset else None

        return self._trainer.train(
            model=peft_model,
            tokenizer=tokenizer,
            train_dataset=prepared_dataset,
            config=config,
            eval_dataset=prepared_eval,
        )

    def _run_qlora(
        self,
        model_id: str,
        dataset: Dataset,
        config: TrainingConfig,
        eval_dataset: Optional[Dataset],
        lora_r: int,
        lora_alpha: int,
        lora_dropout: float,
        target_modules: Optional[List[str]],
        adapter_name: str,
        data_text_field: str,
    ) -> Dict[str, Any]:
        """Runs QLoRA fine-tuning: NF4 4-bit quantization + LoRA adapters.

        This is the most VRAM-efficient strategy, enabling fine-tuning of
        large models on consumer GPUs.

        Args:
            model_id: Model to fine-tune.
            dataset: Training data.
            config: Training configuration.
            eval_dataset: Optional evaluation data.
            lora_r: LoRA rank.
            lora_alpha: LoRA alpha.
            lora_dropout: Dropout for LoRA.
            target_modules: Modules to apply LoRA to.
            adapter_name: Adapter name.
            data_text_field: Text column name.

        Returns:
            Dict[str, Any]: Training results.
        """
        logger.info("QLoRA fine-tune: loading model in NF4, attaching LoRA adapter.")

        self._ensure_training_load(
            model_id,
            load_config=self._loader._build_load_config(
                precision=PrecisionMode.NF4,
                offload=__import__(
                    "genesis_ai.engine.model_loader", fromlist=["OffloadStrategy"]
                ).OffloadStrategy.AUTO,
                attn_implementation=None,
                trust_remote_code=False,
                low_cpu_mem_usage=True,
                extra_kwargs={},
            ),
        )

        peft_model = self._adapter_mgr.attach_lora(
            model_id=model_id,
            adapter_name=adapter_name,
            r=lora_r,
            lora_alpha=lora_alpha,
            lora_dropout=lora_dropout,
            target_modules=target_modules,
        )

        engine = self._registry.get_loaded_models()[model_id]
        tokenizer = engine.tokenizer

        # QLoRA requires bf16 compute on quantized layers
        config.bf16 = torch.cuda.is_available() and torch.cuda.is_bf16_supported()
        config.fp16 = not config.bf16

        prepared_dataset = self._prepare_dataset(dataset, data_text_field)
        prepared_eval = self._prepare_dataset(eval_dataset, data_text_field) if eval_dataset else None

        return self._trainer.train(
            model=peft_model,
            tokenizer=tokenizer,
            train_dataset=prepared_dataset,
            config=config,
            eval_dataset=prepared_eval,
        )

    # ------------------------------------------------------------------
    # Dataset Utilities
    # ------------------------------------------------------------------

    def _prepare_dataset(
        self, dataset: Optional[Dataset], text_field: str
    ) -> Optional[Dataset]:
        """Validates and prepares the dataset for training.

        Args:
            dataset: The raw dataset.
            text_field: Column name holding the training text.

        Returns:
            Dataset: The validated dataset, or None if input is None.

        Raises:
            TrainingError: If the text field is missing.
        """
        if dataset is None:
            return None

        if text_field not in dataset.column_names:
            raise TrainingError(
                f"Dataset is missing required text field '{text_field}'. "
                f"Available columns: {dataset.column_names}"
            )

        return dataset
