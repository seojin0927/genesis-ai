"""FastAPI Server Entrypoint for Genesis AI.

This module initializes the FastAPI application, configures CORS middleware,
registers exception handlers, and configures startup/shutdown events to ensure
clean resource cleanup.
"""

import os
# Fix PyTorch CUDA Out Of Memory (OOM) due to memory fragmentation
os.environ["PYTORCH_CUDA_ALLOC_CONF"] = "expandable_segments:True"


import logging
from fastapi import FastAPI, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from genesis_ai.api.routes import router
from genesis_ai.engine.model_registry import ModelRegistry
from genesis_ai.plugins.plugin_manager import PluginManager
from genesis_ai.utils.errors import GenesisAIError

logger = logging.getLogger(__name__)


def create_app() -> FastAPI:
    """Configures and returns the FastAPI application instance."""
    app = FastAPI(
        title="Genesis AI Engine API",
        description="Production-grade local AI inference and fine-tuning backend framework.",
        version="1.0.0",
    )

    # 1. CORS Configuration — explicit localhost origins only (no wildcard + credentials)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "http://localhost:1420",
            "http://127.0.0.1:1420",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "tauri://localhost",
            "https://tauri.localhost",
        ],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # 2. Register exception handler
    @app.exception_handler(GenesisAIError)
    def genesis_error_handler(request: Request, exc: GenesisAIError):
        """Maps Genesis AI internal errors to clean HTTP responses."""
        logger.error("API error captured: %s", exc, exc_info=True)
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content={"error": exc.__class__.__name__, "detail": str(exc)},
        )

    # 3. Include routers
    app.include_router(router)

    # 4. Startup & Shutdown Events
    @app.on_event("startup")
    def startup_event():
        logger.info("Genesis AI server is starting up.")
        try:
            from genesis_ai.utils.download_tracker import DownloadTracker
            DownloadTracker.patch_tqdm()
            logger.info("tqdm progress tracker patched successfully.")
        except Exception as e:
            logger.error("Failed to patch tqdm download tracker: %s", e)

    @app.on_event("shutdown")
    def shutdown_event():
        logger.info("Genesis AI server is shutting down. Unloading all resources.")
        # Unload all loaded models to release VRAM/RAM
        registry = ModelRegistry()
        loaded_models = list(registry.get_loaded_models().keys())
        for model_id in loaded_models:
            try:
                registry.unload_model(model_id)
            except Exception as e:
                logger.error("Failed to unload model '%s' during shutdown: %s", model_id, e)

        # Shutdown plugin manager
        plugins = PluginManager()
        plugins.shutdown_all()

        logger.info("Genesis AI server shutdown complete.")

    return app


# Create global app instance
app = create_app()
