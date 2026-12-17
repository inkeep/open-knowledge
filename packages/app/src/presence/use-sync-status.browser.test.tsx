import { HocuspocusProvider } from '@hocuspocus/provider';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import {
  type ForcedCloseStep,
  HALF_OPEN_FORCED_CLOSE_AND_RESYNC,
} from './half-open-forced-close-events.test-helper';
import { useSyncStatus } from './use-sync-status';

const providers: HocuspocusProvider[] = [];

afterEach(() => {
  cleanup();
  for (const provider of providers.splice(0)) provider.destroy();
});

function SyncStatusProbe({ provider }: { provider: HocuspocusProvider }) {
  const status = useSyncStatus(provider);
  return <output data-testid="sync-status">{status}</output>;
}

const shownStatus = () => screen.getByTestId('sync-status').textContent;

async function deliver(provider: HocuspocusProvider, step: ForcedCloseStep): Promise<void> {
  act(() => {
    if (step.event === 'status') provider.emit('status', { status: step.status });
    else if (step.event === 'disconnect') provider.emit('disconnect', { event: {} });
    else provider.emit('synced', { state: step.state });
  });
  await waitFor(() => expect(shownStatus()).toBe(step.shows));
}

async function arrangeForcedCloseAndReconnect(): Promise<void> {
  const documentPath = `forced-close-${crypto.randomUUID()}`;
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1/collab',
    name: documentPath,
    autoConnect: false,
  });
  providers.push(provider);
  render(
    <I18nProvider i18n={i18n}>
      <SyncStatusProbe provider={provider} />
    </I18nProvider>,
  );
  await deliver(provider, { event: 'status', status: 'connected', shows: 'connected' });
  await deliver(provider, { event: 'synced', state: true, shows: 'synced' });
  for (const step of HALF_OPEN_FORCED_CLOSE_AND_RESYNC) await deliver(provider, step);
}

test('the editor reads synced again once the transport re-handshakes', async () => {
  await arrangeForcedCloseAndReconnect();

  expect(shownStatus()).toBe('synced');
});
