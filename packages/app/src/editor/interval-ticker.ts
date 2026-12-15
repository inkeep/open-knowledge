export class WorkerIntervalTicker {
  private worker: Worker | null = null;
  private readonly intervalMs: number;

  constructor(intervalMs: number) {
    this.intervalMs = intervalMs;
  }

  start(onTick: () => void): void {
    if (typeof Worker === 'undefined' || this.worker !== null) return;
    this.worker = new Worker(new URL('./interval-ticker.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker.onmessage = (event: MessageEvent) => {
      if (event.data === 'tick') onTick();
    };
    this.worker.postMessage({ intervalMs: this.intervalMs });
  }

  stop(): void {
    if (this.worker === null) return;
    this.worker.postMessage('stop');
    this.worker.terminate();
    this.worker = null;
  }
}
