"""Cancellation characterization tests for async inference streaming."""

from __future__ import annotations

import asyncio
import threading
import time
from typing import Iterator

import pytest

from genesis_ai.engine.cancellation import CancellationStoppingCriteria
from genesis_ai.engine.inference_engine import ChatMessage, InferenceEngine
from genesis_ai.utils.errors import InferenceError


class FakeTokenizer:
    chat_template = None


class FakeStreamingEngine:
    def __init__(self) -> None:
        self.tokenizer = FakeTokenizer()
        self.cancel_event: threading.Event | None = None
        self.started = threading.Event()
        self.stopped = threading.Event()

    def generate_stream(
        self,
        prompt: str,
        gen_config: dict[str, object],
        cancel_event: threading.Event,
    ) -> Iterator[str]:
        del prompt, gen_config
        self.cancel_event = cancel_event
        self.started.set()
        try:
            while not cancel_event.is_set():
                yield "token"
                time.sleep(0.005)
        finally:
            self.stopped.set()


class FiniteStreamingEngine(FakeStreamingEngine):
    def generate_stream(
        self,
        prompt: str,
        gen_config: dict[str, object],
        cancel_event: threading.Event,
    ) -> Iterator[str]:
        del prompt, gen_config
        self.cancel_event = cancel_event
        self.started.set()
        try:
            for index in range(200):
                if cancel_event.is_set():
                    break
                yield str(index)
        finally:
            self.stopped.set()


class ErrorStreamingEngine(FakeStreamingEngine):
    def generate_stream(
        self,
        prompt: str,
        gen_config: dict[str, object],
        cancel_event: threading.Event,
    ) -> Iterator[str]:
        del prompt, gen_config
        self.cancel_event = cancel_event
        self.started.set()
        try:
            yield "partial"
            raise RuntimeError("generation exploded")
        finally:
            self.stopped.set()


class MultilineStreamingEngine(FakeStreamingEngine):
    def generate_stream(
        self,
        prompt: str,
        gen_config: dict[str, object],
        cancel_event: threading.Event,
    ) -> Iterator[str]:
        del prompt, gen_config, cancel_event
        yield "alpha\nbeta"


class FakeRegistry:
    def __init__(
        self,
        engine: FakeStreamingEngine,
        lock: threading.RLock | None = None,
    ) -> None:
        self.engine: FakeStreamingEngine | None = engine
        self.lock = lock or threading.RLock()

    def get_loaded_models(self) -> dict[str, FakeStreamingEngine]:
        return {"fake": self.engine} if self.engine is not None else {}

    def get_inference_lock(self, model_id: str) -> threading.RLock:
        assert model_id == "fake"
        return self.lock


def create_engine(
    fake_engine: FakeStreamingEngine,
    lock: threading.RLock | None = None,
) -> InferenceEngine:
    InferenceEngine._instance = None
    engine = InferenceEngine()
    engine._registry = FakeRegistry(fake_engine, lock)
    return engine


def test_closing_stream_propagates_cancel_event_to_generation() -> None:
    async def scenario() -> None:
        fake = FakeStreamingEngine()
        engine = create_engine(fake)
        stream = engine.stream_chat(
            "fake",
            [ChatMessage(role="user", content="hello")],
        )

        assert await anext(stream) == "token"
        await stream.aclose()

        assert fake.cancel_event is not None
        assert fake.cancel_event.is_set()
        assert fake.stopped.wait(timeout=1)

    asyncio.run(scenario())


def test_cancellation_interrupts_inference_lock_wait() -> None:
    async def scenario() -> None:
        fake = FakeStreamingEngine()
        lock = threading.RLock()
        lock.acquire()
        engine = create_engine(fake, lock)
        stream = engine.stream_chat(
            "fake",
            [ChatMessage(role="user", content="hello")],
        )
        pending = asyncio.create_task(anext(stream))
        await asyncio.sleep(0.05)

        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        lock.release()
        await asyncio.sleep(0.1)

        assert not fake.started.is_set()

    asyncio.run(scenario())


def test_unload_before_lock_acquisition_cannot_use_stale_engine() -> None:
    async def scenario() -> None:
        fake = FakeStreamingEngine()
        lock = threading.RLock()
        lock.acquire()
        engine = create_engine(fake, lock)
        registry = engine._registry
        stream = engine.stream_chat(
            "fake",
            [ChatMessage(role="user", content="hello")],
        )
        pending = asyncio.create_task(anext(stream))
        await asyncio.sleep(0.05)

        registry.engine = None
        lock.release()

        with pytest.raises(InferenceError):
            await pending
        assert not fake.started.is_set()

    asyncio.run(scenario())


def test_bounded_stream_queue_preserves_tokens_under_backpressure() -> None:
    async def scenario() -> None:
        fake = FiniteStreamingEngine()
        engine = create_engine(fake)
        received: list[str] = []
        async for token in engine.stream_chat(
            "fake",
            [ChatMessage(role="user", content="hello")],
        ):
            received.append(token)
            await asyncio.sleep(0.0001)

        assert received == [str(index) for index in range(200)]
        assert fake.stopped.wait(timeout=1)

    asyncio.run(scenario())


def test_backpressure_timeout_does_not_duplicate_pending_token() -> None:
    async def scenario() -> None:
        fake = FiniteStreamingEngine()
        engine = create_engine(fake)
        received: list[str] = []
        async for token in engine.stream_chat(
            "fake",
            [ChatMessage(role="user", content="hello")],
        ):
            received.append(token)
            if len(received) == 1:
                await asyncio.sleep(0.25)

        assert received == [str(index) for index in range(200)]
        assert len(received) == len(set(received))

    asyncio.run(scenario())


def test_streaming_error_is_not_reported_as_success() -> None:
    async def scenario() -> None:
        fake = ErrorStreamingEngine()
        engine = create_engine(fake)
        events = [
            event
            async for event in engine.stream_openai_compat(
                "fake",
                [ChatMessage(role="user", content="hello")],
            )
        ]

        assert any(event.startswith("event: error") for event in events)
        assert any("generation exploded" in event for event in events)
        assert not any("[DONE]" in event for event in events)
        assert not any('"finish_reason": "stop"' in event for event in events)

    asyncio.run(scenario())


def test_streaming_error_preserves_original_cause() -> None:
    async def scenario() -> None:
        engine = create_engine(ErrorStreamingEngine())
        with pytest.raises(InferenceError) as captured:
            async for _ in engine.stream_chat(
                "fake",
                [ChatMessage(role="user", content="hello")],
            ):
                pass

        assert isinstance(captured.value.__cause__, RuntimeError)
        assert "generation exploded" in str(captured.value.__cause__)

    asyncio.run(scenario())


def test_plain_sse_round_trips_multiline_token() -> None:
    async def scenario() -> None:
        engine = create_engine(MultilineStreamingEngine())
        events = [
            event
            async for event in engine.stream_sse(
                "fake",
                [ChatMessage(role="user", content="hello")],
            )
        ]

        first_data_lines = [
            line.removeprefix("data: ")
            for line in events[0].splitlines()
            if line.startswith("data: ")
        ]
        assert "\n".join(first_data_lines) == "alpha\nbeta"
        assert events[-1] == "data: [DONE]\n\n"

    asyncio.run(scenario())


def test_transformers_stopping_criterion_tracks_cancel_event() -> None:
    event = threading.Event()
    criterion = CancellationStoppingCriteria(event)

    assert criterion(None, None) is False
    event.set()
    assert criterion(None, None) is True
