"""Core training loop orchestrator for Genesis AI.

This module implements the Trainer class — the central engine that executes
training loops, handles checkpointing, evaluation, gradient accumulation,
mixed precision, and early stopping. It wraps TRL's SFTTrainer for SFT tasks
while providing hooks for custom training strategies.

Design Decisions:
    - Trainer wraps HuggingFace/TRL TrainingArguments and SFTTrainer for maximum
      ecosystem compatibility (e.g., PEFT-awareness, gradient checkpointing).
    - Custom logic (metrics, early stopping, memory cleanup) sits in callbacks.
    - All filesystem operations use pathlib.Path for cross-platform safety.
    - The Trainer does not hold a model directly; it receives one from the engine.

Usage Example:
    >>> from genesis_ai.training.trainer import Trainer
    >>> from genesis_ai.training.training_config import TrainingConfig
    >>> trainer = Trainer()
    >>> trainer.train(model, tokenizer, dataset, config)
"""

import logging
import shutil
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Union

import torch
from transformers import (
    TrainingArguments,
    TrainerCallback,
    TrainerState,
    TrainerControl,
)
from datasets import Dataset

from genesis_ai.training.training_config import (
    TrainingConfig,
    TrainingMetrics,
    CheckpointState,
    EarlyStopping,
    TrainingPhase,
)
from genesis_ai.engine.memory_manager import MemoryManager
from genesis_ai.utils.errors import TrainingError

logger = logging.getLogger(__name__)


class GenesisMetricsCallback(TrainerCallback):
    """Custom callback that collects metrics, logs them, and triggers early stopping.

    Args:
        trainer_ref: Reference to the parent Trainer instance.
        early_stopping: The EarlyStopping criterion to evaluate after each eval.
    """

    def __init__(self, trainer_ref: "Trainer", early_stopping: EarlyStopping) -> None:
        self._trainer = trainer_ref
        self._early_stopping = early_stopping
        self._start_time: float = time.time()
        self._memory_manager = MemoryManager()

    def on_log(
        self,
        args: TrainingArguments,
        state: TrainerState,
        control: TrainerControl,
        logs: Optional[Dict[str, float]] = None,
        **kwargs: Any,
    ) -> None:
        """Captures training step logs and stores structured metrics."""
        if logs is None:
            return

        metrics = TrainingMetrics(
            step=state.global_step,
            epoch=state.epoch or 0.0,
            train_loss=logs.get("loss", 0.0),
            eval_loss=logs.get("eval_loss"),
            learning_rate=logs.get("learning_rate", 0.0),
            grad_norm=logs.get("grad_norm", 0.0),
            elapsed_seconds=time.time() - self._start_time,
        )
        self._trainer._metrics_history.append(metrics)
        logger.info(
            "Step %d | Epoch %.2f | Loss %.4f | LR %.2e",
            metrics.step,
            metrics.epoch,
            metrics.train_loss,
            metrics.learning_rate,
        )

    def on_evaluate(
        self,
        args: TrainingArguments,
        state: TrainerState,
        control: TrainerControl,
        metrics: Optional[Dict[str, float]] = None,
        **kwargs: Any,
    ) -> None:
        """Evaluates early stopping after each evaluation run."""
        if metrics is None:
            return

        eval_metric = metrics.get(
            f"eval_{self._early_stopping.metric_name.replace('eval_', '')}",
            metrics.get(self._early_stopping.metric_name),
        )
        if eval_metric is None:
            return

        if self._early_stopping.should_stop(eval_metric):
            logger.warning(
                "Early stopping triggered after %d rounds without improvement on '%s'. "
                "Best value: %.4f",
                self._early_stopping.rounds_without_improvement,
                self._early_stopping.metric_name,
                self._early_stopping.best_value,
            )
            control.should_training_stop = True

    def on_epoch_end(
        self,
        args: TrainingArguments,
        state: TrainerState,
        control: TrainerControl,
        **kwargs: Any,
    ) -> None:
        """Runs memory optimization at epoch boundaries."""
        self._memory_manager.optimize()


