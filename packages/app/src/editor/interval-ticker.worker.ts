type WorkerScope = {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
};
const scope = self as unknown as WorkerScope;

let timer: ReturnType<typeof setInterval> | null = null;

function startInterval(data: unknown): number | null {
  if (typeof data !== 'object' || data === null || !('intervalMs' in data)) return null;
  const { intervalMs } = data;
  return typeof intervalMs === 'number' && intervalMs > 0 ? intervalMs : null;
}

scope.onmessage = (event) => {
  const intervalMs = startInterval(event.data);
  if (intervalMs !== null) {
    if (timer === null) {
      timer = setInterval(() => scope.postMessage('tick'), intervalMs);
    }
  } else if (event.data === 'stop') {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }
};
