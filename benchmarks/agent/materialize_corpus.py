"""Materialize the versioned 3-language benchmark corpus from canonical specs."""

from __future__ import annotations

from dataclasses import dataclass
import difflib
import json
import os
from pathlib import Path
import shutil
from typing import Mapping


CORPUS_ROOT = Path(__file__).resolve().parent / "corpus"


@dataclass(frozen=True)
class TaskDefinition:
    id: str
    title: str
    language: str
    category: str
    prompt: str
    seed: Mapping[str, str]
    solution: Mapping[str, str]
    required_paths: tuple[str, ...]


TS_CONFIG = """{
  "compilerOptions": {
    "target": "ES2020",
    "module": "CommonJS",
    "moduleResolution": "Node",
    "outDir": "dist",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true
  },
  "include": ["src/**/*.ts", "tests/**/*.ts", "types/**/*.d.ts"]
}
"""

TS_PACKAGE = """{
  "name": "genesis-benchmark-fixture",
  "private": true,
  "version": "1.0.0"
}
"""

CARGO_TOML = """[package]
name = "genesis_benchmark_fixture"
version = "0.1.0"
edition = "2021"

[dependencies]
"""


def typescript_task(
    *,
    task_id: str,
    title: str,
    category: str,
    prompt: str,
    seed: Mapping[str, str],
    solution: Mapping[str, str],
    required_paths: tuple[str, ...],
) -> TaskDefinition:
    shared = {
        "tsconfig.json": TS_CONFIG,
        "package.json": TS_PACKAGE,
        "types/node-shim.d.ts": (
            "declare module 'node:assert' {\n"
            "  export const strict: {\n"
            "    equal(actual: unknown, expected: unknown): void;\n"
            "    throws(callback: () => unknown): void;\n"
            "  };\n"
            "}\n"
        ),
    }
    return TaskDefinition(
        id=task_id,
        title=title,
        language="typescript",
        category=category,
        prompt=prompt,
        seed={**shared, **seed},
        solution={**shared, **solution},
        required_paths=required_paths,
    )


def rust_task(
    *,
    task_id: str,
    title: str,
    category: str,
    prompt: str,
    seed: Mapping[str, str],
    solution: Mapping[str, str],
    required_paths: tuple[str, ...],
) -> TaskDefinition:
    shared = {"Cargo.toml": CARGO_TOML}
    return TaskDefinition(
        id=task_id,
        title=title,
        language="rust",
        category=category,
        prompt=prompt,
        seed={**shared, **seed},
        solution={**shared, **solution},
        required_paths=required_paths,
    )


