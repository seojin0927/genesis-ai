/**
 * elitePatterns.ts
 * Elite Quality Engine — Domain-Specific Skeleton Pattern Injector
 */

type ElitePatternKey =
  | "react-component"
  | "zustand-store"
  | "raf-loop"
  | "object-pool"
  | "canvas-2d"
  | "three-basic"
  | "react-hook"
  | "types-module"
  | "api-service";

function resolvePatternKey(fileRole: string): ElitePatternKey | null {
  const r = fileRole.toLowerCase().replace(/\\/g, "/");
  if (/\/engine\/objectpool/i.test(r)) return "object-pool";
  if (/\/engine\/simulationloop|raf.*loop|loop\.ts/i.test(r)) return "raf-loop";
  if (/\/engine\//i.test(r)) return "raf-loop";
  if (/store\.ts$/i.test(r)) return "zustand-store";
  if (/hooks?\/use\w+\.ts$/i.test(r) || /use[A-Z]\w+\.ts$/i.test(r)) return "react-hook";
  if (/types\.ts$/i.test(r)) return "types-module";
  if (/\/api\//i.test(r) || /api\.ts$|\.api\.ts$/i.test(r)) return "api-service";
  if (/canvas.*2d|2d.*canvas/i.test(r)) return "canvas-2d";
  if (/three|webgl|scene\.ts|renderer\.ts/i.test(r)) return "three-basic";
  if (/\.(tsx|jsx)$/i.test(r)) return "react-component";
  return null;
}

const PATTERNS: Record<ElitePatternKey, string> = {
  "react-component": `import React, { useState, useCallback } from "react";
import styles from "./{ComponentName}.css";

interface {ComponentName}Props {
  label: string;
  isLoading?: boolean;
  onAction?: (value: string) => void;
}

export function {ComponentName}({ label, isLoading = false, onAction }: {ComponentName}Props) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = useCallback((e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim()) { setError("값을 입력해 주세요."); return; }
    setError(null);
    onAction?.(value);
  }, [value, onAction]);

  if (isLoading) return <div className={styles.loading} aria-busy>로딩 중…</div>;

  return (
    <section className={styles.root} aria-label={label}>
      <h2 className={styles.title}>{label}</h2>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <form onSubmit={handleSubmit}>
        <input className={styles.input} value={value}
          onChange={(e) => setValue(e.target.value)} aria-label="입력" placeholder="여기에 입력…" />
        <button type="submit" className={styles.btn}>확인</button>
      </form>
    </section>
  );
}`,

  "zustand-store": `import { create } from "zustand";
import { immer } from "zustand/middleware/immer";

export interface {Feature}State {
  items: {Feature}Item[];
  isLoading: boolean;
  error: string | null;
  selectedId: string | null;
}

export interface {Feature}Item { id: string; name: string; createdAt: number; }

interface {Feature}Actions {
  setItems: (items: {Feature}Item[]) => void;
  setLoading: (loading: boolean) => void;
  setError: (err: string | null) => void;
  selectItem: (id: string | null) => void;
  addItem: (item: {Feature}Item) => void;
  removeItem: (id: string) => void;
}

type {Feature}Store = {Feature}State & {Feature}Actions;

export const use{Feature}Store = create<{Feature}Store>()(
  immer((set) => ({
    items: [], isLoading: false, error: null, selectedId: null,
    setItems: (items) => set((s) => { s.items = items; }),
    setLoading: (loading) => set((s) => { s.isLoading = loading; }),
    setError: (err) => set((s) => { s.error = err; }),
    selectItem: (id) => set((s) => { s.selectedId = id; }),
    addItem: (item) => set((s) => { s.items.push(item); }),
    removeItem: (id) => set((s) => { s.items = s.items.filter((i) => i.id !== id); }),
  }))
);

export const use{Feature}Items = () => use{Feature}Store((s) => s.items);
export const use{Feature}Loading = () => use{Feature}Store((s) => s.isLoading);
export const use{Feature}Error = () => use{Feature}Store((s) => s.error);
export const use{Feature}Selected = () =>
  use{Feature}Store((s) => s.items.find((i) => i.id === s.selectedId) ?? null);`,

  "raf-loop": `export class SimulationLoop {
  private rafId = 0;
  private running = false;
  private accumulator = 0;
  private lastTime = 0;
  readonly fixedDt: number;

  constructor(
    private readonly onFixedUpdate: (dt: number) => void,
    private readonly onRender: (alpha: number) => void,
    fixedHz = 60
  ) { this.fixedDt = 1000 / fixedHz; }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastTime = performance.now();
    this.rafId = requestAnimationFrame(this.tick);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.accumulator = 0;
  }

  dispose(): void { this.stop(); }

  private readonly tick = (now: number): void => {
    if (!this.running) return;
    const elapsed = Math.min(now - this.lastTime, 100);
    this.lastTime = now;
    this.accumulator += elapsed;
    while (this.accumulator >= this.fixedDt) {
      this.onFixedUpdate(this.fixedDt / 1000);
      this.accumulator -= this.fixedDt;
    }
    this.onRender(this.accumulator / this.fixedDt);
    this.rafId = requestAnimationFrame(this.tick);
  };
}`,

  "object-pool": `export class ObjectPool<T> {
  private readonly pool: T[] = [];
  private readonly maxSize: number;
  private acquired = 0;

  constructor(
    private readonly factory: () => T,
    private readonly reset: (obj: T) => void,
    initialSize = 64,
    maxSize = 1024
  ) {
    this.maxSize = maxSize;
    for (let i = 0; i < initialSize; i++) this.pool.push(factory());
  }

  acquire(): T { this.acquired++; return this.pool.pop() ?? this.factory(); }

  release(obj: T): void {
    if (this.pool.length >= this.maxSize) return;
    this.reset(obj);
    this.pool.push(obj);
    this.acquired--;
  }

  get size(): number { return this.pool.length; }
  get acquiredCount(): number { return this.acquired; }

  dispose(): void { this.pool.length = 0; this.acquired = 0; }
}`,

  "canvas-2d": `export class Canvas2DRenderer {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  private resizeObserver: ResizeObserver;
  private rafId = 0;

  constructor(container: HTMLElement) {
    this.canvas = document.createElement("canvas");
    container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;
    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);
    this.handleResize();
  }

  private handleResize(): void {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.parentElement!.getBoundingClientRect();
    this.canvas.width = rect.width * dpr;
    this.canvas.height = rect.height * dpr;
    this.canvas.style.width = rect.width + "px";
    this.canvas.style.height = rect.height + "px";
    this.ctx.scale(dpr, dpr);
  }

  clear(): void { this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height); }

  startLoop(render: () => void): void {
    const tick = () => { render(); this.rafId = requestAnimationFrame(tick); };
    this.rafId = requestAnimationFrame(tick);
  }

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.canvas.remove();
  }
}`,

  "three-basic": `import * as THREE from "three";

export class ThreeScene {
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  private rafId = 0;
  private resizeObserver: ResizeObserver;

  constructor(container: HTMLElement) {
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    this.camera.position.set(0, 2, 5);
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    container.appendChild(this.renderer.domElement);
    this.resizeObserver = new ResizeObserver(() => this.handleResize(container));
    this.resizeObserver.observe(container);
    this.handleResize(container);
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.5));
    const dir = new THREE.DirectionalLight(0xffffff, 1);
    dir.position.set(5, 10, 7);
    this.scene.add(dir);
  }

  private handleResize(container: HTMLElement): void {
    const { clientWidth: w, clientHeight: h } = container;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  startLoop(onFrame: (dt: number) => void): void {
    let prev = performance.now();
    const tick = (now: number) => {
      onFrame((now - prev) / 1000);
      prev = now;
      this.renderer.render(this.scene, this.camera);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
        else obj.material.dispose();
      }
    });
  }
}`,

  "react-hook": `import { useState, useEffect, useCallback, useRef } from "react";

export function use{Feature}Data<T>(fetcher: () => Promise<T>, deps: React.DependencyList = []) {
  const [data, setData] = useState<T | null>(null);
  const [isLoading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError(null);
    try {
      const result = await fetcher();
      if (!ctrl.signal.aborted) setData(result);
    } catch (err) {
      if (!ctrl.signal.aborted)
        setError(err instanceof Error ? err.message : "Unknown error");
    } finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => { load(); return () => abortRef.current?.abort(); }, [load]);
  return { data, isLoading, error, reload: load };
}`,

  "types-module": `export type ID = string;
export type Timestamp = number;
export type Status = "idle" | "loading" | "success" | "error";

export interface Entity { id: ID; createdAt: Timestamp; updatedAt: Timestamp; }

export interface ApiResponse<T> {
  data: T;
  meta?: { total?: number; page?: number; pageSize?: number; };
}

export interface ApiError { code: string; message: string; details?: Record<string, unknown>; }

export type AsyncState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; data: T }
  | { status: "error"; error: ApiError };

export function isSuccess<T>(s: AsyncState<T>): s is { status: "success"; data: T } { return s.status === "success"; }
export function isError<T>(s: AsyncState<T>): s is { status: "error"; error: ApiError } { return s.status === "error"; }`,

  "api-service": `const BASE_URL = import.meta.env.VITE_API_URL ?? "";

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message); this.name = "ApiError";
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(BASE_URL + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body != null ? JSON.stringify(body) : undefined,
    signal,
  });
  if (!res.ok) {
    let code = "UNKNOWN", message = res.statusText;
    try { const e = await res.json(); code = e.code ?? code; message = e.message ?? message; } catch {}
    throw new ApiError(res.status, code, message);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>("GET", path, undefined, signal),
  post: <T>(path: string, body: unknown, signal?: AbortSignal) => request<T>("POST", path, body, signal),
  put: <T>(path: string, body: unknown, signal?: AbortSignal) => request<T>("PUT", path, body, signal),
  patch: <T>(path: string, body: unknown, signal?: AbortSignal) => request<T>("PATCH", path, body, signal),
  delete: <T>(path: string, signal?: AbortSignal) => request<T>("DELETE", path, undefined, signal),
};`,
};

export function getElitePattern(fileRole: string): string | null {
  const key = resolvePatternKey(fileRole);
  return key ? (PATTERNS[key] ?? null) : null;
}

export function getEliteFileChecklist(fileRole: string): string {
  const key = resolvePatternKey(fileRole);
  if (!key) return "";
  const checklists: Partial<Record<ElitePatternKey, string>> = {
    "react-component": "- Props: typed interface with JSDoc\n- Interaction: real event handlers\n- State: useState/useReducer\n- Loading + error + empty states\n- CSS: companion file imported\n- a11y: aria-label, role, semantic HTML",
    "zustand-store": "- State interface fully typed\n- Immer or spread for immutable updates\n- Selector hooks exported\n- No business logic in store",
    "raf-loop": "- Fixed-timestep logic decoupled from render\n- cancelAnimationFrame called in dispose\n- No allocations inside tick callback",
    "object-pool": "- factory() + reset() to reuse objects\n- maxSize cap\n- dispose() drains pool on scene teardown",
    "three-basic": "- WebGLRenderer created once, resized via ResizeObserver\n- No new THREE.* inside requestAnimationFrame\n- dispose(): renderer + geometries + materials all cleaned up",
    "react-hook": "- AbortController to cancel in-flight requests on unmount\n- isLoading + error state exposed\n- useCallback with stable deps",
    "types-module": "- No runtime logic — pure type definitions\n- Use discriminated unions for status types\n- Export type guards",
    "api-service": "- Typed request function wrapping fetch\n- ApiError class with status + code\n- AbortSignal passed through",
  };
  const list = checklists[key];
  if (!list) return "";
  return `## CURRENT_FILE ELITE CHECKLIST (${key})\nBefore <done>, this file MUST satisfy:\n${list}`;
}
