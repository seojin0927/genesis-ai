"""Inference request scheduler for Genesis AI.

This module implements a priority-based, thread-safe request queue that
manages concurrent inference requests. It decouples request submission
from execution, enabling backpressure control and fair scheduling.

Design Decisions:
    - Uses Python's PriorityQueue for O(log n) scheduling.
    - Each request is assigned a unique ID for tracking and cancellation.
    - Cancellation is cooperative: cancelled requests are discarded at dequeue time.
    - The scheduler is a singleton to coordinate across API workers.
    - Workers pull from the queue in a background thread pool pattern.

Usage Example:
    >>> from genesis_ai.engine.scheduler import InferenceScheduler, InferenceRequest
    >>> scheduler = InferenceScheduler()
    >>> req = InferenceRequest(prompt="Hello", gen_config={})
    >>> scheduler.submit(req)
    >>> result = scheduler.wait_for_result(req.request_id)
"""

import logging
import queue
import threading
import time
import uuid
from dataclasses import dataclass, field
from enum import IntEnum
from typing import Any, Dict, Generator, Optional, Set

from genesis_ai.utils.errors import InferenceError

logger = logging.getLogger(__name__)


class Priority(IntEnum):
    """Request scheduling priority levels (lower value = higher priority)."""
    HIGH = 0
    NORMAL = 1
    LOW = 2
    BACKGROUND = 3


@dataclass(order=True)
class InferenceRequest:
    """Container for a single inference request.

    Attributes:
        prompt: The input text prompt.
        gen_config: Generation parameters dictionary.
        priority: Scheduling priority level.
        request_id: Unique identifier generated at creation time.
        submitted_at: Unix timestamp of when the request was submitted.
        stream: If True, the result will be a token generator.
    """
    priority: Priority = field(default=Priority.NORMAL, compare=True)
    submitted_at: float = field(default_factory=time.time, compare=True)
    request_id: str = field(default_factory=lambda: str(uuid.uuid4()), compare=False)
    prompt: str = field(default="", compare=False)
    gen_config: Dict[str, Any] = field(default_factory=dict, compare=False)
    stream: bool = field(default=False, compare=False)


@dataclass
class InferenceResult:
    """Holds the result or error of a completed inference request.

    Attributes:
        request_id: The request this result belongs to.
        text: The generated text (None if stream=True or errored).
        token_generator: Token generator for streaming responses.
        error: Exception raised during inference, if any.
        latency_ms: Total inference latency in milliseconds.
    """
    request_id: str
    text: Optional[str] = None
    token_generator: Optional[Generator[str, None, None]] = None
    error: Optional[Exception] = None
    latency_ms: float = 0.0


class InferenceScheduler:
    """Priority-based inference request scheduler.

    Attributes:
        max_queue_size (int): Maximum number of queued requests.
    """

    _instance: Optional["InferenceScheduler"] = None
    _singleton_lock = threading.Lock()

    def __new__(cls) -> "InferenceScheduler":
        with cls._singleton_lock:
            if cls._instance is None:
                cls._instance = super().__new__(cls)
                cls._instance._initialized = False
        return cls._instance

    def __init__(self, max_queue_size: int = 256) -> None:
        if getattr(self, "_initialized", False):
            return

        self._lock = threading.Lock()
        self._request_queue: queue.PriorityQueue = queue.PriorityQueue(
            maxsize=max_queue_size
        )
        # Result store: request_id -> InferenceResult
        self._results: Dict[str, InferenceResult] = {}
        # Pending result events: request_id -> threading.Event
        self._events: Dict[str, threading.Event] = {}
        # Set of cancelled request IDs
        self._cancelled: Set[str] = set()
        self._initialized = True

    def submit(self, request: InferenceRequest) -> str:
        """Submits an inference request to the scheduling queue.

        Args:
            request: The InferenceRequest to enqueue.

        Returns:
            str: The request_id for tracking.

        Raises:
            InferenceError: If the queue is full.
        """
        event = threading.Event()
        with self._lock:
            self._events[request.request_id] = event

        try:
            self._request_queue.put_nowait(request)
            logger.debug(
                "Request %s submitted with priority=%s", request.request_id, request.priority.name
            )
            return request.request_id
        except queue.Full as e:
            with self._lock:
                del self._events[request.request_id]
            raise InferenceError(
                f"Inference scheduler queue is full (max={self._request_queue.maxsize}). "
                "Try again later."
            ) from e

    def cancel(self, request_id: str) -> None:
        """Marks a request as cancelled. Cancelled requests are discarded at dequeue.

        Args:
            request_id: The request to cancel.
        """
        event: Optional[threading.Event] = None
        with self._lock:
            if request_id not in self._events:
                return
            self._cancelled.add(request_id)
            self._results[request_id] = InferenceResult(
                request_id=request_id,
                error=InferenceError(f"Inference request '{request_id}' was cancelled."),
            )
            event = self._events.pop(request_id, None)
        if event:
            event.set()
        logger.info("Request %s marked for cancellation.", request_id)

    def dequeue(self, timeout: float = 5.0) -> Optional[InferenceRequest]:
        """Dequeues the next highest-priority, non-cancelled request.

        Args:
            timeout: Maximum wait time in seconds.

        Returns:
            Optional[InferenceRequest]: The next request, or None if timeout or all cancelled.
        """
        deadline = time.time() + timeout
        while time.time() < deadline:
            remaining = deadline - time.time()
            try:
                request = self._request_queue.get(timeout=min(remaining, 0.5))
                with self._lock:
                    if request.request_id in self._cancelled:
                        self._cancelled.discard(request.request_id)
                        logger.debug("Request %s discarded (cancelled).", request.request_id)
                        continue
                return request
            except queue.Empty:
                continue
        return None

    def complete(self, result: InferenceResult) -> None:
        """Stores a completed result and signals the waiting thread.

        Args:
            result: The InferenceResult to store and signal.
        """
        with self._lock:
            if result.request_id in self._cancelled:
                return
            self._results[result.request_id] = result
            event = self._events.pop(result.request_id, None)
        if event:
            event.set()

    def wait_for_result(
        self, request_id: str, timeout: float = 120.0
    ) -> Optional[InferenceResult]:
        """Blocks until the result is available or timeout elapses.

        Args:
            request_id: The request to wait for.
            timeout: Maximum wait time in seconds.

        Returns:
            Optional[InferenceResult]: The result, or None on timeout.
        """
        with self._lock:
            event = self._events.get(request_id)

        if event is None:
            with self._lock:
                return self._results.pop(request_id, None)

        event.wait(timeout=timeout)

        with self._lock:
            return self._results.pop(request_id, None)

    def queue_depth(self) -> int:
        """Returns the current number of pending requests in the queue."""
        return self._request_queue.qsize()

    def clear_completed(self) -> None:
        """Removes all stored results from memory."""
        with self._lock:
            self._results.clear()
