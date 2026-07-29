"""Plugin management and extensibility architecture for Genesis AI.

This module defines the BasePlugin abstract class and the PluginManager class,
enabling non-intrusive runtime customization, dynamic imports, lifecycle events,
and error isolation across external modules (RAG, Vision, Browser, etc.).
"""

import importlib
import inspect
import logging
import os
import sys
import threading
from abc import ABC, abstractmethod
from typing import Any, Callable, Dict, List, Optional, Set

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Base Plugin
# ---------------------------------------------------------------------------

class BasePlugin(ABC):
    """Abstract base class for all Genesis AI plugins.

    Plugins must subclass this and register via the PluginManager.
    """

    @property
    @abstractmethod
    def name(self) -> str:
        """Unique identifier for the plugin (e.g. 'rag_plugin')."""
        pass

    @property
    @abstractmethod
    def version(self) -> str:
        """Version string (e.g. '1.0.0')."""
        pass

    @property
    def description(self) -> str:
        """Brief description of the plugin's capabilities."""
        return ""

    @abstractmethod
    def initialize(self, context: Any) -> None:
        """Initializes the plugin with a runtime context wrapper.

        Args:
            context: An API/Engine interface reference to interact with Genesis AI.
        """
        pass

    @abstractmethod
    def shutdown(self) -> None:
        """Cleans up resources (connections, threads) allocated by the plugin."""
        pass

    def get_event_listeners(self) -> Dict[str, Callable[..., Any]]:
        """Returns mapping of event names to listener methods.

        E.g., {"on_model_load": self.on_model_load, "on_inference_start": self.on_start}
        """
        return {}


# ---------------------------------------------------------------------------
# Plugin Manager
# ---------------------------------------------------------------------------

