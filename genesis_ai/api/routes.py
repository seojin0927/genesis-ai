"""FastAPI routes for Genesis AI API.

This module implements APIRouter endpoints for health checks, model registry controls,
PEFT adapter operations, training trigger, and OpenAI-compatible chat completions.
"""

import logging
import threading
from typing import Any, Dict, List, Optional
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from datasets import Dataset

from genesis_ai.engine.model_registry import ModelRegistry
from genesis_ai.engine.model_loader import PrecisionMode, OffloadStrategy
from genesis_ai.engine.memory_manager import MemoryManager
from genesis_ai.engine.inference_engine import InferenceEngine, ChatMessage, GenerationConfig
from genesis_ai.adapters.adapter_manager import AdapterManager
from genesis_ai.training.finetune_engine import FinetuneEngine, FinetuneStrategy
from genesis_ai.training.training_config import TrainingConfig
from genesis_ai.utils.errors import GenesisAIError
from genesis_ai.api.auth import (
    require_auth,
    assert_path_in_jail,
    default_data_jail,
    assert_safe_model_id,
    resolve_trust_remote_code,
)

logger = logging.getLogger(__name__)
router = APIRouter(dependencies=[Depends(require_auth)])

# ---------------------------------------------------------------------------
# Dependecies (Singletons access)
# ---------------------------------------------------------------------------

def get_registry() -> ModelRegistry:
    return ModelRegistry()

def get_memory_manager() -> MemoryManager:
    return MemoryManager()

def get_inference_engine() -> InferenceEngine:
    return InferenceEngine()

def get_adapter_manager() -> AdapterManager:
    return AdapterManager()

def get_finetune_engine() -> FinetuneEngine:
    return FinetuneEngine()


# ---------------------------------------------------------------------------
# Pydantic Schemas
# ---------------------------------------------------------------------------

class ModelLoadRequest(BaseModel):
    model_id: str
    precision: PrecisionMode = PrecisionMode.NF4
    offload: OffloadStrategy = OffloadStrategy.AUTO
    attn_implementation: Optional[str] = None
    trust_remote_code: bool = False

class ModelSwitchRequest(BaseModel):
    current_model_id: str
    target_model_id: str
    precision: PrecisionMode = PrecisionMode.NF4
    offload: OffloadStrategy = OffloadStrategy.AUTO

class APIChatMessage(BaseModel):
    role: str
    content: str

class ChatCompletionRequest(BaseModel):
    model: str
    messages: List[APIChatMessage]
    temperature: float = 0.7
    top_p: float = 0.9
    top_k: int = 50
    repetition_penalty: float = 1.1
    # Local engine is not token-metered; allow large completions so a full
    # write_file for a whole file (HTML/JS/CSS) doesn't get cut off mid-generation.
    max_tokens: int = Field(default=2048, ge=1, le=32768)
    stop: List[str] = Field(default_factory=list)
    stream: bool = False
    # Optional OpenAI-style tools (accepted but not executed server-side;
    # Genesis frontend uses JSON tool protocol in the prompt for SLM).
    tools: Optional[List[Dict[str, Any]]] = None
    tool_choice: Optional[Any] = None

class AttachLoraRequest(BaseModel):
    model_id: str
    adapter_name: str
    r: int = 16
    lora_alpha: int = 32
    lora_dropout: float = 0.05
    target_modules: Optional[List[str]] = None

class ActivateAdapterRequest(BaseModel):
    model_id: str
    adapter_name: str

class TrainingRequest(BaseModel):
    strategy: FinetuneStrategy
    model_id: str
    dataset_path: str = Field(..., description="Path to local dataset json/csv/parquet file")
    output_dir: str = "./genesis_training_output"
    num_epochs: int = 3
    learning_rate: float = 2e-4
    batch_size: int = 2
    gradient_accumulation_steps: int = 4
    lora_r: int = 16
    lora_alpha: int = 32
    lora_target_modules: Optional[List[str]] = None


# ---------------------------------------------------------------------------
# Training State Storage (Simple In-Memory Tracker for API)
# ---------------------------------------------------------------------------

_training_lock = threading.Lock()
_training_status: Dict[str, Any] = {
    "status": "idle",
    "metrics": [],
    "error": None
}


# ---------------------------------------------------------------------------
# API Endpoints
# ---------------------------------------------------------------------------