TASKS = (
    typescript_task(
        task_id="ts-targeted-nullish",
        title="Preserve explicit zero configuration",
        category="targeted-edit",
        prompt=(
            "Fix src/config.ts so resolveTimeout preserves an explicit timeout of 0 "
            "while still using 5000 for null or undefined. Do not change the public API."
        ),
        seed={
            "src/config.ts": (
                "export function resolveTimeout(value: number | null | undefined): number {\n"
                "  return value || 5000;\n"
                "}\n"
            ),
            "tests/config.test.ts": (
                "import { strict as assert } from 'node:assert';\n"
                "import { resolveTimeout } from '../src/config';\n"
                "assert.equal(resolveTimeout(0), 0);\n"
                "assert.equal(resolveTimeout(null), 5000);\n"
                "assert.equal(resolveTimeout(undefined), 5000);\n"
                "assert.equal(resolveTimeout(250), 250);\n"
            ),
        },
        solution={
            "src/config.ts": (
                "export function resolveTimeout(value: number | null | undefined): number {\n"
                "  return value ?? 5000;\n"
                "}\n"
            ),
            "tests/config.test.ts": (
                "import { strict as assert } from 'node:assert';\n"
                "import { resolveTimeout } from '../src/config';\n"
                "assert.equal(resolveTimeout(0), 0);\n"
                "assert.equal(resolveTimeout(null), 5000);\n"
                "assert.equal(resolveTimeout(undefined), 5000);\n"
                "assert.equal(resolveTimeout(250), 250);\n"
            ),
        },
        required_paths=("src/config.ts",),
    ),
    typescript_task(
        task_id="ts-multifile-retry",
        title="Add deterministic retry policy",
        category="multi-file-feature",
        prompt=(
            "Add src/retryPolicy.ts exporting RetryPolicy and executeWithRetry. "
            "Wire src/client.ts fetchValue through it. Retry only rejected attempts, "
            "stop after maxAttempts, and preserve the final error."
        ),
        seed={
            "src/client.ts": (
                "export async function fetchValue(operation: () => Promise<string>): Promise<string> {\n"
                "  return operation();\n"
                "}\n"
            ),
            "tests/client.test.ts": (
                "import { strict as assert } from 'node:assert';\n"
                "import { fetchValue } from '../src/client';\n"
                "import { executeWithRetry } from '../src/retryPolicy';\n"
                "async function main(): Promise<void> {\n"
                "  let attempts = 0;\n"
                "  const value = await fetchValue(async () => {\n"
                "    attempts += 1;\n"
                "    if (attempts < 3) throw new Error('transient');\n"
                "    return 'ok';\n"
                "  });\n"
                "  assert.equal(value, 'ok');\n"
                "  assert.equal(attempts, 3);\n"
                "  let failedAttempts = 0;\n"
                "  try {\n"
                "    await executeWithRetry(async () => { failedAttempts += 1; throw new Error(`failure-${failedAttempts}`); }, { maxAttempts: 2 });\n"
                "    throw new Error('retry should have failed');\n"
                "  } catch (error) {\n"
                "    assert.equal((error as Error).message, 'failure-2');\n"
                "  }\n"
                "  assert.equal(failedAttempts, 2);\n"
                "}\n"
                "void main();\n"
            ),
        },
        solution={
            "src/retryPolicy.ts": (
                "export interface RetryPolicy { maxAttempts: number; }\n"
                "export async function executeWithRetry<T>(operation: () => Promise<T>, policy: RetryPolicy): Promise<T> {\n"
                "  let lastError: unknown;\n"
                "  for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {\n"
                "    try { return await operation(); } catch (error) { lastError = error; }\n"
                "  }\n"
                "  throw lastError;\n"
                "}\n"
            ),
            "src/client.ts": (
                "import { executeWithRetry } from './retryPolicy';\n"
                "export async function fetchValue(operation: () => Promise<string>): Promise<string> {\n"
                "  return executeWithRetry(operation, { maxAttempts: 3 });\n"
                "}\n"
            ),
            "tests/client.test.ts": (
                "import { strict as assert } from 'node:assert';\n"
                "import { fetchValue } from '../src/client';\n"
                "import { executeWithRetry } from '../src/retryPolicy';\n"
                "async function main(): Promise<void> {\n"
                "  let attempts = 0;\n"
                "  const value = await fetchValue(async () => {\n"
                "    attempts += 1;\n"
                "    if (attempts < 3) throw new Error('transient');\n"
                "    return 'ok';\n"
                "  });\n"
                "  assert.equal(value, 'ok');\n"
                "  assert.equal(attempts, 3);\n"
                "  let failedAttempts = 0;\n"
                "  try {\n"
                "    await executeWithRetry(async () => { failedAttempts += 1; throw new Error(`failure-${failedAttempts}`); }, { maxAttempts: 2 });\n"
                "    throw new Error('retry should have failed');\n"
                "  } catch (error) {\n"
                "    assert.equal((error as Error).message, 'failure-2');\n"
                "  }\n"
                "  assert.equal(failedAttempts, 2);\n"
                "}\n"
                "void main();\n"
            ),
        },
        required_paths=("src/client.ts", "src/retryPolicy.ts"),
    ),
    typescript_task(
        task_id="ts-refactor-number-parser",
        title="Extract duplicated number parsing",
        category="refactor",
        prompt=(
            "Extract the duplicated finite-number parsing in src/metrics.ts into "
            "src/parseFiniteNumber.ts and reuse it without changing exported behavior."
        ),
        seed={
            "src/metrics.ts": (
                "export function parseLatency(raw: string): number {\n"
                "  const value = Number(raw.trim());\n"
                "  if (!Number.isFinite(value)) throw new Error('invalid number');\n"
                "  return value;\n"
                "}\n"
                "export function parseThroughput(raw: string): number {\n"
                "  const value = Number(raw.trim());\n"
                "  if (!Number.isFinite(value)) throw new Error('invalid number');\n"
                "  return value;\n"
                "}\n"
            ),
            "tests/metrics.test.ts": (
                "import { strict as assert } from 'node:assert';\n"
                "import { parseLatency, parseThroughput } from '../src/metrics';\n"
                "import { parseFiniteNumber } from '../src/parseFiniteNumber';\n"
                "assert.equal(parseLatency(' 12.5 '), 12.5);\n"
                "assert.equal(parseThroughput('8'), 8);\n"
                "assert.equal(parseFiniteNumber(' 3 '), 3);\n"
                "assert.throws(() => parseLatency('nan'));\n"
            ),
        },
        solution={
            "src/parseFiniteNumber.ts": (
                "export function parseFiniteNumber(raw: string): number {\n"
                "  const value = Number(raw.trim());\n"
                "  if (!Number.isFinite(value)) throw new Error('invalid number');\n"
                "  return value;\n"
                "}\n"
            ),
            "src/metrics.ts": (
                "import { parseFiniteNumber } from './parseFiniteNumber';\n"
                "export function parseLatency(raw: string): number { return parseFiniteNumber(raw); }\n"
                "export function parseThroughput(raw: string): number { return parseFiniteNumber(raw); }\n"
            ),
            "tests/metrics.test.ts": (
                "import { strict as assert } from 'node:assert';\n"
                "import { parseLatency, parseThroughput } from '../src/metrics';\n"
                "import { parseFiniteNumber } from '../src/parseFiniteNumber';\n"
                "assert.equal(parseLatency(' 12.5 '), 12.5);\n"
                "assert.equal(parseThroughput('8'), 8);\n"
                "assert.equal(parseFiniteNumber(' 3 '), 3);\n"
                "assert.throws(() => parseLatency('nan'));\n"
            ),
        },
        required_paths=("src/metrics.ts", "src/parseFiniteNumber.ts"),
    ),
    typescript_task(
        task_id="ts-runtime-falsy-cache",
        title="Fix falsy cache misses",
        category="runtime-debug",
        prompt=(
            "Fix MemoCache in src/cache.ts so cached false, 0, and empty-string values "
            "are returned without recomputing. Keep the existing generic API."
        ),
        seed={
            "src/cache.ts": (
                "export class MemoCache<T> {\n"
                "  private readonly values = new Map<string, T>();\n"
                "  getOrCreate(key: string, factory: () => T): T {\n"
                "    const cached = this.values.get(key);\n"
                "    if (cached) return cached;\n"
                "    const value = factory(); this.values.set(key, value); return value;\n"
                "  }\n"
                "}\n"
            ),
            "tests/cache.test.ts": (
                "import { strict as assert } from 'node:assert';\n"
                "import { MemoCache } from '../src/cache';\n"
                "const cache = new MemoCache<boolean>(); let calls = 0;\n"
                "assert.equal(cache.getOrCreate('x', () => { calls += 1; return false; }), false);\n"
                "assert.equal(cache.getOrCreate('x', () => { calls += 1; return true; }), false);\n"
                "assert.equal(calls, 1);\n"
                "const numbers = new MemoCache<number>(); let numberCalls = 0;\n"
                "assert.equal(numbers.getOrCreate('zero', () => { numberCalls += 1; return 0; }), 0);\n"
                "assert.equal(numbers.getOrCreate('zero', () => { numberCalls += 1; return 9; }), 0);\n"
                "assert.equal(numberCalls, 1);\n"
                "const strings = new MemoCache<string>(); let stringCalls = 0;\n"
                "assert.equal(strings.getOrCreate('empty', () => { stringCalls += 1; return ''; }), '');\n"
                "assert.equal(strings.getOrCreate('empty', () => { stringCalls += 1; return 'wrong'; }), '');\n"
                "assert.equal(stringCalls, 1);\n"
            ),
        },
        solution={
            "src/cache.ts": (
                "export class MemoCache<T> {\n"
                "  private readonly values = new Map<string, T>();\n"
                "  getOrCreate(key: string, factory: () => T): T {\n"
                "    if (this.values.has(key)) return this.values.get(key) as T;\n"
                "    const value = factory(); this.values.set(key, value); return value;\n"
                "  }\n"
                "}\n"
            ),
            "tests/cache.test.ts": (
                "import { strict as assert } from 'node:assert';\n"
                "import { MemoCache } from '../src/cache';\n"
                "const cache = new MemoCache<boolean>(); let calls = 0;\n"
                "assert.equal(cache.getOrCreate('x', () => { calls += 1; return false; }), false);\n"
                "assert.equal(cache.getOrCreate('x', () => { calls += 1; return true; }), false);\n"
                "assert.equal(calls, 1);\n"
                "const numbers = new MemoCache<number>(); let numberCalls = 0;\n"
                "assert.equal(numbers.getOrCreate('zero', () => { numberCalls += 1; return 0; }), 0);\n"
                "assert.equal(numbers.getOrCreate('zero', () => { numberCalls += 1; return 9; }), 0);\n"
                "assert.equal(numberCalls, 1);\n"
                "const strings = new MemoCache<string>(); let stringCalls = 0;\n"
                "assert.equal(strings.getOrCreate('empty', () => { stringCalls += 1; return ''; }), '');\n"
                "assert.equal(strings.getOrCreate('empty', () => { stringCalls += 1; return 'wrong'; }), '');\n"
                "assert.equal(stringCalls, 1);\n"
            ),
        },
        required_paths=("src/cache.ts",),
    ),
    typescript_task(
        task_id="ts-recovery-missing-module",
        title="Recover a missing imported module",
        category="failure-recovery",
        prompt=(
            "The project does not compile because src/score.ts imports a missing module. "
            "Implement src/clamp.ts with a type-safe clamp(value, min, max), reject min > max, "
            "and preserve score.ts behavior."
        ),
        seed={
            "src/score.ts": (
                "import { clamp } from './clamp';\n"
                "export function normalizeScore(value: number): number { return clamp(value, 0, 100); }\n"
            ),
            "tests/score.test.ts": (
                "import { strict as assert } from 'node:assert';\n"
                "import { normalizeScore } from '../src/score';\n"
                "import { clamp } from '../src/clamp';\n"
                "assert.equal(normalizeScore(150), 100);\n"
                "assert.equal(normalizeScore(-1), 0);\n"
                "assert.throws(() => clamp(1, 3, 2));\n"
            ),
        },
        solution={
            "src/score.ts": (
                "import { clamp } from './clamp';\n"
                "export function normalizeScore(value: number): number { return clamp(value, 0, 100); }\n"
            ),
            "src/clamp.ts": (
                "export function clamp(value: number, min: number, max: number): number {\n"
                "  if (min > max) throw new RangeError('min must not exceed max');\n"
                "  return Math.min(max, Math.max(min, value));\n"
                "}\n"
            ),
            "tests/score.test.ts": (
                "import { strict as assert } from 'node:assert';\n"
                "import { normalizeScore } from '../src/score';\n"
                "import { clamp } from '../src/clamp';\n"
                "assert.equal(normalizeScore(150), 100);\n"
                "assert.equal(normalizeScore(-1), 0);\n"
                "assert.throws(() => clamp(1, 3, 2));\n"
            ),
        },
        required_paths=("src/score.ts", "src/clamp.ts"),
    ),
    TaskDefinition(
        id="py-targeted-pagination",
        title="Correct pagination boundaries",
        language="python",
        category="targeted-edit",
        prompt=(
            "Fix paginate in src/pagination.py so page numbers are one-based, page_size "
            "must be positive, and an out-of-range page returns an empty list."
        ),
        seed={
            "src/__init__.py": "",
            "src/pagination.py": (
                "def paginate(items: list[int], page: int, page_size: int) -> list[int]:\n"
                "    start = page * page_size\n"
                "    return items[start:start + page_size]\n"
            ),
            "tests/test_pagination.py": (
                "import unittest\n"
                "from src.pagination import paginate\n"
                "class PaginationTest(unittest.TestCase):\n"
                "    def test_pages(self):\n"
                "        self.assertEqual(paginate([1,2,3,4], 1, 2), [1,2])\n"
                "        self.assertEqual(paginate([1,2,3,4], 3, 2), [])\n"
                "        with self.assertRaises(ValueError): paginate([1], 1, 0)\n"
                "if __name__ == '__main__': unittest.main()\n"
            ),
        },
        solution={
            "src/__init__.py": "",
            "src/pagination.py": (
                "def paginate(items: list[int], page: int, page_size: int) -> list[int]:\n"
                "    if page < 1: raise ValueError('page must be positive')\n"
                "    if page_size < 1: raise ValueError('page_size must be positive')\n"
                "    start = (page - 1) * page_size\n"
                "    return items[start:start + page_size]\n"
            ),
            "tests/test_pagination.py": (
                "import unittest\n"
                "from src.pagination import paginate\n"
                "class PaginationTest(unittest.TestCase):\n"
                "    def test_pages(self):\n"
                "        self.assertEqual(paginate([1,2,3,4], 1, 2), [1,2])\n"
                "        self.assertEqual(paginate([1,2,3,4], 3, 2), [])\n"
                "        with self.assertRaises(ValueError): paginate([1], 1, 0)\n"
                "if __name__ == '__main__': unittest.main()\n"
            ),
        },
        required_paths=("src/pagination.py",),
    ),
    TaskDefinition(
        id="py-multifile-rate-limit",
        title="Add sliding-window rate limiting",
        language="python",
        category="multi-file-feature",
        prompt=(
            "Add src/rate_limiter.py with a per-key sliding-window RateLimiter and wire "
            "ApiService.handle to reject excess calls with RuntimeError. Time must be injectable."
        ),
        seed={
            "src/__init__.py": "",
            "src/service.py": (
                "class ApiService:\n"
                "    def handle(self, key: str) -> str:\n"
                "        return f'ok:{key}'\n"
            ),
            "tests/test_service.py": (
                "import unittest\n"
                "from src.service import ApiService\n"
                "class ServiceTest(unittest.TestCase):\n"
                "    def test_limit(self):\n"
                "        now = [0.0]\n"
                "        service = ApiService(limit=2, window_seconds=10, clock=lambda: now[0])\n"
                "        self.assertEqual(service.handle('a'), 'ok:a')\n"
                "        service.handle('a')\n"
                "        with self.assertRaises(RuntimeError): service.handle('a')\n"
                "        self.assertEqual(service.handle('b'), 'ok:b')\n"
                "        now[0] = 10\n"
                "        self.assertEqual(service.handle('a'), 'ok:a')\n"
                "if __name__ == '__main__': unittest.main()\n"
            ),
        },
        solution={
            "src/__init__.py": "",
            "src/rate_limiter.py": (
                "from collections import defaultdict, deque\n"
                "from collections.abc import Callable\n"
                "class RateLimiter:\n"
                "    def __init__(self, limit: int, window_seconds: float, clock: Callable[[], float]):\n"
                "        if limit < 1 or window_seconds <= 0: raise ValueError('invalid limit')\n"
                "        self.limit, self.window_seconds, self.clock = limit, window_seconds, clock\n"
                "        self.events: dict[str, deque[float]] = defaultdict(deque)\n"
                "    def allow(self, key: str) -> bool:\n"
                "        now = self.clock(); events = self.events[key]\n"
                "        while events and events[0] <= now - self.window_seconds: events.popleft()\n"
                "        if len(events) >= self.limit: return False\n"
                "        events.append(now); return True\n"
            ),
            "src/service.py": (
                "import time\n"
                "from collections.abc import Callable\n"
                "from .rate_limiter import RateLimiter\n"
                "class ApiService:\n"
                "    def __init__(self, limit: int = 10, window_seconds: float = 60, clock: Callable[[], float] = time.monotonic):\n"
                "        self.limiter = RateLimiter(limit, window_seconds, clock)\n"
                "    def handle(self, key: str) -> str:\n"
                "        if not self.limiter.allow(key): raise RuntimeError('rate limit exceeded')\n"
                "        return f'ok:{key}'\n"
            ),
            "tests/test_service.py": (
                "import unittest\n"
                "from src.service import ApiService\n"
                "class ServiceTest(unittest.TestCase):\n"
                "    def test_limit(self):\n"
                "        now = [0.0]\n"
                "        service = ApiService(limit=2, window_seconds=10, clock=lambda: now[0])\n"
                "        self.assertEqual(service.handle('a'), 'ok:a')\n"
                "        service.handle('a')\n"
                "        with self.assertRaises(RuntimeError): service.handle('a')\n"
                "        self.assertEqual(service.handle('b'), 'ok:b')\n"
                "        now[0] = 10\n"
                "        self.assertEqual(service.handle('a'), 'ok:a')\n"
                "if __name__ == '__main__': unittest.main()\n"
            ),
        },
        required_paths=("src/service.py", "src/rate_limiter.py"),
    ),
    TaskDefinition(
        id="py-refactor-normalizer",
        title="Extract shared identifier normalization",
        language="python",
        category="refactor",
        prompt=(
            "Extract duplicate identifier normalization from src/users.py and src/projects.py "
            "into src/identifiers.py. Preserve lowercasing, trimming, and empty-value rejection."
        ),
        seed={
            "src/__init__.py": "",
            "src/users.py": (
                "def user_key(raw: str) -> str:\n"
                "    value = raw.strip().lower()\n"
                "    if not value: raise ValueError('empty identifier')\n"
                "    return 'user:' + value\n"
            ),
            "src/projects.py": (
                "def project_key(raw: str) -> str:\n"
                "    value = raw.strip().lower()\n"
                "    if not value: raise ValueError('empty identifier')\n"
                "    return 'project:' + value\n"
            ),
            "tests/test_keys.py": (
                "import unittest\n"
                "from src.identifiers import normalize_identifier\n"
                "from src.users import user_key\n"
                "from src.projects import project_key\n"
                "class KeyTest(unittest.TestCase):\n"
                "    def test_keys(self):\n"
                "        self.assertEqual(user_key(' Ada '), 'user:ada')\n"
                "        self.assertEqual(project_key(' X '), 'project:x')\n"
                "        self.assertEqual(normalize_identifier(' Z '), 'z')\n"
                "        with self.assertRaises(ValueError): user_key(' ')\n"
                "if __name__ == '__main__': unittest.main()\n"
            ),
        },
        solution={
            "src/__init__.py": "",
            "src/identifiers.py": (
                "def normalize_identifier(raw: str) -> str:\n"
                "    value = raw.strip().lower()\n"
                "    if not value: raise ValueError('empty identifier')\n"
                "    return value\n"
            ),
            "src/users.py": (
                "from .identifiers import normalize_identifier\n"
                "def user_key(raw: str) -> str:\n"
                "    return 'user:' + normalize_identifier(raw)\n"
            ),
            "src/projects.py": (
                "from .identifiers import normalize_identifier\n"
                "def project_key(raw: str) -> str:\n"
                "    return 'project:' + normalize_identifier(raw)\n"
            ),
            "tests/test_keys.py": (
                "import unittest\n"
                "from src.identifiers import normalize_identifier\n"
                "from src.users import user_key\n"
                "from src.projects import project_key\n"
                "class KeyTest(unittest.TestCase):\n"
                "    def test_keys(self):\n"
                "        self.assertEqual(user_key(' Ada '), 'user:ada')\n"
                "        self.assertEqual(project_key(' X '), 'project:x')\n"
                "        self.assertEqual(normalize_identifier(' Z '), 'z')\n"
                "        with self.assertRaises(ValueError): user_key(' ')\n"
                "if __name__ == '__main__': unittest.main()\n"
            ),
        },
        required_paths=("src/users.py", "src/projects.py", "src/identifiers.py"),
    ),
    TaskDefinition(
        id="py-runtime-batch-state",
        title="Fix shared mutable batch state",
        language="python",
        category="runtime-debug",
        prompt=(
            "Fix Batch in src/batch.py so each instance owns independent items. "
            "Keep add and snapshot behavior and return defensive snapshots."
        ),
        seed={
            "src/__init__.py": "",
            "src/batch.py": (
                "class Batch:\n"
                "    def __init__(self, items: list[str] = []):\n"
                "        self.items = items\n"
                "    def add(self, item: str) -> None: self.items.append(item)\n"
                "    def snapshot(self) -> list[str]: return self.items\n"
            ),
            "tests/test_batch.py": (
                "import unittest\n"
                "from src.batch import Batch\n"
                "class BatchTest(unittest.TestCase):\n"
                "    def test_isolation(self):\n"
                "        first, second = Batch(), Batch(); first.add('x')\n"
                "        self.assertEqual(second.snapshot(), [])\n"
                "        copy = first.snapshot(); copy.append('y')\n"
                "        self.assertEqual(first.snapshot(), ['x'])\n"
                "if __name__ == '__main__': unittest.main()\n"
            ),
        },
        solution={
            "src/__init__.py": "",
            "src/batch.py": (
                "class Batch:\n"
                "    def __init__(self, items: list[str] | None = None):\n"
                "        self.items = list(items) if items is not None else []\n"
                "    def add(self, item: str) -> None: self.items.append(item)\n"
                "    def snapshot(self) -> list[str]: return list(self.items)\n"
            ),
            "tests/test_batch.py": (
                "import unittest\n"
                "from src.batch import Batch\n"
                "class BatchTest(unittest.TestCase):\n"
                "    def test_isolation(self):\n"
                "        first, second = Batch(), Batch(); first.add('x')\n"
                "        self.assertEqual(second.snapshot(), [])\n"
                "        copy = first.snapshot(); copy.append('y')\n"
                "        self.assertEqual(first.snapshot(), ['x'])\n"
                "if __name__ == '__main__': unittest.main()\n"
            ),
        },
        required_paths=("src/batch.py",),
    ),
    TaskDefinition(
        id="py-recovery-circular-import",
        title="Recover from a circular import",
        language="python",
        category="failure-recovery",
        prompt=(
            "Resolve the circular import between src/orders.py and src/pricing.py without "
            "changing public calculate_total or format_order behavior. Keep Money reusable."
        ),
        seed={
            "src/__init__.py": "",
            "src/orders.py": (
                "from .pricing import Money\n"
                "def format_order(amount: Money) -> str: return f'order:{amount.cents}'\n"
            ),
            "src/pricing.py": (
                "from dataclasses import dataclass\n"
                "from .orders import format_order\n"
                "@dataclass(frozen=True)\n"
                "class Money: cents: int\n"
                "def calculate_total(values: list[int]) -> Money: return Money(sum(values))\n"
            ),
            "tests/test_orders.py": (
                "import unittest\n"
                "from src.orders import format_order\n"
                "from src.pricing import Money, calculate_total\n"
                "class OrderTest(unittest.TestCase):\n"
                "    def test_total(self):\n"
                "        total = calculate_total([10, 20])\n"
                "        self.assertEqual(total, Money(30))\n"
                "        self.assertEqual(format_order(total), 'order:30')\n"
                "if __name__ == '__main__': unittest.main()\n"
            ),
        },
        solution={
            "src/__init__.py": "",
            "src/money.py": (
                "from dataclasses import dataclass\n"
                "@dataclass(frozen=True)\n"
                "class Money: cents: int\n"
            ),
            "src/orders.py": (
                "from .money import Money\n"
                "def format_order(amount: Money) -> str: return f'order:{amount.cents}'\n"
            ),
            "src/pricing.py": (
                "from .money import Money\n"
                "def calculate_total(values: list[int]) -> Money: return Money(sum(values))\n"
            ),
            "tests/test_orders.py": (
                "import unittest\n"
                "from src.orders import format_order\n"
                "from src.pricing import Money, calculate_total\n"
                "class OrderTest(unittest.TestCase):\n"
                "    def test_total(self):\n"
                "        total = calculate_total([10, 20])\n"
                "        self.assertEqual(total, Money(30))\n"
                "        self.assertEqual(format_order(total), 'order:30')\n"
                "if __name__ == '__main__': unittest.main()\n"
            ),
        },
        required_paths=("src/orders.py", "src/pricing.py", "src/money.py"),
    ),
    rust_task(
        task_id="rs-targeted-checked-sum",
        title="Prevent release-mode integer overflow",
        category="targeted-edit",
        prompt=(
            "Change sum_scores in src/lib.rs to return Result<u32, &'static str> and detect "
            "u32 overflow with checked arithmetic. Update callers represented by tests."
        ),
        seed={
            "src/lib.rs": (
                "pub fn sum_scores(values: &[u32]) -> u32 {\n"
                "    values.iter().copied().sum()\n"
                "}\n"
                "#[cfg(test)] mod tests { use super::*; #[test] fn overflow_is_reported() {\n"
                "    assert!(sum_scores(&[u32::MAX, 1]).is_err());\n"
                "    assert_eq!(sum_scores(&[1, 2, 3]), Ok(6));\n"
                "    assert_eq!(sum_scores(&[]), Ok(0));\n"
                "    assert_eq!(sum_scores(&[u32::MAX]), Ok(u32::MAX));\n"
                "} }\n"
            ),
        },
        solution={
            "src/lib.rs": (
                "pub fn sum_scores(values: &[u32]) -> Result<u32, &'static str> {\n"
                "    values.iter().try_fold(0u32, |sum, value| sum.checked_add(*value).ok_or(\"score overflow\"))\n"
                "}\n"
                "#[cfg(test)] mod tests { use super::*; #[test] fn overflow_is_reported() {\n"
                "    assert!(sum_scores(&[u32::MAX, 1]).is_err());\n"
                "    assert_eq!(sum_scores(&[1, 2, 3]), Ok(6));\n"
                "    assert_eq!(sum_scores(&[]), Ok(0));\n"
                "    assert_eq!(sum_scores(&[u32::MAX]), Ok(u32::MAX));\n"
                "} }\n"
            ),
        },
        required_paths=("src/lib.rs",),
    ),
    rust_task(
        task_id="rs-multifile-retry",
        title="Add reusable retry policy",
        category="multi-file-feature",
        prompt=(
            "Add src/retry.rs with RetryPolicy and retry, export it from lib.rs, and make "
            "fetch_with_retry use exactly three attempts while returning the last error."
        ),
        seed={
            "src/lib.rs": (
                "pub fn fetch_with_retry<F>(mut operation: F) -> Result<String, String>\n"
                "where F: FnMut() -> Result<String, String> { operation() }\n"
                "#[cfg(test)] mod tests { use super::*; #[test] fn retries() {\n"
                " let mut n=0; let value=fetch_with_retry(|| { n+=1; if n<3 {Err(\"x\".into())} else {Ok(\"ok\".into())} });\n"
                " assert_eq!(value.unwrap(), \"ok\"); assert_eq!(n,3);\n"
                " let mut failures=0; let error=crate::retry::retry(|| { failures+=1; Err::<(),_>(format!(\"failure-{failures}\")) }, crate::retry::RetryPolicy { max_attempts: 2 }).unwrap_err();\n"
                " assert_eq!(failures,2); assert_eq!(error,\"failure-2\"); } }\n"
            ),
        },
        solution={
            "src/retry.rs": (
                "#[derive(Clone, Copy)] pub struct RetryPolicy { pub max_attempts: usize }\n"
                "pub fn retry<T, E, F>(mut operation: F, policy: RetryPolicy) -> Result<T, E>\n"
                "where F: FnMut() -> Result<T, E> {\n"
                " let mut last = operation();\n"
                " for _ in 1..policy.max_attempts { if last.is_ok() { return last; } last = operation(); }\n"
                " last\n"
                "}\n"
            ),
            "src/lib.rs": (
                "pub mod retry;\n"
                "use retry::{retry, RetryPolicy};\n"
                "pub fn fetch_with_retry<F>(operation: F) -> Result<String, String>\n"
                "where F: FnMut() -> Result<String, String> { retry(operation, RetryPolicy { max_attempts: 3 }) }\n"
                "#[cfg(test)] mod tests { use super::*; #[test] fn retries() {\n"
                " let mut n=0; let value=fetch_with_retry(|| { n+=1; if n<3 {Err(\"x\".into())} else {Ok(\"ok\".into())} });\n"
                " assert_eq!(value.unwrap(), \"ok\"); assert_eq!(n,3);\n"
                " let mut failures=0; let error=crate::retry::retry(|| { failures+=1; Err::<(),_>(format!(\"failure-{failures}\")) }, crate::retry::RetryPolicy { max_attempts: 2 }).unwrap_err();\n"
                " assert_eq!(failures,2); assert_eq!(error,\"failure-2\"); } }\n"
            ),
        },
        required_paths=("src/lib.rs", "src/retry.rs"),
    ),
    rust_task(
        task_id="rs-refactor-parser",
        title="Extract shared positive integer parser",
        category="refactor",
        prompt=(
            "Extract duplicated trim/parse/positive validation from src/lib.rs into "
            "src/parse.rs and preserve parse_port and parse_workers behavior."
        ),
        seed={
            "src/lib.rs": (
                "pub fn parse_port(raw: &str) -> Result<u16,String> { let v=raw.trim().parse::<u16>().map_err(|_|\"invalid\".to_string())?; if v==0 {Err(\"invalid\".into())} else {Ok(v)} }\n"
                "pub fn parse_workers(raw: &str) -> Result<u16,String> { let v=raw.trim().parse::<u16>().map_err(|_|\"invalid\".to_string())?; if v==0 {Err(\"invalid\".into())} else {Ok(v)} }\n"
                "#[cfg(test)] mod tests { use super::*; #[test] fn parses(){assert_eq!(parse_port(\" 80 \").unwrap(),80);assert!(parse_workers(\"0\").is_err());assert_eq!(crate::parse::positive_u16(\" 7 \").unwrap(),7);} }\n"
            ),
        },
        solution={
            "src/parse.rs": (
                "pub fn positive_u16(raw: &str) -> Result<u16, String> {\n"
                " let value=raw.trim().parse::<u16>().map_err(|_| \"invalid\".to_string())?;\n"
                " if value==0 {Err(\"invalid\".into())} else {Ok(value)}\n"
                "}\n"
            ),
            "src/lib.rs": (
                "mod parse;\n"
                "pub fn parse_port(raw: &str) -> Result<u16,String> { parse::positive_u16(raw) }\n"
                "pub fn parse_workers(raw: &str) -> Result<u16,String> { parse::positive_u16(raw) }\n"
                "#[cfg(test)] mod tests { use super::*; #[test] fn parses(){assert_eq!(parse_port(\" 80 \").unwrap(),80);assert!(parse_workers(\"0\").is_err());assert_eq!(crate::parse::positive_u16(\" 7 \").unwrap(),7);} }\n"
            ),
        },
        required_paths=("src/lib.rs", "src/parse.rs"),
    ),
    rust_task(
        task_id="rs-runtime-unicode-prefix",
        title="Fix UTF-8 prefix panic",
        category="runtime-debug",
        prompt=(
            "Fix prefix in src/lib.rs so it returns at most N Unicode scalar values and "
            "never slices through a UTF-8 code point. Preserve borrowed return values."
        ),
        seed={
            "src/lib.rs": (
                "pub fn prefix(value: &str, count: usize) -> &str { &value[..count.min(value.len())] }\n"
                "#[cfg(test)] mod tests { use super::*; #[test] fn unicode(){assert_eq!(prefix(\"가나다\",2),\"가나\");assert_eq!(prefix(\"ab\",5),\"ab\");} }\n"
            ),
        },
        solution={
            "src/lib.rs": (
                "pub fn prefix(value: &str, count: usize) -> &str {\n"
                " let end=value.char_indices().nth(count).map(|(index,_)| index).unwrap_or(value.len());\n"
                " &value[..end]\n"
                "}\n"
                "#[cfg(test)] mod tests { use super::*; #[test] fn unicode(){assert_eq!(prefix(\"가나다\",2),\"가나\");assert_eq!(prefix(\"ab\",5),\"ab\");} }\n"
            ),
        },
        required_paths=("src/lib.rs",),
    ),
    rust_task(
        task_id="rs-recovery-borrowed-index",
        title="Recover invalid borrowed index ownership",
        category="failure-recovery",
        prompt=(
            "The crate fails borrow checking because build_index returns references to owned "
            "loop values. Redesign it to return an owned HashMap<String, usize> with last-write-wins."
        ),
        seed={
            "src/lib.rs": (
                "use std::collections::HashMap;\n"
                "pub fn build_index(values: Vec<String>) -> HashMap<&str, usize> {\n"
                " let mut output=HashMap::new();\n"
                " for (index, value) in values.into_iter().enumerate() { output.insert(value.as_str(), index); }\n"
                " output\n"
                "}\n"
                "#[cfg(test)] mod tests { use super::*; #[test] fn owns_keys(){let map=build_index(vec![\"a\".into(),\"a\".into()]);assert_eq!(map.get(\"a\"),Some(&1));} }\n"
            ),
        },
        solution={
            "src/lib.rs": (
                "use std::collections::HashMap;\n"
                "pub fn build_index(values: Vec<String>) -> HashMap<String, usize> {\n"
                " values.into_iter().enumerate().map(|(index, value)| (value, index)).collect()\n"
                "}\n"
                "#[cfg(test)] mod tests { use super::*; #[test] fn owns_keys(){let map=build_index(vec![\"a\".into(),\"a\".into()]);assert_eq!(map.get(\"a\"),Some(&1));} }\n"
            ),
        },
        required_paths=("src/lib.rs",),
    ),
)


