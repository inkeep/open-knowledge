import { cleanup } from '@testing-library/react';
import { IDBOpenDBRequest as UnansweredOpenRequest } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, vi } from 'vitest';

export function drainIndexedDbAfterEachTest(): void {
  const factory = indexedDB;
  const open = factory.open.bind(factory);
  const unclosed = new Set<IDBOpenDBRequest>();
  let admitting = true;
  factory.open = (name: string, version?: number): IDBOpenDBRequest => {
    if (!admitting) return new UnansweredOpenRequest();
    const request = open(name, version);
    unclosed.add(request);
    const release = () => {
      unclosed.delete(request);
    };
    request.addEventListener('error', release);
    request.addEventListener('success', () => {
      const connection = request.result;
      const close = connection.close.bind(connection);
      connection.close = () => {
        close();
        release();
      };
    });
    return request;
  };
  beforeEach(() => {
    admitting = true;
  });
  afterEach(async () => {
    cleanup();
    admitting = false;
    await vi.waitFor(() =>
      expect(
        unclosed.size,
        'IndexedDB connections opened during the test are still open after it unmounted',
      ).toBe(0),
    );
  });
}
