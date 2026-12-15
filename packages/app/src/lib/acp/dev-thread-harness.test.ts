import { expect, test, vi } from 'vitest';
import { DEV_HARNESS_SENTINEL } from '../../../scripts/check-dev-harness-absent.mjs';
import { installAcpThreadHarness } from './dev-thread-harness';
import { AgentThreadClient } from './thread-client';

test('publishes the harness on the global the production-artifact gate scans for', ({
  onTestFinished,
}) => {
  vi.stubGlobal('window', {});
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  onTestFinished(installAcpThreadHarness(new AgentThreadClient()));
  expect(Reflect.get(window, DEV_HARNESS_SENTINEL)).toBeDefined();
});