class Trainer:
    """Core training loop orchestrator for Genesis AI.

    Wraps TRL's SFTTrainer to provide SFT, LoRA, and QLoRA-compatible
    training with genesis-specific callbacks, checkpointing, and early stopping.
    """

    def __init__(self) -> None:
        self._metrics_history: List[TrainingMetrics] = []
        self._checkpoints: List[CheckpointState] = []
        self._phase: TrainingPhase = TrainingPhase.IDLE
        self._memory_manager = MemoryManager()

    def train(
        self,
        model: Any,
        tokenizer: Any,
        train_dataset: Dataset,
        config: TrainingConfig,
        eval_dataset: Optional[Dataset] = None,
        data_collator: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Executes the training loop.

        Args:
            model: The PyTorch model (or PeftModel) to train.
            tokenizer: The tokenizer associated with the model.
            train_dataset: The HuggingFace Dataset for training.
            config: The TrainingConfig defining all hyperparameters.
            eval_dataset: Optional evaluation dataset.
            data_collator: Optional custom data collator.

        Returns:
            Dict[str, Any]: Training summary containing metrics and checkpoint info.

        Raises:
            TrainingError: If training fails at any stage.
        """
        try:
            from trl import SFTTrainer, SFTConfig
        except ImportError as e:
            raise TrainingError(
                "trl is required for SFT training. Install it with: pip install trl"
            ) from e

        self._phase = TrainingPhase.INITIALIZING
        output_path = Path(config.output_dir)
        output_path.mkdir(parents=True, exist_ok=True)

        training_args = self._build_training_arguments(config)
        early_stopping = EarlyStopping(
            patience=config.early_stopping_patience,
            greater_is_better=config.greater_is_better,
            metric_name=config.metric_for_best_model,
        )
        callbacks = [GenesisMetricsCallback(self, early_stopping)]

        # Enable gradient checkpointing to save VRAM
        if config.gradient_checkpointing and hasattr(model, "gradient_checkpointing_enable"):
            model.gradient_checkpointing_enable(
                gradient_checkpointing_kwargs={"use_reentrant": False}
            )
            logger.info("Gradient checkpointing enabled.")

        try:
            self._phase = TrainingPhase.TRAINING
            logger.info("Starting training on dataset with %d samples.", len(train_dataset))

            trl_trainer = SFTTrainer(
                model=model,
                tokenizer=tokenizer,
                args=training_args,
                train_dataset=train_dataset,
                eval_dataset=eval_dataset,
                data_collator=data_collator,
                callbacks=callbacks,
            )

            # Resume from checkpoint if specified
            resume_path = config.resume_from_checkpoint
            train_result = trl_trainer.train(resume_from_checkpoint=resume_path)

            self._phase = TrainingPhase.SAVING

            # Save final model and tokenizer
            final_output = output_path / "final_model"
            trl_trainer.save_model(str(final_output))
            tokenizer.save_pretrained(str(final_output))
            logger.info("Final model saved to '%s'.", final_output)

            self._phase = TrainingPhase.COMPLETED
            return {
                "status": "completed",
                "metrics_history": self._metrics_history,
                "final_output_dir": str(final_output),
                "train_runtime": train_result.metrics.get("train_runtime", 0.0),
                "train_loss": train_result.metrics.get("train_loss", 0.0),
            }

        except Exception as e:
            self._phase = TrainingPhase.FAILED
            self._memory_manager.optimize()
            raise TrainingError(f"Training failed: {str(e)}") from e

    def _build_training_arguments(self, config: TrainingConfig) -> TrainingArguments:
        """Constructs a HuggingFace TrainingArguments from GenesisTrainingConfig.

        Args:
            config: The training configuration.

        Returns:
            TrainingArguments: Fully configured argument object.
        """
        return TrainingArguments(
            output_dir=config.output_dir,
            num_train_epochs=config.num_epochs,
            max_steps=config.max_steps,
            per_device_train_batch_size=config.per_device_train_batch_size,
            per_device_eval_batch_size=config.per_device_eval_batch_size,
            gradient_accumulation_steps=config.gradient_accumulation_steps,
            learning_rate=config.learning_rate,
            weight_decay=config.weight_decay,
            warmup_steps=config.warmup_steps,
            warmup_ratio=config.warmup_ratio,
            lr_scheduler_type=config.lr_scheduler_type,
            max_grad_norm=config.max_grad_norm,
            fp16=config.fp16,
            bf16=config.bf16,
            logging_steps=config.logging_steps,
            eval_strategy="steps" if config.eval_steps > 0 else "no",
            eval_steps=config.eval_steps if config.eval_steps > 0 else None,
            save_strategy="steps",
            save_steps=config.save_steps,
            save_total_limit=config.save_total_limit,
            load_best_model_at_end=config.load_best_model_at_end,
            metric_for_best_model=config.metric_for_best_model,
            greater_is_better=config.greater_is_better,
            report_to=config.report_to,
            dataloader_num_workers=config.dataloader_num_workers,
            remove_unused_columns=config.remove_unused_columns,
            seed=config.seed,
            gradient_checkpointing=False,  # Handled explicitly above
        )

    def get_metrics_history(self) -> List[TrainingMetrics]:
        """Returns the full list of training metrics snapshots."""
        return list(self._metrics_history)

    def get_phase(self) -> TrainingPhase:
        """Returns the current training phase."""
        return self._phase

    def cleanup_old_checkpoints(self, output_dir: str, keep: int = 3) -> None:
        """Removes older checkpoints, keeping only the most recent `keep` checkpoints.

        Args:
            output_dir: The training output directory.
            keep: Number of most recent checkpoints to retain.
        """
        output_path = Path(output_dir)
        checkpoints = sorted(
            [d for d in output_path.iterdir() if d.is_dir() and d.name.startswith("checkpoint-")],
            key=lambda p: int(p.name.split("-")[-1]),
        )
        to_delete = checkpoints[: max(0, len(checkpoints) - keep)]
        for ckpt in to_delete:
            shutil.rmtree(str(ckpt), ignore_errors=True)
            logger.info("Removed old checkpoint: %s", ckpt)