@router.get("/health", status_code=status.HTTP_200_OK)
def health_check(
    registry: ModelRegistry = Depends(get_registry),
    memory: MemoryManager = Depends(get_memory_manager),
):
    """Returns runtime health status, memory stats, and loaded models list."""
    loaded = list(registry.get_loaded_models().keys())
    mem_report = memory.get_memory_stats()
    
    return {
        "status": "healthy",
        "loaded_models": loaded,
        "ram_usage_pct": mem_report.ram.utilization_pct,
        "vram_usage": [
            {
                "device": v.device_index,
                "name": v.device_name,
                "allocated_gb": v.allocated_gb,
                "total_gb": v.total_gb,
                "pct": v.utilization_pct,
            }
            for v in mem_report.vram
        ]
    }


# --- Model Management ---

@router.post("/v1/models/load", status_code=status.HTTP_202_ACCEPTED)
def load_model(
    request: ModelLoadRequest,
    registry: ModelRegistry = Depends(get_registry),
):
    """Loads a model into registry with precision and offload configs."""
    try:
        safe_model_id = assert_safe_model_id(request.model_id)
        trust = resolve_trust_remote_code(request.trust_remote_code)
        # Register the model mapping first
        registry.register_model(safe_model_id, "transformers")
        
        # Define config mapping
        from genesis_ai.engine.model_loader import ModelLoader
        loader = ModelLoader(
            default_precision=request.precision,
            default_offload=request.offload,
        )
        load_config = loader._build_load_config(
            precision=request.precision,
            offload=request.offload,
            attn_implementation=request.attn_implementation,
            trust_remote_code=trust,
            low_cpu_mem_usage=True,
            extra_kwargs={},
        )
        
        # Load
        registry.load_model(safe_model_id, load_config)
        return {"status": "success", "message": f"Model '{safe_model_id}' loaded successfully."}
    except GenesisAIError as e:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(e))

@router.post("/v1/models/unload", status_code=status.HTTP_200_OK)
def unload_model(
    model_id: str,
    registry: ModelRegistry = Depends(get_registry),
):
    """Unloads model releasing allocated resources."""
    try:
        registry.unload_model(model_id)
        return {"status": "success", "message": f"Model '{model_id}' unloaded."}
    except GenesisAIError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))

@router.post("/v1/models/switch", status_code=status.HTTP_200_OK)
def switch_model(
    request: ModelSwitchRequest,
    registry: ModelRegistry = Depends(get_registry),
):
    """Switches execution from one model to another."""
    try:
        from genesis_ai.engine.model_loader import ModelLoader
        loader = ModelLoader(default_precision=request.precision, default_offload=request.offload)
        load_config = loader._build_load_config(
            precision=request.precision,
            offload=request.offload,
            attn_implementation=None,
            trust_remote_code=False,
            low_cpu_mem_usage=True,
            extra_kwargs={},
        )
        
        registry.register_model(assert_safe_model_id(request.target_model_id), "transformers")
        registry.switch_model(
            current_model_id=assert_safe_model_id(request.current_model_id),
            target_model_id=assert_safe_model_id(request.target_model_id),
            load_config=load_config,
        )
        return {"status": "success", "message": f"Switched to '{request.target_model_id}'."}
    except GenesisAIError as e:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(e))

@router.get("/v1/models")
def list_models(registry: ModelRegistry = Depends(get_registry)):
    """OpenAI-compatible models list."""
    loaded = registry.get_loaded_models()
    return {
        "object": "list",
        "data": [
            {
                "id": model_id,
                "object": "model",
                "created": 1700000000,
                "owned_by": "genesis_ai",
            }
            for model_id in loaded
        ]
    }


# --- PEFT Adapters ---

@router.post("/v1/adapters/attach", status_code=status.HTTP_201_CREATED)
def attach_adapter(
    request: AttachLoraRequest,
    adapters: AdapterManager = Depends(get_adapter_manager),
):
    """Attaches a new LoRA adapter to a loaded model."""
    try:
        adapters.attach_lora(
            model_id=request.model_id,
            adapter_name=request.adapter_name,
            r=request.r,
            lora_alpha=request.lora_alpha,
            lora_dropout=request.lora_dropout,
            target_modules=request.target_modules,
        )
        return {"status": "success", "message": f"Adapter '{request.adapter_name}' attached."}
    except GenesisAIError as e:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(e))

@router.post("/v1/adapters/activate", status_code=status.HTTP_200_OK)
def activate_adapter(
    request: ActivateAdapterRequest,
    adapters: AdapterManager = Depends(get_adapter_manager),
):
    """Sets a registered adapter as the active adapter."""
    try:
        adapters.set_active_adapter(request.model_id, request.adapter_name)
        return {"status": "success", "message": f"Adapter '{request.adapter_name}' activated."}
    except GenesisAIError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))

