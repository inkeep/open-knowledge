import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test } from 'vitest';
import { setCommentsAvailable } from '@/comments/provider';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { __resetMentionDirectoryForTests, loadMentionPeople } from './mention-discovery';

const sheila = {
  userId: 'usr_7km2xp9qa4ls',
  displayName: 'Sheila',
  email: 'sheila@example.com',
  mentionToken: '<@usr_7km2xp9qa4ls>',
};

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://ok.example.com'));
const BRAIN_ID = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));

afterEach(() => {
  __resetMentionDirectoryForTests();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  localStorage.clear();
});

test('a desktop window showing a Cloud brain persists people under the brain and its account', async () => {
  localStorage.clear();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { config: { cloudServer: SERVER } },
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerCloud('brains.members.list', () => brainMemberPage([sheila]));
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: BRAIN_ID,
    },
    name: 'Notes',
  });
  setCommentsAvailable(true);
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: 'ada',
    display_name: 'ada',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });

  const key = `ok@https%3A%2F%2Fok.example.com/a/ada/b/${BRAIN_ID}:cache-v1:mention-people:4`;
  expect(await loadMentionPeople()).toEqual([sheila]);
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toMatchObject({
    value: {
      candidates: [sheila],
      people: [{ userId: sheila.userId, displayName: sheila.displayName, removed: false }],
    },
  });
});
