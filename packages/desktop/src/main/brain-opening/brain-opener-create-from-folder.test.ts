import {
  ControlError,
  type CreateBrainFromFolderRequest,
  type FolderSyncBrain,
  type FolderSyncReply,
} from '@inkeep/openknowledge-core/server';
import { describe, expect, test } from 'vitest';
import type { BrainServerClient } from '../background/client/brain-server.ts';
import type { HostAnswer } from '../background/client/host-client.ts';
import type { ShellWindowId } from '../window-states/window-states.ts';
import { watchBackgroundRuns } from './background-runs.ts';
import { createBrainOpener } from './brain-opener.ts';
import { createOpenedServers } from './opened-servers.ts';
import { createStartWaits } from './start-waits.ts';

const WINDOW = 1 as ShellWindowId;
const OTHER_WINDOW = 2 as ShellWindowId;
const PICKED = '/demo/Field notes';
const BRAIN: FolderSyncBrain = {
  id: '0195ca00-0000-7000-8000-0000000000a1',
  name: 'Trip journal',
  alias: 'trip-journal',
  qualifiedName: 'acme/trip-journal',
  url: 'https://cloud.example.com',
};
const CREATED_REPLY: FolderSyncReply = {
  kind: 'report',
  report: {
    result: 'synced',
    created: true,
    brain: BRAIN,
    folder: PICKED,
    phase: null,
    pending: 0,
    next: '',
  },
};
const NOT_READY_REPLY: FolderSyncReply = {
  kind: 'report',
  report: {
    result: 'created-not-synced',
    created: true,
    brain: BRAIN,
    folder: PICKED,
    failure: { code: 'brain-not-ready', message: 'Cloud is still preparing the brain.' },
    retry: {
      command: 'open-knowledge-cloud brains create_from_folder',
      op: {
        kind: 'create_from_folder',
        folder: PICKED,
        name: 'Trip journal',
        alias: 'trip-journal',
        workspaceId: 'org-acme',
        uploadConsent: true,
      },
    },
    next: '',
  },
};

function openerAsking(ask: (request: CreateBrainFromFolderRequest) => Promise<HostAnswer>) {
  const asked: CreateBrainFromFolderRequest[] = [];
  const logged: object[] = [];
  const unused = async (): Promise<never> => {
    throw new Error('this test starts no brain on this computer');
  };
  const brainServers: Pick<BrainServerClient, 'start' | 'leave' | 'cancel' | 'locate'> = {
    start: unused,
    leave: unused,
    cancel: unused,
    locate: unused,
  };
  const serverOptions = () => ({ terminalAuthAvailable: false });
  const opener = createBrainOpener({
    waits: createStartWaits({
      brainServers,
      runs: watchBackgroundRuns({
        status: () => 'running' as const,
        onStatus: () => () => undefined,
      }),
      serverOptions,
      afterOlderServer: async () => undefined,
    }),
    servers: createOpenedServers(),
    brainServers,
    serverOptions,
    sendEvent: () => undefined,
    lookupFolderOwner: async (asked) => ({ kind: 'untied', asked }),
    unsafeLocation: () => null,
    pickFolder: async () => PICKED,
    confirmReimport: async () => false,
    signedIn: async () => 'signed-in',
    prepareFolder: unused,
    furnishNewBrain: async () => undefined,
    createBrainFromFolder: (request) => {
      asked.push(request);
      return ask(request);
    },
    revealFolder: () => false,
    forgetBrain: () => undefined,
    logger: {
      info: (fields: object) => logged.push(fields),
      warn: (fields: object) => logged.push(fields),
    },
  });
  return { opener, asked, logged };
}

async function browse(opener: ReturnType<typeof openerAsking>['opener'], window = WINDOW) {
  const answer = await opener.openFolder(window, { waiterId: 'browse' });
  if (answer.kind !== 'selected') throw new Error(`browsing answered ${answer.kind}`);
  return answer.id;
}

const request = (id: string, uploadConsent = false) => ({
  waiterId: 'create',
  selection: { id },
  name: 'Trip journal',
  workspaceId: 'org-acme',
  uploadConsent,
});

