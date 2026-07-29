/** Single rAF coalesce for stream UI flushes. */

type RafFn = (cb: (time: number) => void) => number;
type CancelRafFn = (id: number) => void;

function getRaf(): { raf: RafFn; cancel: CancelRafFn } {
  if (typeof requestAnimationFrame === "function") {
    return {
      raf: (cb) => requestAnimationFrame(cb),
      cancel: (id) => cancelAnimationFrame(id),
    };
  }
  return {
    raf: (cb) => setTimeout(() => cb(Date.now()), 16) as unknown as number,
    cancel: (id) => clearTimeout(id),
  };
}

export class FrameScheduler {
  private rafId: number | null = null;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private readonly onFlush: () => void;
  private background = false;
  private readonly rafApi = getRaf();

  constructor(onFlush: () => void) {
    this.onFlush = onFlush;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVis);
    }
  }

  private onVis = () => {
    this.background = typeof document !== "undefined" && document.hidden;
  };

  schedule(): void {
    if (this.background) {
      if (this.timerId != null) return;
      this.timerId = setTimeout(() => {
        this.timerId = null;
        this.onFlush();
      }, 250);
      return;
    }
    if (this.rafId != null) return;
    this.rafId = this.rafApi.raf(() => {
      this.rafId = null;
      this.onFlush();
    });
  }

  /** Force immediate drain (run end). */
  flushSync(): void {
    if (this.rafId != null) {
      this.rafApi.cancel(this.rafId);
      this.rafId = null;
    }
    if (this.timerId != null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    this.onFlush();
  }

  dispose(): void {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVis);
    }
    if (this.rafId != null) this.rafApi.cancel(this.rafId);
    if (this.timerId != null) clearTimeout(this.timerId);
    this.rafId = null;
    this.timerId = null;
  }
}
