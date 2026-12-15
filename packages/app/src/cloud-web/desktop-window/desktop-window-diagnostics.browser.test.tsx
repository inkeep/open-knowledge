import { act, cleanup } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { isLocalDiagnosticRecording } from '@/lib/local-diagnostics/recorder';
import { answerDesktopAccount, openDesktopWindow } from './desktop-window.test-helper';

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('a desktop window records while the device recording switch is on, and stops when it is turned off', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account',
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => true),
  });
  await opened.shownAt('/~/account');
  await expect.poll(() => isLocalDiagnosticRecording()).toBe(true);

  const thisComputer = clients().thisComputer;
  if (thisComputer === null) throw new Error('The desktop window has no this-computer clients.');
  await thisComputer.deviceSettings.change({ set: { 'diagnostics.record': false } }, false);
  await act(async () => opened.endpoint.sendEvent('settings'));

  await expect.poll(() => isLocalDiagnosticRecording()).toBe(false);
});