@router.get("/v1/adapters")
def list_adapters(
    model_id: str,
    adapters: AdapterManager = Depends(get_adapter_manager),
):
    """Lists registered adapters for a model."""
    try:
        recs = adapters.list_adapters(model_id)
        return {
            "model_id": model_id,
            "adapters": {
                name: {
                    "type": rec.adapter_type,
                    "is_active": rec.is_active,
                    "is_merged": rec.is_merged,
                }
                for name, rec in recs.items()
            }
        }
    except GenesisAIError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))


# --- Inference ---

def _can_use_nf4() -> bool:
    """bitsandbytes + CUDA가 모두 사용 가능할 때만 NF4 양자화를 적용합니다."""
    try:
        import torch
        import bitsandbytes  # noqa: F401
        return torch.cuda.is_available()
    except ImportError:
        return False


def _resolve_autoload_precision() -> tuple:
    """환경에 맞는 자동 로드 정밀도와 오프로드 전략을 반환합니다."""
    if _can_use_nf4():
        return PrecisionMode.NF4, OffloadStrategy.AUTO
    logger.info(
        "bitsandbytes/CUDA unavailable — falling back to FP32 on CPU for auto-load."
    )
    return PrecisionMode.FP32, OffloadStrategy.CPU


def _ensure_model_loaded(model_id: str, registry: ModelRegistry) -> None:
    """모델이 로드되지 않은 경우 환경에 맞는 설정으로 자동 로드합니다."""
    safe_id = assert_safe_model_id(model_id)
    loaded = registry.get_loaded_models()
    if safe_id in loaded:
        return

    precision, offload = _resolve_autoload_precision()
    logger.info(
        "Auto-loading model '%s' with precision=%s, offload=%s...",
        safe_id,
        precision.value,
        offload.value,
    )
    registry.register_model(safe_id, "transformers")

    from genesis_ai.engine.model_loader import ModelLoader
    loader = ModelLoader(
        default_precision=precision,
        default_offload=offload,
    )
    load_config = loader._build_load_config(
        precision=precision,
        offload=offload,
        attn_implementation=None,
        trust_remote_code=False,
        low_cpu_mem_usage=True,
        extra_kwargs={},
    )
    registry.load_model(safe_id, load_config)
    logger.info("Model '%s' auto-loaded successfully.", safe_id)


@router.post("/v1/chat/completions")
async def chat_completions(
    request: ChatCompletionRequest,
    registry: ModelRegistry = Depends(get_registry),
    inference: InferenceEngine = Depends(get_inference_engine),
):
    """OpenAI-compatible chat completions with streaming support.

    모델이 아직 레지스트리에 없으면 기본 설정으로 자동 로드 후 추론합니다.
    """
    import time, uuid
    import asyncio

    try:
        # Offload blocking model load + non-stream generate off the event loop
        await asyncio.to_thread(_ensure_model_loaded, request.model, registry)

        logger.info(
            "[chat] model=%s messages=%d stream=%s",
            request.model,
            len(request.messages),
            request.stream,
        )
        messages = [ChatMessage(role=m.role, content=m.content) for m in request.messages]
        config = GenerationConfig(
            max_new_tokens=request.max_tokens,
            temperature=request.temperature,
            top_p=request.top_p,
            top_k=request.top_k,
            repetition_penalty=request.repetition_penalty,
            stop=request.stop,
            stream=request.stream,
        )

        if request.stream:
            logger.info("[chat] streaming generation start")
            return StreamingResponse(
                inference.stream_openai_compat(request.model, messages, config),
                media_type="text/event-stream",
            )

        logger.info("[chat] non-stream generation start")
        text = await asyncio.to_thread(inference.generate, request.model, messages, config)
        logger.info("[chat] done chars=%d", len(text or ""))
        return {
            "id": str(uuid.uuid4()),
            "object": "chat.completion",
            "created": int(time.time()),
            "model": request.model,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": text},
                    "finish_reason": "stop",
                }
            ],
            "usage": {
                "prompt_tokens": -1,
                "completion_tokens": -1,
                "total_tokens": -1,
            }
        }
    except GenesisAIError as e:
        logger.error("\n" + "!"*60)
        logger.error(f"[AI 내부 오류 발생] 모델: {request.model}")
        logger.error(f"오류 종류: {e.__class__.__name__}")
        logger.error(f"상세 내용: {str(e)}")
        logger.error("!"*60 + "\n", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "error": e.__class__.__name__,
                "message": str(e),
                "hint": "모델이 로드되지 않았거나 VRAM/RAM이 부족합니다. Surgery 패널에서 모델을 먼저 로드해 주세요.",
            }
        )
    except Exception as e:
        logger.error("\n" + "!"*60)
        logger.error(f"[AI 알 수 없는 오류 발생] 모델: {request.model}")
        logger.error(f"오류 종류: {e.__class__.__name__}")
        logger.error(f"상세 내용: {str(e)}")
        logger.error("!"*60 + "\n", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail={"error": "InternalError", "message": str(e)},
        )


