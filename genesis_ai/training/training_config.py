"""Training configuration and checkpoint management for Genesis AI.

This module defines the data classes and enums for training configuration,
checkpoint state, training metrics, and early stopping logic used by the
Trainer and FinetuneEngine.
"""

import time
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Dict, List, Optional


class TrainingPhase(str, Enum):
    """Training lifecycle phases."""
    IDLE = "idle"
    INITIALIZING = "initializing"
    TRAINING = "training"
    EVALUATING = "evaluating"
    SAVING = "saving"
    COMPLETED = "completed"
    FAILED = "failed"


@dataclass
class TrainingConfig:
    """Complete training run configuration.

    Attributes:
        output_dir: Directory to save checkpoints and final model.
        num_epochs: Total number of training epochs.
        per_device_train_batch_size: Batch size per GPU/CPU.
        per_device_eval_batch_size: Evaluation batch size per device.
        gradient_accumulation_steps: Steps before optimizer step.
        learning_rate: Initial learning rate for optimizer.
        weight_decay: L2 regularization coefficient.
        warmup_steps: Number of linear warmup steps.
        warmup_ratio: Fraction of total steps for warmup (overrides warmup_steps if > 0).
        lr_scheduler_type: LR scheduler type ('linear', 'cosine', 'constant').
        max_grad_norm: Gradient clipping max norm.
        fp16: Enable FP16 mixed precision training.
        bf16: Enable BF16 mixed precision training.
        gradient_checkpointing: Enable gradient checkpointing to save VRAM.
        save_steps: Save checkpoint every N steps.
        eval_steps: Run evaluation every N steps.
        logging_steps: Log metrics every N steps.
        save_total_limit: Maximum number of checkpoints to retain.
        load_best_model_at_end: Load the best checkpoint at training end.
        metric_for_best_model: Metric name to determine best checkpoint.
        greater_is_better: Whether higher metric value is better.
        early_stopping_patience: Evaluation rounds without improvement before stopping.
        resume_from_checkpoint: Path to a checkpoint to resume from.
        seed: Random seed for reproducibility.
        max_steps: If > 0, overrides num_epochs.
        report_to: Logging integrations (e.g., ['tensorboard', 'wandb']).
        dataloader_num_workers: Number of data loading workers.
        remove_unused_columns: Whether to remove dataset columns not in model signature.
    """
    output_dir: str = "./genesis_training_output"
    num_epochs: int = 3
    per_device_train_batch_size: int = 2
    per_device_eval_batch_size: int = 2
    gradient_accumulation_steps: int = 4
    learning_rate: float = 2e-4
    weight_decay: float = 0.01
    warmup_steps: int = 0
    warmup_ratio: float = 0.03
    lr_scheduler_type: str = "cosine"
    max_grad_norm: float = 1.0
    fp16: bool = False
    bf16: bool = False
    gradient_checkpointing: bool = True
    save_steps: int = 100
    eval_steps: int = 100
    logging_steps: int = 10
    save_total_limit: int = 3
    load_best_model_at_end: bool = True
    metric_for_best_model: str = "eval_loss"
    greater_is_better: bool = False
    early_stopping_patience: int = 3
    resume_from_checkpoint: Optional[str] = None
    seed: int = 42
    max_steps: int = -1
    report_to: List[str] = field(default_factory=lambda: ["none"])
    dataloader_num_workers: int = 0
    remove_unused_columns: bool = True


@dataclass
class TrainingMetrics:
    """Snapshot of metrics at a specific training step.

    Attributes:
        step: Global training step.
        epoch: Current epoch number.
        train_loss: Training loss at this step.
        eval_loss: Evaluation loss (if evaluation was run).
        learning_rate: Current learning rate.
        grad_norm: Gradient norm before clipping.
        throughput_tokens_per_sec: Training throughput.
        elapsed_seconds: Total time elapsed since training start.
    """
    step: int
    epoch: float
    train_loss: float
    eval_loss: Optional[float] = None
    learning_rate: float = 0.0
    grad_norm: float = 0.0
    throughput_tokens_per_sec: float = 0.0
    elapsed_seconds: float = 0.0
    timestamp: float = field(default_factory=time.time)


@dataclass
class CheckpointState:
    """Represents the state of a saved training checkpoint.

    Attributes:
        path: Filesystem path to the checkpoint directory.
        step: Training step at which the checkpoint was saved.
        epoch: Epoch at which the checkpoint was saved.
        metric_value: Evaluation metric value at save time.
        is_best: Whether this is the best checkpoint seen so far.
    """
    path: str
    step: int
    epoch: float
    metric_value: Optional[float] = None
    is_best: bool = False


class EarlyStopping:
    """Early stopping criterion based on evaluation metric improvement.

    Attributes:
        patience: Number of rounds without improvement before stopping.
        greater_is_better: If True, larger metric values are better.
        metric_name: The metric to monitor.
    """

    def __init__(
        self,
        patience: int = 3,
        greater_is_better: bool = False,
        metric_name: str = "eval_loss",
    ) -> None:
        self.patience = patience
        self.greater_is_better = greater_is_better
        self.metric_name = metric_name
        self._best_value: Optional[float] = None
        self._rounds_without_improvement: int = 0

    def should_stop(self, metric_value: float) -> bool:
        """Evaluates whether training should halt.

        Args:
            metric_value: The current evaluation metric value.

        Returns:
            bool: True if training should stop, False otherwise.
        """
        if self._best_value is None:
            self._best_value = metric_value
            return False

        improved = (
            metric_value > self._best_value
            if self.greater_is_better
            else metric_value < self._best_value
        )

        if improved:
            self._best_value = metric_value
            self._rounds_without_improvement = 0
        else:
            self._rounds_without_improvement += 1

        return self._rounds_without_improvement >= self.patience

    @property
    def best_value(self) -> Optional[float]:
        """Returns the best metric value seen so far."""
        return self._best_value

    @property
    def rounds_without_improvement(self) -> int:
        """Returns the number of evaluation rounds without improvement."""
        return self._rounds_without_improvement