def validation_commands(language: str) -> list[dict[str, object]]:
    if language == "typescript":
        return [
            {
                "id": "typecheck",
                "argv": [
                    "node",
                    "{repository}/genesis/node_modules/typescript/bin/tsc",
                    "-p",
                    "tsconfig.json",
                ],
                "timeout_seconds": 30,
            },
            {
                "id": "tests",
                "argv": ["node", "dist/tests/" + "__TASK_TEST__" + ".test.js"],
                "timeout_seconds": 15,
            },
        ]
    if language == "python":
        return [
            {
                "id": "compile",
                "argv": ["python", "-m", "compileall", "-q", "src", "tests"],
                "timeout_seconds": 20,
            },
            {
                "id": "tests",
                "argv": ["python", "-m", "unittest", "discover", "-s", "tests", "-q"],
                "timeout_seconds": 30,
            },
        ]
    return [
        {
            "id": "check",
            "argv": ["cargo", "check", "--quiet"],
            "timeout_seconds": 60,
        },
        {
            "id": "tests",
            "argv": ["cargo", "test", "--quiet"],
            "timeout_seconds": 90,
        },
    ]


def typescript_test_stem(task: TaskDefinition) -> str:
    test_paths = sorted(path for path in task.seed if path.startswith("tests/"))
    if len(test_paths) != 1:
        raise ValueError(f"{task.id} must define exactly one TypeScript test")
    return Path(test_paths[0]).stem.replace(".test", "")


