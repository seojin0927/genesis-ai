"""Unit tests for the inference scheduler in Genesis AI.

Tests priority queuing, cancellations, and blocking request waits.
"""

import pytest
import time
from genesis_ai.engine.scheduler import InferenceScheduler, InferenceRequest, InferenceResult, Priority
from genesis_ai.utils.errors import InferenceError

def test_scheduler_singleton() -> None:
    """Verifies that InferenceScheduler is a singleton."""
    s1 = InferenceScheduler()
    s2 = InferenceScheduler()
    assert s1 is s2

def test_scheduler_priority_queuing() -> None:
    """Tests that high priority tasks are dequeued first."""
    scheduler = InferenceScheduler()
    scheduler.clear_completed()

    # Empty queue by reading any leftover
    while scheduler.dequeue(timeout=0.01) is not None:
        pass

    req_low = InferenceRequest(priority=Priority.LOW, prompt="low")
    req_high = InferenceRequest(priority=Priority.HIGH, prompt="high")
    req_normal = InferenceRequest(priority=Priority.NORMAL, prompt="normal")

    scheduler.submit(req_low)
    scheduler.submit(req_high)
    scheduler.submit(req_normal)

    # Dequeue should return high, then normal, then low
    first = scheduler.dequeue()
    second = scheduler.dequeue()
    third = scheduler.dequeue()

    assert first.prompt == "high"
    assert second.prompt == "normal"
    assert third.prompt == "low"

def test_scheduler_cancellation() -> None:
    """Tests that cancelled requests are skipped during dequeue."""
    scheduler = InferenceScheduler()
    
    # Clean queue
    while scheduler.dequeue(timeout=0.01) is not None:
        pass

    req = InferenceRequest(prompt="to_cancel")
    scheduler.submit(req)
    scheduler.cancel(req.request_id)

    dequeued = scheduler.dequeue(timeout=0.1)
    assert dequeued is None  # Should be discarded

    cancelled = scheduler.wait_for_result(req.request_id, timeout=0.01)
    assert cancelled is not None
    assert isinstance(cancelled.error, InferenceError)
    assert "cancelled" in str(cancelled.error)


def test_scheduler_cancel_unknown_request_does_not_leak_state() -> None:
    scheduler = InferenceScheduler()
    scheduler.cancel("unknown-request")

    assert "unknown-request" not in scheduler._cancelled
    assert scheduler.wait_for_result("unknown-request", timeout=0.01) is None

def test_scheduler_wait_for_result() -> None:
    """Tests blocking wait for execution completion."""
    scheduler = InferenceScheduler()
    req = InferenceRequest(prompt="blocking")
    rid = scheduler.submit(req)

    dequeued = scheduler.dequeue(timeout=0.1)
    assert dequeued is req
    result = InferenceResult(request_id=rid, text="completed_text", latency_ms=10.0)
    
    # Complete in a timer or directly
    scheduler.complete(result)
    
    res = scheduler.wait_for_result(rid, timeout=1.0)
    assert res is not None
    assert res.text == "completed_text"
    assert scheduler.wait_for_result(rid, timeout=0.01) is None