class PluginManager:
    """Singleton plugin manager for the Genesis AI runtime.

    Handles registration, discovery, dynamic loading, event dispatching,
    and runtime lifecycle orchestration for plugins.
    """

    _instance: Optional["PluginManager"] = None
    _singleton_lock = threading.Lock()

    def __new__(cls) -> "PluginManager":
        with cls._singleton_lock:
            if cls._instance is None:
                cls._instance = super().__new__(cls)
                cls._instance._initialized = False
        return cls._instance

    def __init__(self) -> None:
        if getattr(self, "_initialized", False):
            return

        self._lock = threading.Lock()
        # Active plugins: name -> BasePlugin instance
        self._plugins: Dict[str, BasePlugin] = {}
        # Event listeners: event_name -> list of callback callables
        self._listeners: Dict[str, List[Callable[..., Any]]] = {}
        self._initialized = True

    # ------------------------------------------------------------------
    # Plugin Registration
    # ------------------------------------------------------------------

    def register_plugin(self, plugin: BasePlugin, context: Optional[Any] = None) -> None:
        """Registers and initializes a plugin instance.

        Args:
            plugin: The BasePlugin subclass instance.
            context: Optional context/API reference to pass to initialize().

        Raises:
            ValueError: If a plugin with the same name is already registered.
        """
        name = plugin.name
        with self._lock:
            if name in self._plugins:
                raise ValueError(
                    f"Plugin '{name}' is already registered. Unregister first."
                )

            # 1. Initialize
            try:
                plugin.initialize(context)
            except Exception as e:
                logger.error("Failed to initialize plugin '%s': %s", name, e)
                raise RuntimeError(f"Initialization failed for plugin '{name}': {e}") from e

            # 2. Register listeners
            listeners = plugin.get_event_listeners()
            for event, callback in listeners.items():
                if event not in self._listeners:
                    self._listeners[event] = []
                self._listeners[event].append(callback)

            # 3. Store instance
            self._plugins[name] = plugin
            logger.info("Plugin '%s' (v%s) registered successfully.", name, plugin.version)

    def unregister_plugin(self, name: str) -> None:
        """Shuts down and unregisters a named plugin.

        Args:
            name: The name of the plugin to unregister.
        """
        with self._lock:
            plugin = self._plugins.pop(name, None)
            if plugin is None:
                logger.warning("Attempted to unregister non-existent plugin '%s'", name)
                return

            # 1. Shutdown
            try:
                plugin.shutdown()
            except Exception as e:
                logger.error("Error during shutdown of plugin '%s': %s", name, e)

            # 2. Remove listeners
            listeners = plugin.get_event_listeners()
            for event, callback in listeners.items():
                if event in self._listeners:
                    self._listeners[event] = [
                        cb for cb in self._listeners[event] if cb != callback
                    ]

            logger.info("Plugin '%s' unregistered.", name)

    def get_plugin(self, name: str) -> Optional[BasePlugin]:
        """Retrieves a registered plugin by name."""
        with self._lock:
            return self._plugins.get(name)

    def list_plugins(self) -> List[Dict[str, str]]:
        """Returns details of all currently registered plugins."""
        with self._lock:
            return [
                {
                    "name": p.name,
                    "version": p.version,
                    "description": p.description,
                }
                for p in self._plugins.values()
            ]

    # ------------------------------------------------------------------
    # Event Dispatching (Observer Pattern)
    # ------------------------------------------------------------------

    def trigger_event(self, event_name: str, *args: Any, **kwargs: Any) -> List[Any]:
        """Dispatches an event to all registered listeners.

        Errors are captured and isolated; a single failing plugin listener
        will not interrupt others or halt the core thread.

        Args:
            event_name: The event identifier (e.g. 'on_inference_start').
            *args: Arguments forwarded to the callback.
            **kwargs: Keyword arguments forwarded to the callback.

        Returns:
            List[Any]: Collected return values from the successful callbacks.
        """
        with self._lock:
            callbacks = list(self._listeners.get(event_name, []))

        results = []
        if not callbacks:
            return results

        logger.debug("Triggering event '%s' for %d listeners.", event_name, len(callbacks))

        for callback in callbacks:
            try:
                res = callback(*args, **kwargs)
                results.append(res)
            except Exception as e:
                # Isolate execution errors to prevent crashing the core
                logger.error(
                    "Error executing listener '%s' for event '%s': %s",
                    callback.__name__,
                    event_name,
                    e,
                    exc_info=True,
                )

        return results

    # ------------------------------------------------------------------
    # Dynamic Discovery
    # ------------------------------------------------------------------

    def discover_and_load_plugins(
        self, directory_path: str, context: Optional[Any] = None
    ) -> None:
        """Scans a directory for python modules and loads all BasePlugin subclasses.

        Args:
            directory_path: Absolute directory path containing plugins.
            context: Context reference forwarded to plugin init.
        """
        path = os.path.abspath(directory_path)
        if not os.path.exists(path) or not os.path.isdir(path):
            logger.warning("Plugin discovery directory '%s' does not exist.", path)
            return

        if path not in sys.path:
            sys.path.insert(0, path)

        logger.info("Scanning directory '%s' for plugins...", path)

        for filename in os.listdir(path):
            if filename.startswith("_") or not filename.endswith(".py"):
                continue

            module_name = filename[:-3]
            try:
                # Dynamic import
                module = importlib.import_module(module_name)
                # Force reload if already loaded
                importlib.reload(module)

                # Search module variables for BasePlugin subclasses
                for _, obj in inspect.getmembers(module):
                    if (
                        inspect.isclass(obj)
                        and issubclass(obj, BasePlugin)
                        and obj is not BasePlugin
                    ):
                        try:
                            instance = obj()
                            self.register_plugin(instance, context)
                            logger.info(
                                "Discovered and loaded plugin: %s from %s",
                                obj.__name__,
                                filename,
                            )
                        except Exception as exc:
                            logger.error(
                                "Failed to register discovered class '%s' in '%s': %s",
                                obj.__name__,
                                filename,
                                exc,
                            )
            except Exception as e:
                logger.error("Failed to load plugin module '%s': %s", module_name, e)

    def shutdown_all(self) -> None:
        """Unregisters and cleanly shuts down all loaded plugins."""
        with self._lock:
            plugin_names = list(self._plugins.keys())
        for name in plugin_names:
            self.unregister_plugin(name)
        logger.info("All plugins shut down and cleared.")
