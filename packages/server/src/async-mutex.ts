export class AsyncMutex {
  private pending: Promise<void> = Promise.resolve();

  async acquire(): Promise<() => void> {
    const previous = this.pending;
    const next = Promise.withResolvers<void>();
    this.pending = next.promise;
    await previous;
    return () => next.resolve();
  }

  async run<T>(mutate: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await mutate();
    } finally {
      release();
    }
  }
}
