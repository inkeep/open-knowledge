import { expect, onTestFinished, test, vi } from 'vitest';
import type { ReadAgainSignal } from '@/lib/data/clients/clients';
import { clients } from '@/lib/data/clients/installed-clients';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { installShellClients } from './shell-data';

function settingsChannel(): BroadcastChannel {
  const channel = new BroadcastChannel('ok-account-settings-v2');
  onTestFinished(() => channel.close());
  return channel;
}

test('each settings publication reaches the shell without a revision filter', async () => {
  bindPageAccount('account-a');
  onTestFinished(resetPageAccountForTests);
  installShellClients();
  const signals: ReadAgainSignal[] = [];
  onTestFinished(clients().signals.subscribe((signal) => signals.push(signal)));
  const delivered: unknown[] = [];
  settingsChannel().onmessage = (event: MessageEvent<unknown>) => delivered.push(event.data);
  const otherTab = settingsChannel();

  otherTab.postMessage({ changed: true });
  otherTab.postMessage({ changed: true });
  await vi.waitFor(() => expect(delivered).toHaveLength(2));

  expect(signals).toEqual(['settings', 'settings']);
});
