"""Async streaming inference engine for Genesis AI.

This module implements InferenceEngine, which connects active model engines
to FastAPI endpoints through async generators, SSE token streaming, and
OpenAI-compatible chat completion response formats.

Design Decisions:
    - InferenceEngine is stateless across requests; state lives in the engine/scheduler.
    - Streaming uses async generators wrapping synchronous TextIteratorStreamer threads.
    - SSE formatting is handled here, not in the API layer, for clean separation.
    - ChatMessage supports system/user/assistant roles compatible with OpenAI API.
    - Request cancellation propagates through a threading.Event sentinel.

Usage Example:
    >>> from genesis_ai.engine.inference_engine import InferenceEngine
    >>> engine = InferenceEngine()
    >>> async for token in engine.stream_chat(model_id, messages, gen_config):
    ...     print(token, end="", flush=True)
"""

import asyncio
from concurrent.futures import TimeoutError as FutureTimeoutError
import logging
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import AsyncGenerator, Dict, Any, List, Optional

from genesis_ai.engine.model_registry import ModelRegistry
from genesis_ai.engine.scheduler import InferenceScheduler, InferenceRequest, Priority
from genesis_ai.utils.errors import InferenceError

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Data Models
# ---------------------------------------------------------------------------

@dataclass
class ChatMessage:
    """A single chat message with role and content.

    Attributes:
        role: The speaker role: 'system', 'user', or 'assistant'.
        content: The message text content.
    """
    role: str
    content: str


@dataclass
class GenerationConfig:
    """Unified generation configuration for inference requests.

    Attributes:
        max_new_tokens: Maximum number of tokens to generate.
        temperature: Sampling temperature (0 = greedy, >0 = sampling).
        top_p: Nucleus sampling probability threshold.
        top_k: Top-k sampling token count.
        repetition_penalty: Penalty for repeated token sequences.
        stop: List of stop strings to terminate generation.
        do_sample: Explicit flag to enable sampling (auto-set from temperature).
        stream: If True, use streaming generation.
    """
    max_new_tokens: int = 2048
    temperature: float = 0.7
    top_p: float = 0.9
    top_k: int = 50
    repetition_penalty: float = 1.1
    stop: List[str] = field(default_factory=list)
    do_sample: bool = True
    stream: bool = False

    def to_dict(self) -> Dict[str, Any]:
        """Converts the config to a plain dictionary for engine consumption."""
        return {
            "max_new_tokens": self.max_new_tokens,
            "temperature": self.temperature,
            "top_p": self.top_p,
            "top_k": self.top_k,
            "repetition_penalty": self.repetition_penalty,
            "stop": self.stop if self.stop else None,
            "do_sample": self.do_sample if self.temperature > 0.0 else False,
        }


@dataclass
class InferenceMetrics:
    """Performance metrics for a completed inference request.

    Attributes:
        request_id: The associated request ID.
        model_id: The model used.
        prompt_tokens: Number of input prompt tokens.
        generated_tokens: Number of output tokens generated.
        total_latency_ms: Total wall clock time in milliseconds.
        tokens_per_second: Throughput metric.
    """
    request_id: str
    model_id: str
    prompt_tokens: int
    generated_tokens: int
    total_latency_ms: float
    tokens_per_second: float


# ---------------------------------------------------------------------------
# InferenceEngine
# ---------------------------------------------------------------------------