describe('making a Cloud brain from the folder a window browsed to', () => {
  test('asks the background process for the browsed folder, the typed name and the workspace, and hands back where the brain is', async () => {
    const { opener, asked } = openerAsking(async () => ({ answered: true, reply: CREATED_REPLY }));
    const id = await browse(opener);

    const answer = await opener.createFromFolder(WINDOW, request(id, true));

    expect(asked).toEqual([
      {
        folder: PICKED,
        name: 'Trip journal',
        workspaceId: 'org-acme',
        uploadConsent: true,
        waitMs: 20_000,
      },
    ]);
    expect(answer).toEqual({
      kind: 'created',
      brain: {
        host: 'cloud',
        server: 'https://cloud.example.com',
        brainId: '0195ca00-0000-7000-8000-0000000000a1',
      },
    });
  });

  test('a selection made in another window, or one already used to make a brain, is not acted on', async () => {
    const { opener, asked } = openerAsking(async () => ({ answered: true, reply: CREATED_REPLY }));
    const id = await browse(opener);

    expect(await opener.createFromFolder(OTHER_WINDOW, request(id))).toEqual({
      kind: 'failed',
      failure: { kind: 'cannot-open', message: null },
    });
    expect(await opener.createFromFolder(WINDOW, request('not-the-selection'))).toEqual({
      kind: 'failed',
      failure: { kind: 'cannot-open', message: null },
    });
    expect(asked).toEqual([]);

    await opener.createFromFolder(WINDOW, request(id));
    expect((await opener.createFromFolder(WINDOW, request(id))).kind).toBe('failed');
    expect(asked).toHaveLength(1);
  });

  test('a consent question keeps the selection, so the confirmed request can follow', async () => {
    const replies: FolderSyncReply[] = [
      {
        kind: 'refused',
        code: 'upload-consent-required',
        message: 'The folder has 3 files.',
        retryable: false,
        files: 3,
        bytes: 10,
        countComplete: true,
      },
      CREATED_REPLY,
    ];
    const { opener, asked } = openerAsking(async () => ({
      answered: true,
      reply: replies.shift(),
    }));
    const id = await browse(opener);

    expect((await opener.createFromFolder(WINDOW, request(id))).kind).toBe('consent-needed');
    expect((await opener.createFromFolder(WINDOW, request(id, true))).kind).toBe('created');
    expect(asked.map((sent) => sent.uploadConsent)).toEqual([false, true]);
  });

  test('with no background process to ask, the window is told the background process needs the person', async () => {
    const { opener } = openerAsking(async () => ({ answered: false }));
    const id = await browse(opener);

    expect(await opener.createFromFolder(WINDOW, request(id))).toEqual({
      kind: 'failed',
      failure: { kind: 'background-process-needs-you' },
    });
  });

  test('a request the background process failed, or answered in a shape this app cannot read, asks the person to try again and is logged', async () => {
    const failing = openerAsking(async () => {
      throw new Error('Control socket closed.');
    });
    const unreadable = openerAsking(async () => ({ answered: true, reply: { kind: 'odd' } }));

    for (const { opener, logged } of [failing, unreadable]) {
      const id = await browse(opener);
      expect(await opener.createFromFolder(WINDOW, request(id))).toEqual({
        kind: 'refused',
        reason: 'try-again',
      });
      expect(logged).toContainEqual(
        expect.objectContaining({
          event: expect.stringMatching(/^brain-opening\.create-from-folder-(failed|unreadable)$/),
        }),
      );
    }
  });
  test('each answer is logged with the folder, the workspace and what the background process said', async () => {
    const { opener, logged } = openerAsking(async () => ({ answered: true, reply: CREATED_REPLY }));
    const id = await browse(opener);

    await opener.createFromFolder(WINDOW, request(id, true));

    expect(logged).toContainEqual({
      event: 'brain-opening.create-from-folder',
      folder: PICKED,
      workspaceId: 'org-acme',
      result: 'synced',
      brainId: BRAIN.id,
      answer: 'created',
    });
  });

  test('a brain made but not yet synced tells the window the brain was made, keeps the selection for the retry and logs why', async () => {
    const { opener, asked, logged } = openerAsking(async () => ({
      answered: true,
      reply: NOT_READY_REPLY,
    }));
    const id = await browse(opener);

    expect(await opener.createFromFolder(WINDOW, request(id, true))).toEqual({
      kind: 'made-not-syncing',
      reason: 'try-again',
    });
    expect(logged).toContainEqual(
      expect.objectContaining({
        event: 'brain-opening.create-from-folder',
        result: 'created-not-synced',
        brainId: BRAIN.id,
        failureCode: 'brain-not-ready',
      }),
    );

    await opener.createFromFolder(WINDOW, request(id, true));
    expect(asked).toHaveLength(2);
  });

  test.each(['unsupported', 'bad-request', 'failed'] as const)(
    'a control request the background process answers %s, as one from another build or a dropped connection does, asks the person to try again',
    async (code) => {
      const { opener } = openerAsking(async () => {
        throw new ControlError(code, 'Unknown request create-brain-from-folder.');
      });
      const id = await browse(opener);

      expect(await opener.createFromFolder(WINDOW, request(id))).toEqual({
        kind: 'refused',
        reason: 'try-again',
      });
    },
  );
});
