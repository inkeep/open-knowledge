import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { brainMemberPage } from '../brain-member-page.test-helper';
import { readMentionPeople } from './mention-people';

const BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const owner = { userId: 'usr_olu000000001', displayName: 'Olu' };
const namedViewer = { userId: 'usr_vera00000001', displayName: 'Vera' };
const brainOnlyViewer = { userId: 'usr_brie00000001', displayName: 'Brie' };
const workspaceEditor = { userId: 'usr_wes000000001', displayName: 'Wes' };

test('a named Viewer who also has workspace access is offered for mentions, and a Viewer only of the brain is not', async ({
  signal,
}) => {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://ok.example',
    validation: 'full',
    fetch: async (url) =>
      Response.json(
        new URL(url).searchParams.get('inheritedFrom') === 'workspace'
          ? brainMemberPage([owner, namedViewer, workspaceEditor])
          : brainMemberPage([
              { ...owner, role: 'owner' },
              { ...namedViewer, role: 'viewer' },
              { ...brainOnlyViewer, role: 'viewer' },
              workspaceEditor,
            ]),
      ),
  });

  const { candidates, people } = await readMentionPeople(api, BRAIN, signal);

  expect(candidates.map(({ displayName }) => displayName)).toEqual(['Olu', 'Vera', 'Wes']);
  expect(people?.map(({ displayName }) => displayName)).toEqual(['Brie', 'Olu', 'Vera', 'Wes']);
});
