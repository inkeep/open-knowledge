import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { assetIdOf } from '@/test-utils/asset-versions-fetch.test-helper';
import { assetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FileTimeline } from './FileTimeline';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://ok.example.com'));
const BRAIN_ID = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const PATH = 'images/diagram.png';

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
});

test('a Desktop cloud window whose server does not serve the version list shows the update notice', async () => {
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: { config: {} } });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerCloud('brains.assets.lookup', () =>
    assetItem(PATH, {
      path: PATH,
      id: assetIdOf(PATH),
      contentType: 'image/png',
      size: 1,
      etag: '"diagram"',
      link: 'https://files.example/diagram.png',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    }),
  );
  endpoint.answerCloud('brains.assets.versions.list', () => {
    const missing = publicApiErrorEnvelope('NOT_FOUND', PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE);
    return new Response(missing.body, { status: missing.status, headers: missing.headers });
  });
  endpoint.answerCloud('brains.members.list', () => {
    const unavailable = publicApiErrorEnvelope('SERVICE_UNAVAILABLE', 'Unavailable');
    return new Response(unavailable.body, {
      status: unavailable.status,
      headers: unavailable.headers,
    });
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: 'account-a' },
      workspaceId: 'workspace',
      brainId: BRAIN_ID,
    },
    name: 'Cloud brain',
  });

  renderWithI18n(
    <TooltipProvider>
      <FileTimeline path={PATH} onScreen />
    </TooltipProvider>,
  );

  expect(
    await screen.findByText('Update OpenKnowledge Desktop to keep working with this brain'),
  ).toBeTruthy();
  expect(screen.queryByText('History unavailable')).toBeNull();
});
