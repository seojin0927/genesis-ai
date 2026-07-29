"""Startup script for the Genesis AI FastAPI Backend Engine.

Configures environment, adds project root to Python search path,
and launches the Uvicorn server on the specified port.
"""

import os

# PyTorch + MKL/NumPy OpenMP 충돌 방지 (Windows: libiomp5md.dll duplicate init)
os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")

import argparse
import sys
import logging

# Add project root directory to sys.path to enable absolute imports
project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if project_root not in sys.path:
    sys.path.insert(0, project_root)

# Also add the parent directory of genesis_ai
parent_dir = os.path.dirname(project_root)
if parent_dir not in sys.path:
    sys.path.insert(0, parent_dir)


def main():
    # Patch tqdm as early as possible — before uvicorn imports the server module
    # (which transitively imports huggingface_hub/transformers). This ensures any
    # tqdm subclass created by those libraries is based on our already-patched
    # tqdm.tqdm, so HuggingFace model downloads are reliably tracked.
    try:
        from genesis_ai.utils.download_tracker import DownloadTracker
        DownloadTracker.patch_tqdm()
    except Exception as e:
        print(f"Warning: failed to pre-patch tqdm download tracker: {e}")

    parser = argparse.ArgumentParser(description="Start Genesis AI Backend Engine FastAPI server.")
    parser.add_argument("--host", type=str, default="127.0.0.1", help="Host address to bind the server to.")
    parser.add_argument("--port", type=int, default=8000, help="Port to run the FastAPI server on.")
    parser.add_argument("--reload", action="store_true", help="Enable automatic hot-reloading (development only).")
    parser.add_argument("--log-level", type=str, default="info", help="Log level (info, debug, warning, error).")

    args = parser.parse_args()

    try:
        import uvicorn
    except ImportError:
        print("Error: 'uvicorn' is required to run the backend server. Install it with: pip install uvicorn")
        sys.exit(1)

    print(f"Starting Genesis AI Engine on http://{args.host}:{args.port}")

    class EndpointFilter(logging.Filter):
        def filter(self, record: logging.LogRecord) -> bool:
            if record.args:
                for arg in record.args:
                    if isinstance(arg, str) and ("/v1/models/download/progress" in arg or "/v1/training/status" in arg or "/health" in arg):
                        return False
            return True

    logging.getLogger("uvicorn.access").addFilter(EndpointFilter())

    uvicorn.run(
        "genesis_ai.api.server:app",
        host=args.host,
        port=args.port,
        reload=args.reload,
        log_level=args.log_level,
    )


if __name__ == "__main__":
    main()
