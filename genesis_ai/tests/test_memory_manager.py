"""Unit tests for the hardware and memory management systems in Genesis AI.

Tests snapshot capture, GC orchestration, memory thresholds pressure checks,
and early alert configurations.
"""

from genesis_ai.engine.memory_manager import MemoryManager, MemoryThresholds


def test_memory_manager_singleton() -> None:
    """Verifies the MemoryManager acts as a singleton."""
    mm1 = MemoryManager()
    mm2 = MemoryManager()
    assert mm1 is mm2


def test_memory_stats_capture() -> None:
    """Tests capturing RAM and system statistics."""
    mm = MemoryManager()
    snapshot = mm.get_memory_stats()
    
    assert snapshot.timestamp > 0
    # Total system RAM should be positive
    assert snapshot.ram.total_gb >= 0.0


def test_pressure_detection() -> None:
    """Tests alert threshold trigger policies."""
    mm = MemoryManager()
    # Configure custom low warn thresholds to force alerts
    mm.thresholds = MemoryThresholds(
        vram_warn_pct=1.0,  # 1% VRAM warning
        ram_warn_pct=1.0,   # 1% RAM warning
    )
    
    alerts = mm.check_memory_pressure()
    # Should trigger warnings on any normal host running tests
    assert len(alerts) > 0
    assert any("WARNING" in a or "CRITICAL" in a for a in alerts)

    # Restore default configurations
    mm.thresholds = MemoryThresholds()


def test_gc_clear_caches() -> None:
    """Orchestrates garbage collection execution checks."""
    mm = MemoryManager()
    freed = mm.optimize()
    assert "gc_collected_objects" in freed
    assert freed["gc_collected_objects"] >= 0