class InferenceEngine:
    """Connects the active model engine to async streaming inference.

    Provides both blocking and streaming generation with OpenAI-compatible
    chat message formatting, request queuing, and latency metrics.
    """

    _instance: Optional["InferenceEngine"] = None
    _singleton_lock = threading.Lock()

    def __new__(cls) -> "InferenceEngine":
        with cls._singleton_lock:
            if cls._instance is None:
                cls._instance = super().__new__(cls)
                cls._instance._initialized = False
        return cls._instance

    def __init__(self) -> None:
        if getattr(self, "_initialized", False):
            return
        self._registry = ModelRegistry()
        self._scheduler = InferenceScheduler()
        self._initialized = True

    # ------------------------------------------------------------------
    # Prompt Building
    # ------------------------------------------------------------------

    def build_prompt(
        self,
        model_id: str,
        messages: List[ChatMessage],
    ) -> str:
        """Formats a list of ChatMessages into a model-compatible prompt string.

        Uses the tokenizer's chat template if available (instruct models),
        otherwise falls back to a simple concatenation format.

        Args:
            model_id: The registered model ID.
            messages: Ordered list of ChatMessage objects.

        Returns:
            str: The formatted prompt string ready for tokenization.

        Raises:
            InferenceError: If the model is not loaded.
        """
        engine = self._get_engine(model_id)
        tokenizer = engine.tokenizer

        # Soft truncate: keep system messages intact, trim long user/assistant tails
        max_chars = 32000
        try:
            from genesis_ai.config import settings  # type: ignore
            max_chars = int(getattr(settings, "max_prompt_chars", 32000) or 32000)
        except Exception:
            pass

        trimmed: List[ChatMessage] = []
        for m in messages:
            content = m.content or ""
            if m.role == "system":
                trimmed.append(m)
                continue
            # Allow large user payloads; only truncate extreme outliers
            per_msg_cap = max(max_chars // 2, 16000)
            if len(content) > per_msg_cap:
                content = content[:per_msg_cap] + "\n...[truncated]..."
            trimmed.append(ChatMessage(role=m.role, content=content))

        # If still too long, drop oldest non-system messages
        total = sum(len(m.content or "") for m in trimmed)
        while total > max_chars and len(trimmed) > 2:
            # drop first non-system after the first message
            drop_idx = next(
                (i for i, m in enumerate(trimmed) if m.role != "system" and i > 0),
                None,
            )
            if drop_idx is None:
                break
            removed = trimmed.pop(drop_idx)
            total -= len(removed.content or "")

        msg_dicts = [{"role": m.role, "content": m.content} for m in trimmed]

        if hasattr(tokenizer, "chat_template") and tokenizer.chat_template is not None:
            try:
                return tokenizer.apply_chat_template(
                    msg_dicts,
                    tokenize=False,
                    add_generation_prompt=True,
                )
            except Exception as e:
                logger.warning(
                    "Failed to apply chat template, falling back to plain format: %s", e
                )

        # Fallback: simple concat format for base models
        parts = []
        for msg in trimmed:
            if msg.role == "system":
                parts.append(f"System: {msg.content}")
            elif msg.role == "user":
                parts.append(f"User: {msg.content}")
            elif msg.role == "assistant":
                parts.append(f"Assistant: {msg.content}")
        parts.append("Assistant:")
        return "\n".join(parts)

    # ------------------------------------------------------------------
    # Blocking Generation
    # ------------------------------------------------------------------

    def generate(
        self,
        model_id: str,
        messages: List[ChatMessage],
        config: Optional[GenerationConfig] = None,
        priority: Priority = Priority.NORMAL,
    ) -> str:
        """Generates a complete response (blocking).

        Args:
            model_id: The registered model ID.
            messages: The conversation messages.
            config: Generation configuration. Uses defaults if None.
            priority: Request scheduling priority.

        Returns:
            str: The complete generated text.

        Raises:
            InferenceError: If generation fails.
        """
        gen_config = config or GenerationConfig()
        infer_lock = self._registry.get_inference_lock(model_id)

        start = time.perf_counter()
        try:
            with infer_lock:
                engine = self._get_engine(model_id)
                prompt = self.build_prompt(model_id, messages)
                result = engine.generate(prompt, gen_config.to_dict())
            elapsed_ms = (time.perf_counter() - start) * 1000
            logger.info(
                "Blocking generation complete | model=%s | latency=%.1fms",
                model_id,
                elapsed_ms,
            )
            return result
        except Exception as e:
            raise InferenceError(
                f"Generation failed for model '{model_id}': {str(e)}"
            ) from e

    # ------------------------------------------------------------------
    # Async Streaming Generation
    # ------------------------------------------------------------------

    async def stream_chat(
        self,
        model_id: str,
        messages: List[ChatMessage],
        config: Optional[GenerationConfig] = None,
        priority: Priority = Priority.NORMAL,
    ) -> AsyncGenerator[Any, None]:
        """Asynchronously streams generated tokens one by one.

        Wraps the synchronous TextIteratorStreamer in an async generator by
        offloading the blocking generation loop to a thread executor.
        """
        gen_config = config or GenerationConfig()
        infer_lock = self._registry.get_inference_lock(model_id)
        cancel_event = threading.Event()

        loop = asyncio.get_running_loop()
        token_queue: asyncio.Queue = asyncio.Queue(maxsize=64)
        sentinel = object()
        generated_piece_count = [0]
        prompt_char_count = [0]
        prompt_token_count = [0]

        def _enqueue(item: object, stop_when_cancelled: bool = True) -> bool:
            """Apply bounded backpressure without writing to a closed event loop."""
            if stop_when_cancelled and cancel_event.is_set():
                return False
            coroutine = token_queue.put(item)
            try:
                pending = asyncio.run_coroutine_threadsafe(coroutine, loop)
            except RuntimeError:
                coroutine.close()
                return False
            while True:
                try:
                    pending.result(timeout=0.1)
                    return True
                except FutureTimeoutError:
                    if stop_when_cancelled and cancel_event.is_set():
                        pending.cancel()
                        return False
                    continue
                except Exception:
                    return False

        def _run_sync_stream() -> None:
            """Runs blocking stream in a thread and pushes tokens to async queue."""
            acquired = False
            try:
                while not cancel_event.is_set():
                    if infer_lock.acquire(blocking=False):
                        acquired = True
                        break
                    cancel_event.wait(0.05)
                if not acquired:
                    return
                engine = self._get_engine(model_id)
                prompt = self.build_prompt(model_id, messages)
                prompt_char_count[0] = len(prompt)
                try:
                    prompt_token_count[0] = len(engine.tokenizer.encode(prompt))
                except Exception:
                    pass
                    
                batch: list[Dict[str, Any]] = []
                batch_chars = 0
                for chunk in engine.generate_stream(
                    prompt, gen_config.to_dict(), cancel_event=cancel_event
                ):
                    if cancel_event.is_set():
                        break
                    if "ttft_ms" in chunk:
                        # Just pass it along in the chunk
                        pass
                    
                    token_text = chunk.get("text", "")
                    tokens_in_chunk = chunk.get("tokens", 1)
                    generated_piece_count[0] += tokens_in_chunk
                    
                    batch.append(chunk)
                    batch_chars += len(token_text)
                    if len(batch) >= 8 or batch_chars >= 256:
                        if not _enqueue(tuple(batch)):
                            break
                        batch.clear()
                        batch_chars = 0
                if batch and not cancel_event.is_set():
                    _enqueue(tuple(batch))
            except Exception as e:
                _enqueue(e)
            finally:
                if acquired:
                    infer_lock.release()
                if not cancel_event.is_set():
                    _enqueue(sentinel, stop_when_cancelled=False)

        worker_done: asyncio.Future[None] = loop.create_future()

        def _run_and_signal() -> None:
            try:
                _run_sync_stream()
            finally:
                try:
                    loop.call_soon_threadsafe(_mark_worker_done)
                except RuntimeError:
                    pass

        def _mark_worker_done() -> None:
            if not worker_done.done():
                worker_done.set_result(None)

        start = time.perf_counter()
        worker_thread = threading.Thread(
            target=_run_and_signal,
            name=f"inference-stream-{model_id}",
            daemon=True,
        )
        worker_thread.start()

        chunk_count = 0
        first_chunk_ms: Optional[float] = None

        try:
            while True:
                item = await token_queue.get()

                if item is sentinel:
                    break
                if isinstance(item, Exception):
                    raise InferenceError(
                        f"Streaming generation failed for model '{model_id}': {str(item)}"
                    ) from item

                pieces = item if isinstance(item, tuple) else (item,)
                for piece in pieces:
                    if cancel_event.is_set():
                        break
                    chunk_count += 1
                    
                    if isinstance(piece, dict):
                        if first_chunk_ms is None and "ttft_ms" in piece:
                            first_chunk_ms = piece["ttft_ms"]
                        elif first_chunk_ms is None:
                            first_chunk_ms = (time.perf_counter() - start) * 1000
                        yield piece.get("text", "")
                    else:
                        if first_chunk_ms is None:
                            first_chunk_ms = (time.perf_counter() - start) * 1000
                        yield piece
        except (asyncio.CancelledError, GeneratorExit):
            cancel_event.set()
            raise
        finally:
            cancel_event.set()
            try:
                await asyncio.wait_for(asyncio.shield(worker_done), timeout=12.0)
            except asyncio.TimeoutError as error:
                raise InferenceError(
                    f"Streaming worker for model '{model_id}' did not terminate "
                    "within 12 seconds after cancellation."
                ) from error

        elapsed_ms = (time.perf_counter() - start) * 1000
        generated = generated_piece_count[0]
        tps = (generated / elapsed_ms * 1000) if elapsed_ms > 0 else 0.0
        
        yield {
            "_is_metrics": True,
            "prompt_tokens": prompt_token_count[0],
            "completion_tokens": generated,
            "ttft_ms": first_chunk_ms or elapsed_ms,
            "tps": tps
        }
        
        logger.info(
            "Streaming complete | model=%s | prompt_chars=%d | pieces=%d | chunks=%d | ttft=%.1fms | latency=%.1fms | %.1f piece/s",
            model_id,
            prompt_char_count[0],
            generated,
            chunk_count,
            first_chunk_ms or elapsed_ms,
            elapsed_ms,
            tps,
        )

    async def stream_sse(
        self,
        model_id: str,
        messages: List[ChatMessage],
        config: Optional[GenerationConfig] = None,
    ) -> AsyncGenerator[str, None]:
        """Yields Server-Sent Events (SSE) formatted token chunks.

        Each chunk is formatted as `data: <token>\\n\\n` per the SSE standard.
        Sends `data: [DONE]\\n\\n` as the final event.

        Args:
            model_id: The registered model ID.
            messages: The conversation messages.
            config: Generation configuration.

        Yields:
            str: SSE-formatted event strings.
        """
        async for token in self.stream_chat(model_id, messages, config):
            if isinstance(token, dict) and token.get("_is_metrics"):
                continue
            data_lines = token.split("\n")
            yield "".join(f"data: {line}\n" for line in data_lines) + "\n"

        yield "data: [DONE]\n\n"

    async def stream_openai_compat(
        self,
        model_id: str,
        messages: List[ChatMessage],
        config: Optional[GenerationConfig] = None,
        request_id: Optional[str] = None,
    ) -> AsyncGenerator[str, None]:
        """Yields OpenAI-compatible streaming chat completion chunks.

        Each chunk is a JSON-formatted SSE event compatible with the
        OpenAI `/v1/chat/completions` streaming format.

        Args:
            model_id: The registered model ID.
            messages: The conversation messages.
            config: Generation configuration.
            request_id: Optional request ID for tracing.

        Yields:
            str: SSE-formatted JSON chunks.
        """
        import json

        rid = request_id or str(uuid.uuid4())
        created = int(time.time())

        try:
            usage_info = None
            async for token in self.stream_chat(model_id, messages, config):
                if isinstance(token, dict) and token.get("_is_metrics"):
                    usage_info = {
                        "prompt_tokens": token.get("prompt_tokens", -1),
                        "completion_tokens": token.get("completion_tokens", -1),
                        "total_tokens": token.get("prompt_tokens", 0) + token.get("completion_tokens", 0),
                    }
                    continue
                
                chunk = {
                    "id": rid,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": model_id,
                    "choices": [
                        {
                            "index": 0,
                            "delta": {"role": "assistant", "content": token},
                            "finish_reason": None,
                        }
                    ],
                }
                yield f"data: {json.dumps(chunk)}\n\n"
        except InferenceError as error:
            error_chunk = {
                "error": {
                    "type": "inference_error",
                    "message": str(error),
                    "request_id": rid,
                    "model": model_id,
                }
            }
            yield f"event: error\ndata: {json.dumps(error_chunk)}\n\n"
            return

        # Final chunk with finish_reason=stop
        final_chunk = {
            "id": rid,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model_id,
            "choices": [
                {
                    "index": 0,
                    "delta": {},
                    "finish_reason": "stop",
                }
            ],
        }
        if usage_info:
            final_chunk["usage"] = usage_info
            
        yield f"data: {json.dumps(final_chunk)}\n\n"
        yield "data: [DONE]\n\n"

    # ------------------------------------------------------------------
    # Metrics
    # ------------------------------------------------------------------

    def collect_metrics(
        self,
        request_id: str,
        model_id: str,
        prompt: str,
        generated_text: str,
        latency_ms: float,
    ) -> InferenceMetrics:
        """Builds an InferenceMetrics snapshot for a completed generation.

        Args:
            request_id: The request ID.
            model_id: The model used.
            prompt: The input prompt string.
            generated_text: The output text.
            latency_ms: Total wall clock time in ms.

        Returns:
            InferenceMetrics: A populated metrics object.
        """
        engine = self._get_engine(model_id)
        prompt_tokens = len(engine.tokenizer.encode(prompt))
        gen_tokens = len(engine.tokenizer.encode(generated_text))
        tps = (gen_tokens / latency_ms * 1000) if latency_ms > 0 else 0.0

        return InferenceMetrics(
            request_id=request_id,
            model_id=model_id,
            prompt_tokens=prompt_tokens,
            generated_tokens=gen_tokens,
            total_latency_ms=latency_ms,
            tokens_per_second=tps,
        )

    # ------------------------------------------------------------------
    # Private Helpers
    # ------------------------------------------------------------------

    def _get_engine(self, model_id: str):
        """Retrieves a loaded engine from the registry.

        Args:
            model_id: The registered model ID.

        Returns:
            BaseModelEngine: The active engine.

        Raises:
            InferenceError: If model is not loaded.
        """
        loaded = self._registry.get_loaded_models()
        if model_id not in loaded:
            raise InferenceError(
                f"Model '{model_id}' is not loaded. "
                "Load it via ModelRegistry.load_model() first."
            )
        return loaded[model_id]
