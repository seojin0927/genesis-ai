"""Lightweight cancellation primitives shared by inference backends."""

from __future__ import annotations

import threading
from typing import Any


class CancellationStoppingCriteria:
    """Transformers-compatible stopping criterion backed by a thread event."""

    def __init__(self, cancel_event: threading.Event) -> None:
        self._cancel_event = cancel_event

    def __call__(
        self,
        input_ids: Any,
        scores: Any,
        **kwargs: Any,
    ) -> bool:
        del input_ids, scores, kwargs
        return self._cancel_event.is_set()
