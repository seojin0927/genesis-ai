"""Model registry module for Genesis AI.

This module implements the ModelRegistry class, which coordinates loaded model
instances, prevents duplicate loading, downloads models, and switches models.
It follows the Singleton pattern and is thread-safe.
"""

from __future__ import annotations

import os
import threading
from typing import TYPE_CHECKING, Dict, Any, Optional, Set

from genesis_ai.utils.errors import ModelLoadError, ModelNotFoundError, ModelUnloadError

if TYPE_CHECKING:
    from genesis_ai.engine.base_engine import BaseModelEngine

class ModelRegistry:
    """Thread-safe Singleton Model Registry.

    Responsible for registering, loading, unloading, caching, and switching
    models within the Genesis AI runtime.

    Attributes:
        _instance (Optional[ModelRegistry]): Singleton instance.
        _lock (threading.Lock): Thread safety lock.
    """

    _instance: Optional["ModelRegistry"] = None
    _lock = threading.Lock()

    def __new__(cls) -> "ModelRegistry":
        with cls._lock:
            if cls._instance is None:
                cls._instance = super(ModelRegistry, cls).__new__(cls)
                cls._instance._initialized = False
        return cls._instance

    def __init__(self) -> None:
        if getattr(self, "_initialized", False):
            return
        
        self._lock = threading.Lock()
        self._registered_models: Dict[str, str] = {}
        self._loaded_models: Dict[str, BaseModelEngine] = {}
        self._loading: Set[str] = set()
        self._loading_events: Dict[str, threading.Event] = {}
        self._inference_locks: Dict[str, threading.RLock] = {}
        self._initialized = True

    def get_inference_lock(self, model_id: str) -> threading.RLock:
        """Returns a per-model RLock used to serialize generate/unload."""
        with self._lock:
            if model_id not in self._inference_locks:
                self._inference_locks[model_id] = threading.RLock()
            return self._inference_locks[model_id]

    def register_model(self, model_id: str, model_type: str = "transformers") -> None:
        """Registers a model identifier and its engine type."""
        with self._lock:
            self._registered_models[model_id] = model_type

    def verify_model(self, model_id: str) -> bool:
        """Verifies if a model exists locally or on Hugging Face Hub."""
        if os.path.exists(model_id):
            has_config = os.path.exists(os.path.join(model_id, "config.json"))
            return has_config

        try:
            from huggingface_hub import repo_info
            from huggingface_hub.utils import HfHubHTTPError

            repo_info(repo_id=model_id)
            return True
        except ImportError:
            return False
        except HfHubHTTPError:
            return False
        except Exception:
            return False

    def download_model(self, model_id: str) -> bool:
        """Downloads a model from the Hugging Face Hub."""
        if os.path.exists(model_id):
            return True

        try:
            from huggingface_hub import snapshot_download

            snapshot_download(repo_id=model_id)
            return True
        except ImportError as e:
            raise ModelNotFoundError(
                "huggingface-hub is required to download remote models"
            ) from e
        except Exception as e:
            raise ModelNotFoundError(
                f"Failed to download model {model_id} from Hugging Face Hub: {str(e)}"
            ) from e

    def load_model(self, model_id: str, load_config: Optional[Dict[str, Any]] = None) -> BaseModelEngine:
        """Loads a model into memory, preventing duplicate loading.

        Heavy disk/GPU work runs outside the registry lock; only dict state updates
        are protected so health checks stay responsive.
        """
        config = load_config or {}
        should_load = False
        wait_event: Optional[threading.Event] = None

        with self._lock:
            if model_id in self._loaded_models:
                return self._loaded_models[model_id]
            if model_id in self._loading:
                wait_event = self._loading_events.setdefault(model_id, threading.Event())
            else:
                self._loading.add(model_id)
                wait_event = self._loading_events.setdefault(model_id, threading.Event())
                wait_event.clear()
                should_load = True

        if not should_load:
            assert wait_event is not None
            wait_event.wait(timeout=3600)
            with self._lock:
                if model_id in self._loaded_models:
                    return self._loaded_models[model_id]
            raise ModelLoadError(f"Concurrent load of '{model_id}' did not complete.")

        try:
            if not self.verify_model(model_id):
                try:
                    self.download_model(model_id)
                except ModelNotFoundError as e:
                    raise ModelLoadError(f"Cannot load model {model_id}: Verification failed.") from e

            with self._lock:
                engine_type = self._registered_models.get(model_id, "transformers")

            if engine_type == "transformers":
                from genesis_ai.engine.transformers_engine import TransformersEngine
                engine = TransformersEngine()
            else:
                raise ModelLoadError(f"Unsupported engine type '{engine_type}' for model '{model_id}'.")

            try:
                engine.load(model_id, config)
            except Exception as e:
                raise ModelLoadError(f"Failed to load model '{model_id}': {str(e)}") from e

            with self._lock:
                self._loaded_models[model_id] = engine
                return engine
        finally:
            with self._lock:
                self._loading.discard(model_id)
                ev = self._loading_events.pop(model_id, None)
                if ev is not None:
                    ev.set()

    def reload_model(self, model_id: str, load_config: Optional[Dict[str, Any]] = None) -> BaseModelEngine:
        """Unloads a model and loads it again with the specified config."""
        try:
            self.unload_model(model_id)
        except ModelUnloadError:
            pass
        return self.load_model(model_id, load_config)

    def unload_model(self, model_id: str) -> None:
        """Unloads a model and clears its resources.

        Waits for any in-flight inference on this model before unloading.
        """
        infer_lock = self.get_inference_lock(model_id)
        with infer_lock:
            with self._lock:
                if model_id not in self._loaded_models:
                    raise ModelUnloadError(f"Model '{model_id}' is not currently loaded.")
                engine = self._loaded_models[model_id]

            try:
                # Drop PEFT wrappers that would keep VRAM alive
                try:
                    from genesis_ai.adapters.adapter_manager import AdapterManager
                    AdapterManager().clear_model(model_id)
                except Exception:
                    pass
                engine.unload()
                with self._lock:
                    self._loaded_models.pop(model_id, None)
            except Exception as e:
                raise ModelUnloadError(f"Failed to unload model '{model_id}': {str(e)}") from e

    def get_loaded_models(self) -> Dict[str, BaseModelEngine]:
        """Returns a copy of the currently loaded model engines."""
        with self._lock:
            return dict(self._loaded_models)

    def switch_model(
        self,
        current_model_id: str,
        target_model_id: str,
        load_config: Optional[Dict[str, Any]] = None
    ) -> BaseModelEngine:
        """Switches execution from one model to another."""
        try:
            self.unload_model(current_model_id)
        except ModelUnloadError:
            pass

        return self.load_model(target_model_id, load_config)
