import { homeKey } from '@inkeep/openknowledge-core/names';
import { expect, test } from 'vitest';
import { brainOfAgentKey, cloudAgentBrainKey, folderAgentBrainKey } from './agent-host.ts';

test('each agent brain reports its chats under its own place, Home chats included', () => {
  expect(brainOfAgentKey(cloudAgentBrainKey('b1'))).toEqual({ kind: 'cloud', brainId: 'b1' });
  expect(brainOfAgentKey(folderAgentBrainKey('notes'))).toEqual({
    kind: 'folder',
    projectId: 'notes',
  });
  expect(brainOfAgentKey(homeKey({ host: 'device' }))).toEqual({
    kind: 'home',
    place: { host: 'device' },
  });
  const workspace = {
    host: 'cloud',
    account: { server: 'https://app.example', accountId: 'acct-1' },
    workspaceId: 'ws-1',
  } as const;
  expect(brainOfAgentKey(homeKey(workspace))).toEqual({
    kind: 'home',
    place: workspace,
  });
});
