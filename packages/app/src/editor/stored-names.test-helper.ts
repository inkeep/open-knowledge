import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
  type ScopedStorageScope,
} from '@inkeep/openknowledge-core/names';
import { onTestFinished } from 'vitest';

export const TEST_CLOUD_SERVER = 'https://app.openknowledge.com';
export const TEST_LOCAL_BRAIN_ID = '11111111-2222-4333-8444-555555555555';
export const TEST_CLOUD_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

export function localBrainScope(brainId: string = TEST_LOCAL_BRAIN_ID): ScopedStorageScope {
  const parsed = parseDeviceBrainId(brainId);
  if (parsed === undefined) throw new Error(`${brainId} is not a brain id`);
  return { per: 'brain', brain: { host: 'device', brainId: parsed } };
}

export function cloudBrainScope(
  accountId: string,
  brainId: string = TEST_CLOUD_BRAIN_ID,
  serverOrigin: string = TEST_CLOUD_SERVER,
): ScopedStorageScope {
  const server = parseCloudServer(serverOrigin);
  const parsed = parseCloudBrainId(brainId);
  if (server === undefined || parsed === undefined)
    throw new Error(`${brainId} is not a Cloud brain id`);
  return {
    per: 'brain',
    brain: { host: 'cloud', account: { server, accountId }, brainId: parsed },
  };
}

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, String(value));
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  clear(): void {
    this.values.clear();
  }
}

export function installWebStorageInNode(): void {
  if (typeof globalThis.localStorage !== 'undefined') return;
  const events = new EventTarget();
  const installed: Record<string, unknown> = {
    localStorage: new MemoryStorage(),
    sessionStorage: new MemoryStorage(),
  };
  if (typeof globalThis.addEventListener !== 'function') {
    installed.addEventListener = events.addEventListener.bind(events);
    installed.removeEventListener = events.removeEventListener.bind(events);
    installed.dispatchEvent = events.dispatchEvent.bind(events);
  }
  for (const [key, value] of Object.entries(installed))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  onTestFinished(() => {
    for (const key of Object.keys(installed)) Reflect.deleteProperty(globalThis, key);
  });
}
