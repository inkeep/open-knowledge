import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { ImportedFolderObservation, ImportedFolderQuestion } from './imported-folder-check.ts';

function folderCheckWorkerUrl(): URL {
  const built = new URL('./imported-folder-check-worker.mjs', import.meta.url);
  if (existsSync(built)) return built;
  const source = new URL('./imported-folder-check-worker.ts', import.meta.url);
  if (existsSync(source)) return source;
  throw new Error('The imported folder check worker is missing from this build.');
}

export class ImportedFolderReader {
  readonly #worker: Worker;
  #waiting: PromiseWithResolvers<ImportedFolderObservation> | undefined;

  constructor() {
    this.#worker = new Worker(folderCheckWorkerUrl());
    this.#worker.on('message', (observed: ImportedFolderObservation) =>
      this.#settle((waiting) => waiting.resolve(observed)),
    );
    this.#worker.on('error', (error) => this.#settle((waiting) => waiting.reject(error)));
    this.#worker.on('exit', (code) =>
      this.#settle((waiting) =>
        waiting.reject(new Error(`The imported folder check worker exited with code ${code}.`)),
      ),
    );
  }

  check(question: ImportedFolderQuestion): Promise<ImportedFolderObservation> {
    this.#waiting = Promise.withResolvers();
    this.#worker.postMessage(question);
    return this.#waiting.promise;
  }

  async close(): Promise<void> {
    await this.#worker.terminate();
  }

  #settle(settle: (waiting: PromiseWithResolvers<ImportedFolderObservation>) => void): void {
    const waiting = this.#waiting;
    this.#waiting = undefined;
    if (waiting !== undefined) settle(waiting);
  }
}
