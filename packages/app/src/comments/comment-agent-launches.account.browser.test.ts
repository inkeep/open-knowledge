import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, test } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { type StoredDatabaseName, storedDatabaseExists } from '@/lib/browser-storage/indexed-db';
import { claimCommentAgentLaunch, listCommentAgentLaunches } from './comment-agent-launches';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.openknowledge.com'));
const CLOUD_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_CLOUD_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';

function showCloudBrainAs(accountId: string, brainId = CLOUD_BRAIN): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: accountId,
    displayName: accountId,
    displayEmail: '',
    display_name: accountId,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

const LAUNCH = { threadId: 'thread-1', requestMessageId: 'message-1', agentId: 'claude' };

afterEach(() => {
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

describe('comment agent launch records on a Cloud brain', () => {
  test('are kept under the brain and its account, apart from an account whose id begins the same and from another brain', async () => {
    showCloudBrainAs('usr_1');
    expect(await claimCommentAgentLaunch(LAUNCH, 1_000)).toBe(true);

    expect(
      await storedDatabaseExists(
        'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:comment-agent-launches-v1' as StoredDatabaseName,
      ),
    ).toBe(true);

    showCloudBrainAs('usr_12');
    expect(await listCommentAgentLaunches()).toEqual([]);

    showCloudBrainAs('usr_1', OTHER_CLOUD_BRAIN);
    expect(await listCommentAgentLaunches()).toEqual([]);

    showCloudBrainAs('usr_1');
    expect(await listCommentAgentLaunches()).toMatchObject([
      { threadId: 'thread-1', requestMessageId: 'message-1', agentId: 'claude', claimedAt: 1_000 },
    ]);
  });
});
