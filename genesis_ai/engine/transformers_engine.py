"""Hugging Face Transformers model engine implementation.

This module implements the TransformersEngine class, which inherits from
BaseModelEngine and handles model loading, unloading, and text generation
using Hugging Face's transformers library.
"""

import logging
import threading
from typing import Any, Dict, Generator, Optional
import torch
from transformers import (
    AutoModelForCausalLM,
    AutoTokenizer,
    GenerationConfig,
    StoppingCriteriaList,
    TextIteratorStreamer,
)

from genesis_ai.engine.base_engine import BaseModelEngine
from genesis_ai.engine.cancellation import CancellationStoppingCriteria


class TransformersEngine(BaseModelEngine):
    """Model execution engine utilizing Hugging Face Transformers.

    This engine supports causal language models, streaming inference, device mapping,
    and structured generation configuration.

    Attributes:
        model_id (Optional[str]): The identifier of the loaded model.
    """

    def __init__(self) -> None:
        """Initializes the Transformers model engine."""
        super().__init__()
        self._model: Optional[AutoModelForCausalLM] = None
        self._tokenizer: Optional[AutoTokenizer] = None

    def load(self, model_id: str, load_config: Dict[str, Any]) -> None:
        """Loads a model and tokenizer into memory.

        Args:
            model_id: The Hugging Face repo ID or a local path to the model.
            load_config: A dictionary of loading parameters. Keys include:
                - torch_dtype (torch.dtype): Data type of weights.
                - device_map (str/dict): Device mapping.
                - quantization_config (BitsAndBytesConfig): Quantization settings.
                - trust_remote_code (bool): Trust remote code flag.
                - low_cpu_mem_usage (bool): Optimize CPU memory usage.

        Raises:
            RuntimeError: If a model is already loaded or loading fails.
        """
        if self._model is not None or self._tokenizer is not None:
            raise RuntimeError(
                f"Engine is already holding model '{self.model_id}'. Unload the current model first."
            )

        trust_remote_code = load_config.get("trust_remote_code", False)
        device_map = load_config.get("device_map", "auto")
        torch_dtype = load_config.get("torch_dtype", torch.bfloat16 if torch.cuda.is_available() else torch.float32)
        quantization_config = load_config.get("quantization_config", None)
        low_cpu_mem_usage = load_config.get("low_cpu_mem_usage", True)

        try:
            self._tokenizer = AutoTokenizer.from_pretrained(
                model_id,
                trust_remote_code=trust_remote_code
            )
            # Ensure padding token is set
            if self._tokenizer.pad_token is None:
                self._tokenizer.pad_token = self._tokenizer.eos_token

            self._model = AutoModelForCausalLM.from_pretrained(
                model_id,
                device_map=device_map,
                torch_dtype=torch_dtype,
                quantization_config=quantization_config,
                trust_remote_code=trust_remote_code,
                low_cpu_mem_usage=low_cpu_mem_usage
            )
            self.model_id = model_id
        except Exception as e:
            self.unload()
            raise RuntimeError(f"Failed to load model {model_id}: {str(e)}") from e

    def unload(self) -> None:
        """Unloads the model and tokenizer, releasing resources."""
        self._model = None
        self._tokenizer = None
        self.model_id = None
        
        import gc
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    def generate(self, prompt: str, gen_config: Dict[str, Any]) -> str:
        """Generates a complete response for a given text prompt.

        Args:
            prompt: The input text prompt.
            gen_config: Generation parameters.

        Returns:
            The generated text response.
        """
        if self._model is None or self._tokenizer is None:
            raise RuntimeError("Model or tokenizer is not loaded. Call load() first.")

        inputs = self._tokenizer(prompt, return_tensors="pt").to(self.device)
        generation_config = self._build_generation_config(gen_config)

        with torch.no_grad():
            outputs = self._model.generate(
                **inputs,
                generation_config=generation_config
            )
        
        # Slice output to remove prompt
        input_len = inputs["input_ids"].shape[1]
        generated_ids = outputs[0][input_len:]
        return self._tokenizer.decode(generated_ids, skip_special_tokens=True)

    def generate_stream(
        self,
        prompt: str,
        gen_config: Dict[str, Any],
        cancel_event: Optional[threading.Event] = None,
    ) -> Generator[Dict[str, Any], None, None]:
        """Streams the response tokens one by one as they are generated.

        Args:
            prompt: The input text prompt.
            gen_config: Generation parameters.
            cancel_event: When set, stops consuming the streamer early.

        Yields:
            Dictionaries containing 'text', 'tokens_in_chunk', and optionally 'ttft_ms'.
        """
        if self._model is None or self._tokenizer is None:
            raise RuntimeError("Model or tokenizer is not loaded. Call load() first.")

        inputs = self._tokenizer(prompt, return_tensors="pt").to(self.device)
        generation_config = self._build_generation_config(gen_config)

        class TokenCountingStreamer(TextIteratorStreamer):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.token_count = 0

            def put(self, value):
                # Count tokens passed to the streamer (value is typically a tensor of token IDs)
                if len(value.shape) > 0 and value.shape[0] > 0:
                    self.token_count += value.shape[-1]
                super().put(value)

        streamer = TokenCountingStreamer(
            self._tokenizer,
            skip_prompt=True,
            skip_special_tokens=True
        )

        effective_cancel_event = cancel_event or threading.Event()
        generation_errors: list[BaseException] = []
        generation_kwargs = dict(
            **inputs,
            generation_config=generation_config,
            streamer=streamer,
            stopping_criteria=StoppingCriteriaList(
                [CancellationStoppingCriteria(effective_cancel_event)]
            ),
        )

        def generation_task() -> None:
            try:
                self._model.generate(**generation_kwargs)
            except BaseException as error:
                generation_errors.append(error)
                logger = logging.getLogger(__name__)
                logger.error("Generation failed: %s", error, exc_info=True)
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            finally:
                # Always unblock TextIteratorStreamer consumers
                try:
                    streamer.end()
                except Exception:
                    pass

        import time
        start_time = time.perf_counter()
        first_token = True

        thread = threading.Thread(
            target=generation_task,
            name=f"transformers-generate-{self.model_id or 'unknown'}",
            daemon=True,
        )
        thread.start()

        try:
            last_count = 0
            for new_text in streamer:
                if effective_cancel_event.is_set():
                    break
                current_count = streamer.token_count
                tokens_in_chunk = current_count - last_count
                last_count = current_count
                
                chunk = {
                    "text": new_text,
                    "tokens": tokens_in_chunk,
                }
                if first_token:
                    chunk["ttft_ms"] = (time.perf_counter() - start_time) * 1000
                    first_token = False
                yield chunk
        finally:
            effective_cancel_event.set()
            try:
                streamer.end()
            except Exception:
                pass
            # The caller owns the model inference lock until this generator
            # returns. Never return while model.generate() still touches model
            # memory, even if a backend ignores stopping criteria.
            thread.join()
            if generation_errors:
                error = generation_errors[0]
                raise RuntimeError(
                    f"Transformers generation failed: {error}"
                ) from error

    def _build_generation_config(self, gen_config: Dict[str, Any]) -> GenerationConfig:
        """Constructs a Hugging Face GenerationConfig from raw dictionary settings."""
        if self._tokenizer is None:
            raise RuntimeError("Tokenizer is not loaded.")

        # Extract common parameters with default fallbacks
        max_new_tokens = gen_config.get("max_new_tokens", 512)
        temperature = gen_config.get("temperature", 0.7)
        top_p = gen_config.get("top_p", 0.9)
        top_k = gen_config.get("top_k", 50)
        repetition_penalty = gen_config.get("repetition_penalty", 1.1)
        do_sample = gen_config.get("do_sample", temperature > 0.0)

        # Build clean config dictionary
        config_dict = {
            "max_new_tokens": max_new_tokens,
            "repetition_penalty": repetition_penalty,
            "pad_token_id": self._tokenizer.pad_token_id,
            "eos_token_id": self._tokenizer.eos_token_id,
            "use_cache": True,
        }

        if do_sample:
            config_dict.update({
                "do_sample": True,
                "temperature": temperature,
                "top_p": top_p,
                "top_k": top_k,
            })
        else:
            config_dict.update({
                "do_sample": False,
            })

        # Future structured outputs (like stop sequences)
        stop_strings = gen_config.get("stop", None)
        if stop_strings is not None:
            if isinstance(stop_strings, str):
                stop_strings = [stop_strings]
            config_dict["stop_strings"] = stop_strings
            config_dict["tokenizer"] = self._tokenizer

        return GenerationConfig.from_dict(config_dict)

    @property
    def model(self) -> AutoModelForCausalLM:
        """Returns the underlying model instance."""
        if self._model is None:
            raise RuntimeError("Model is not loaded.")
        return self._model

    @property
    def tokenizer(self) -> AutoTokenizer:
        """Returns the underlying tokenizer instance."""
        if self._tokenizer is None:
            raise RuntimeError("Tokenizer is not loaded.")
        return self._tokenizer

    @property
    def device(self) -> torch.device:
        """Returns the device on which the model resides."""
        if self._model is None:
            raise RuntimeError("Model is not loaded. Cannot determine device.")
        return self._model.device

    @property
    def dtype(self) -> torch.dtype:
        """Returns the tensor data type of the model weights."""
        if self._model is None:
            raise RuntimeError("Model is not loaded. Cannot determine dtype.")
        return self._model.dtype