# --- Training ---

def _run_background_training(
    strategy: FinetuneStrategy,
    model_id: str,
    dataset: Dataset,
    config: TrainingConfig,
    lora_r: int,
    lora_alpha: int,
    lora_target_modules: Optional[List[str]],
    engine: FinetuneEngine,
) -> None:
    """Executes the training in background thread updating global tracker."""
    global _training_status
    try:
        with _training_lock:
            _training_status["status"] = "running"
            _training_status["error"] = None
            _training_status["metrics"] = []

        res = engine.run(
            strategy=strategy,
            model_id=model_id,
            dataset=dataset,
            config=config,
            lora_r=lora_r,
            lora_alpha=lora_alpha,
            lora_target_modules=lora_target_modules,
        )
        with _training_lock:
            _training_status["status"] = "completed"
            _training_status["output"] = res
    except Exception as e:
        with _training_lock:
            _training_status["status"] = "failed"
            _training_status["error"] = str(e)
    finally:
        # Allow next job after this one exits running/completed/failed
        pass

@router.post("/v1/training/finetune", status_code=status.HTTP_202_ACCEPTED)
def trigger_finetuning(
    request: TrainingRequest,
    background_tasks: BackgroundTasks,
    finetune: FinetuneEngine = Depends(get_finetune_engine),
):
    """Triggers SFT, LoRA, or QLoRA fine-tuning run in background."""
    with _training_lock:
        if _training_status.get("status") == "running":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="A fine-tuning job is already running.",
            )

    try:
        from datasets import load_dataset
        jail = default_data_jail()
        # Local dataset files must stay inside data jail
        if request.dataset_path.endswith((".json", ".jsonl", ".csv", ".parquet")):
            safe_dataset = assert_path_in_jail(request.dataset_path, jail)
            if request.dataset_path.endswith(".csv"):
                dataset = load_dataset("csv", data_files=str(safe_dataset), split="train")
            else:
                dataset = load_dataset("json", data_files=str(safe_dataset), split="train")
        else:
            # Hugging Face hub dataset id only (no local path traversal)
            if "/" not in request.dataset_path and "\\" in request.dataset_path:
                raise HTTPException(
                    status_code=400,
                    detail="Local dataset paths must end with .json/.jsonl/.csv and stay under GENESIS_DATA_JAIL",
                )
            dataset = load_dataset(request.dataset_path, split="train")

        safe_output = assert_path_in_jail(request.output_dir, jail)
        safe_output.mkdir(parents=True, exist_ok=True)

        config = TrainingConfig(
            output_dir=str(safe_output),
            num_epochs=request.num_epochs,
            learning_rate=request.learning_rate,
            per_device_train_batch_size=request.batch_size,
            gradient_accumulation_steps=request.gradient_accumulation_steps,
        )

        with _training_lock:
            if _training_status.get("status") == "running":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="A fine-tuning job is already running.",
                )
            _training_status["status"] = "running"
            _training_status["error"] = None
            _training_status["metrics"] = []

        background_tasks.add_task(
            _run_background_training,
            strategy=request.strategy,
            model_id=request.model_id,
            dataset=dataset,
            config=config,
            lora_r=request.lora_r,
            lora_alpha=request.lora_alpha,
            lora_target_modules=request.lora_target_modules,
            engine=finetune,
        )

        return {"status": "accepted", "message": "Fine-tuning job started in background."}
    except HTTPException:
        raise
    except Exception as e:
        with _training_lock:
            if _training_status.get("status") == "running":
                _training_status["status"] = "idle"
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Failed to start training: {e}")

@router.get("/v1/training/status")
def get_training_status():
    """Returns current active training job state and metrics."""
    with _training_lock:
        return dict(_training_status)

@router.get("/v1/models/download/progress")
def get_download_progress():
    """Returns current active Hugging Face download progress."""
    from genesis_ai.utils.download_tracker import DownloadTracker
    return DownloadTracker.get_progress()