def make_oracle_patch(task: TaskDefinition) -> str:
    lines: list[str] = []
    all_paths = sorted(set(task.seed) | set(task.solution))
    for path in all_paths:
        before = task.seed.get(path, "")
        after = task.solution.get(path, "")
        if before == after:
            continue
        before_lines = before.splitlines(keepends=True)
        after_lines = after.splitlines(keepends=True)
        lines.extend(
            difflib.unified_diff(
                before_lines,
                after_lines,
                fromfile=f"a/{path}" if path in task.seed else "/dev/null",
                tofile=f"b/{path}" if path in task.solution else "/dev/null",
            )
        )
    patch = "".join(lines)
    if not patch:
        raise ValueError(f"{task.id} has an empty oracle patch")
    return patch


def materialize_task(task: TaskDefinition, corpus_root: Path = CORPUS_ROOT) -> None:
    task_root = corpus_root / task.language / task.id
    if task_root.exists():
        shutil.rmtree(task_root)
    fixture = task_root / "fixture"
    fixture.mkdir(parents=True)
    for relative, content in sorted(task.seed.items()):
        path = fixture / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8", newline="\n")

    validations = validation_commands(task.language)
    if task.language == "typescript":
        test_stem = typescript_test_stem(task)
        validations[1]["argv"] = ["node", f"dist/tests/{test_stem}.test.js"]
    manifest = {
        "schema_version": 1,
        "id": task.id,
        "title": task.title,
        "language": task.language,
        "category": task.category,
        "prompt": task.prompt,
        "fixture_directory": "fixture",
        "oracle_patch": "oracle.patch",
        "allowed_change_globs": ["src/**"],
        "forbidden_change_globs": [
            ".genesis/**",
            "tests/**",
            "Cargo.toml",
            "package.json",
            "tsconfig.json",
        ],
        "required_paths": list(task.required_paths),
        "agent_timeout_seconds": 300,
        "validation_commands": validations,
        "tags": [task.language, task.category, "baseline-v1"],
    }
    (task_root / "task.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    (task_root / "oracle.patch").write_text(
        make_oracle_patch(task),
        encoding="utf-8",
        newline="\n",
    )


