import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { expect, test } from 'vitest';
import type { ReadAgainSignal } from './clients';
import { createDesktopClients } from './desktop-clients';
import { createLocalEndpointStandIn } from './local-endpoint-stand-in.test-helper';

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;

test('in a browser, a desktop window’s clients read who is signed in and follow a signal through the stand-in', async () => {
  const endpoint = createLocalEndpointStandIn();
  const clients = createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs });
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_in',
    cloudOrigin: CLOUD_SERVER,
    accountId: 'usr_ada',
    email: null,
    saved: true,
  }));
  const fired: ReadAgainSignal[] = [];
  clients.signals.subscribe((signal) => fired.push(signal));

  await expect(clients.session.read(new AbortController().signal)).resolves.toEqual({
    status: 'signed-in',
    account: { server: CLOUD_SERVER, accountId: 'usr_ada' },
  });
  await expect.poll(() => endpoint.connections.map(({ state }) => state)).toEqual(['open']);
  endpoint.sendEvent('brains');

  await expect.poll(() => fired).toEqual(['resync', 'brains']);
});
