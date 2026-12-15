import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ProviderPool } from '../editor/provider-pool';
import { machineSkillsHidden } from './device-skills';
import { serveDeviceSkills } from './device-skills.test-helper';
import {
  __resetDocIdentityCapabilityStoreForTests,
  getStoreOwnsDocIdentitySnapshot,
  setStoreOwnsDocIdentity,
  subscribeToStoreOwnsDocIdentity,
} from './doc-identity-capability-store';
import { hasBrainRuntime, isRuntimeProfileResolved, setBrainRuntime } from './runtime-profile';
import { refreshServerInfo } from './server-info-refresh';
import { __resetStoresWrittenByServerInfoForTests } from './server-info-refresh.test-helper';

beforeEach(() => {
  __resetDocIdentityCapabilityStoreForTests();
});

afterEach(() => {
  __resetStoresWrittenByServerInfoForTests();
});

test('resetting server info restores the unresolved runtime profile', () => {
  serveDeviceSkills();
  setBrainRuntime(false);
  expect(hasBrainRuntime()).toBe(false);
  expect(isRuntimeProfileResolved()).toBe(true);

  __resetStoresWrittenByServerInfoForTests();

  expect(hasBrainRuntime()).toBe(false);
  expect(isRuntimeProfileResolved()).toBe(false);

  setBrainRuntime(true);
  expect(hasBrainRuntime()).toBe(true);
  expect(isRuntimeProfileResolved()).toBe(true);

  __resetStoresWrittenByServerInfoForTests();

  expect(hasBrainRuntime()).toBe(false);
  expect(isRuntimeProfileResolved()).toBe(false);
  expect(machineSkillsHidden()).toBe(false);
});

describe('doc-identity capability store', () => {
  test('reads as disk-backed until a fetch reports otherwise', () => {
    expect(getStoreOwnsDocIdentitySnapshot()).toBe(false);
  });

  test('publishes what the server declared', () => {
    setStoreOwnsDocIdentity(true);
    expect(getStoreOwnsDocIdentitySnapshot()).toBe(true);
  });

  test('notifies subscribers on a change but not on an unchanged repeat', () => {
    let notifications = 0;
    const unsubscribe = subscribeToStoreOwnsDocIdentity(() => {
      notifications += 1;
    });

    setStoreOwnsDocIdentity(true);
    expect(notifications).toBe(1);

    setStoreOwnsDocIdentity(true);
    expect(notifications).toBe(1);

    setStoreOwnsDocIdentity(false);
    expect(notifications).toBe(2);

    unsubscribe();
    setStoreOwnsDocIdentity(true);
    expect(notifications).toBe(2);
  });

  test('reset clears the snapshot and drops subscribers', () => {
    let notifications = 0;
    subscribeToStoreOwnsDocIdentity(() => {
      notifications += 1;
    });
    setStoreOwnsDocIdentity(true);
    expect(notifications).toBe(1);

    __resetDocIdentityCapabilityStoreForTests();
    expect(getStoreOwnsDocIdentitySnapshot()).toBe(false);

    setStoreOwnsDocIdentity(true);
    expect(notifications).toBe(1);
  });
});

describe('refreshServerInfo dispatches the doc-identity capability into the store', () => {
  const pool = {
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
  } as unknown as ProviderPool;

  function mockServerInfo(body: Record<string, unknown>): void {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    ) as never;
  }

  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('a store-owned-identity server reaches the store', async () => {
    mockServerInfo({ serverInstanceId: 'srv-1', storeOwnsDocIdentity: true });
    await refreshServerInfo(pool, '');
    expect(getStoreOwnsDocIdentitySnapshot()).toBe(true);
  });

  test('a disk-backed server reaches the store', async () => {
    mockServerInfo({ serverInstanceId: 'srv-1', storeOwnsDocIdentity: false });
    await refreshServerInfo(pool, '');
    expect(getStoreOwnsDocIdentitySnapshot()).toBe(false);
  });

  test('a server that omits the field reads as disk-backed', async () => {
    mockServerInfo({ serverInstanceId: 'srv-1' });
    await refreshServerInfo(pool, '');
    expect(getStoreOwnsDocIdentitySnapshot()).toBe(false);
  });

  test('reconnecting to a server that omits the field drops a stale store-owned claim', async () => {
    mockServerInfo({ serverInstanceId: 'srv-1', storeOwnsDocIdentity: true });
    await refreshServerInfo(pool, '');
    expect(getStoreOwnsDocIdentitySnapshot()).toBe(true);

    mockServerInfo({ serverInstanceId: 'srv-2' });
    await refreshServerInfo(pool, '');
    expect(getStoreOwnsDocIdentitySnapshot()).toBe(false);
  });
});