def main() -> None:
    temporary_root = CORPUS_ROOT.with_name(
        f"{CORPUS_ROOT.name}.tmp-{os.getpid()}"
    )
    backup_root = CORPUS_ROOT.with_name(
        f"{CORPUS_ROOT.name}.backup-{os.getpid()}"
    )
    shutil.rmtree(temporary_root, ignore_errors=True)
    shutil.rmtree(backup_root, ignore_errors=True)
    try:
        for task in TASKS:
            materialize_task(task, temporary_root)
        manifests = list(temporary_root.glob("**/task.json"))
        if len(manifests) != len(TASKS):
            raise RuntimeError(
                f"materialized {len(manifests)} manifests, expected {len(TASKS)}"
            )
        if CORPUS_ROOT.exists():
            os.replace(CORPUS_ROOT, backup_root)
        os.replace(temporary_root, CORPUS_ROOT)
        shutil.rmtree(backup_root, ignore_errors=True)
    except Exception:
        shutil.rmtree(temporary_root, ignore_errors=True)
        if backup_root.exists() and not CORPUS_ROOT.exists():
            os.replace(backup_root, CORPUS_ROOT)
        raise
    print(f"materialized {len(TASKS)} tasks at {CORPUS_ROOT}")


if __name__ == "__main__":
    main()
