import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import {
  leaveBrowserBrain,
  serveBrainServerReads,
  showBrowserBrain,
} from '@/test-utils/brain-server-reads.test-helper';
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

test('a brain server that answers owns document identity', async () => {
  showBrowserBrain();
  onTestFinished(leaveBrowserBrain);
  serveBrainServerReads();
  await refreshServerInfo({
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
    observeDiskAckBatch: () => {},
  } as unknown as ProviderPool);
  expect(getStoreOwnsDocIdentitySnapshot()).toBe(true);
});
