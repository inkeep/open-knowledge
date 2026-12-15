export class WindowSnapshotRegistry<T> {
  readonly #snapshots = new Map<number, T>();
  readonly #fallback: () => T;
  #selectedWindowId: number | null = null;

  constructor(fallback: () => T) {
    this.#fallback = fallback;
  }

  update(windowId: number, snapshot: T): void {
    this.#snapshots.set(windowId, snapshot);
    this.#selectedWindowId = windowId;
  }

  get(windowId: number): T {
    return this.#snapshots.get(windowId) ?? this.#fallback();
  }

  current(focusedWindowId: number | null = null): T {
    const windowId = focusedWindowId ?? this.#selectedWindowId;
    return windowId === null ? this.#fallback() : this.get(windowId);
  }

  delete(windowId: number): void {
    this.#snapshots.delete(windowId);
    if (this.#selectedWindowId === windowId) this.#selectedWindowId = null;
  }
}
