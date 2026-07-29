import threading
import time
import tqdm
import tqdm.auto

# If an entry hasn't received any update() call within this window, it's
# treated as dead/orphaned (e.g. the download was interrupted without close()
# ever being called) and is purged automatically so the UI never gets stuck
# reporting "is_downloading: true" forever.
STALE_AFTER_SECONDS = 45


class DownloadTracker:
    """Tracks aggregate download progress of HuggingFace models by hooking into tqdm."""
    _active_downloads = {}
    _lock = threading.Lock()
    _is_patched = False

    @classmethod
    def _purge_stale_locked(cls):
        """Removes entries that haven't been updated recently. Caller must hold the lock."""
        now = time.monotonic()
        stale_keys = [
            desc
            for desc, info in cls._active_downloads.items()
            if now - info.get("last_update", now) > STALE_AFTER_SECONDS
        ]
        for key in stale_keys:
            del cls._active_downloads[key]

    @classmethod
    def get_progress(cls):
        """Returns the aggregate download progress percentage and state."""
        with cls._lock:
            cls._purge_stale_locked()

            if not cls._active_downloads:
                return {
                    "is_downloading": False,
                    "current_file": "",
                    "downloaded_bytes": 0,
                    "total_bytes": 0,
                    "percent": 0.0
                }

            total_bytes = 0
            downloaded_bytes = 0
            current_files = []

            for desc, info in cls._active_downloads.items():
                if info["total"] > 0:
                    total_bytes += info["total"]
                    downloaded_bytes += info["n"]
                    # Clean up description (usually file path or name)
                    clean_desc = desc.split("/")[-1] if "/" in desc else desc
                    current_files.append(clean_desc)

            percent = (downloaded_bytes / total_bytes * 100) if total_bytes > 0 else 0
            return {
                "is_downloading": True,
                "current_file": ", ".join(current_files) if current_files else "다운로드 중...",
                "downloaded_bytes": downloaded_bytes,
                "total_bytes": total_bytes,
                "percent": round(percent, 1)
            }

    @classmethod
    def patch_tqdm(cls):
        """Monkey-patches tqdm to hook into progress updates."""
        with cls._lock:
            if cls._is_patched:
                return
            
            original_init = tqdm.tqdm.__init__
            original_update = tqdm.tqdm.update
            original_close = tqdm.tqdm.close

            def hooked_init(self, *args, **kwargs):
                original_init(self, *args, **kwargs)
                desc = kwargs.get("desc", "")
                total = kwargs.get("total", None)
                
                # HuggingFace downloads typically set description to filename and total to bytes
                if desc and total is not None and isinstance(total, (int, float)) and total > 1024:
                    self._is_hf_download = True
                    self._hf_desc = desc
                    self._last_tracked_time = time.monotonic()
                    with cls._lock:
                        cls._active_downloads[desc] = {
                            "total": total,
                            "n": 0,
                            "last_update": self._last_tracked_time,
                        }
                else:
                    self._is_hf_download = False

            def hooked_update(self, n=1):
                original_update(self, n)
                if getattr(self, "_is_hf_download", False):
                    now = time.monotonic()
                    # Throttle lock acquisition to at most 5 times per second (0.2s interval)
                    if now - getattr(self, "_last_tracked_time", 0) > 0.2:
                        self._last_tracked_time = now
                        with cls._lock:
                            entry = cls._active_downloads.get(self._hf_desc)
                            if entry is not None:
                                entry["n"] = getattr(self, "n", 0)
                                entry["last_update"] = now
                            else:
                                total = getattr(self, "total", None)
                                if total is not None and isinstance(total, (int, float)) and total > 1024:
                                    # Entry was purged as stale but the download is actually
                                    # still alive — re-register it instead of losing it forever.
                                    cls._active_downloads[self._hf_desc] = {
                                        "total": total,
                                        "n": getattr(self, "n", 0),
                                        "last_update": now,
                                    }

            def hooked_close(self):
                original_close(self)
                if getattr(self, "_is_hf_download", False):
                    with cls._lock:
                        if self._hf_desc in cls._active_downloads:
                            del cls._active_downloads[self._hf_desc]

            tqdm.tqdm.__init__ = hooked_init
            tqdm.tqdm.update = hooked_update
            tqdm.tqdm.close = hooked_close
            
            # Apply to auto tqdm too
            tqdm.auto.tqdm = tqdm.tqdm
            cls._is_patched = True
