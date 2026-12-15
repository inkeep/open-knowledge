import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ControlClientKind,
  type ControlConnection,
  ControlError,
  type FolderBindingManager,
  type FolderSyncReply,
  type FolderSyncRequest,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { terminalSignInAdvice } from '../../brain/sign-in-advice.ts';
import { createBrainFromFolderHandler, hostFolderSync } from './host-folder-sync.ts';

const GLOBAL_NPM_ENTRY = '/usr/local/lib/node_modules/@inkeep/openknowledge/dist/cli.mjs';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-host-folder-sync-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const managerNotReached = new Proxy(
  {},
  {
    get(_target, key) {
      throw new Error(`a sign-in refusal read the folder manager (${String(key)})`);
    },
  },
) as FolderBindingManager;

test('a Beta npm host refuses folder sync with the npm CLI login and the edition to select', async () => {
  const service = hostFolderSync({
    home,
    dataDir: join(home, 'data'),
    kind: 'cli',
    cliCommand: 'openknowledge-beta',
    productName: 'OpenKnowledge Beta',
    signInAdvice: terminalSignInAdvice('beta', 'cli', GLOBAL_NPM_ENTRY),
    sync: {
      manager: managerNotReached,
      bindings: () => [],
      syncing: (work) => work(),
    },
    credentials: { ensure: async () => {} },
    frontDoor: { apiToken: async () => ({ kind: 'signed-out' }) },
    log: () => {},
  });

  const reply = await service(
    {
      kind: 'bind_folder',
      folder: join(home, 'notes'),
      brainId: 'brain-1',
      uploadConsent: false,
      waitMs: 0,
    },
    new AbortController().signal,
  );

  expect(reply).toMatchObject({ kind: 'refused', code: 'cloud-cli-sign-in-required' });
  const message = reply.kind === 'refused' ? reply.message : '';
  expect(message).toContain('`openknowledge login`');
  expect(message).toContain('set OPENKNOWLEDGE_CHANNEL to beta');
  expect(message).not.toContain('openknowledge-beta');
});

const REPLY: FolderSyncReply = {
  kind: 'refused',
  code: 'upload-consent-required',
  message: 'The folder has 3 files.',
  retryable: false,
  files: 3,
  bytes: 32_841,
};

function connection(client: ControlClientKind): ControlConnection {
  return { id: 1, client, topics: new Set(), ask: async () => null };
}

function handlerRecording() {
  const asked: FolderSyncRequest[] = [];
  const handler = createBrainFromFolderHandler(async (request) => {
    asked.push(request);
    return REPLY;
  });
  return { handler, asked };
}

const PARAMS = {
  folder: '/demo/Field notes',
  name: 'Trip journal',
  workspaceId: 'org-acme',
  uploadConsent: false,
  waitMs: 20_000,
};

describe('the app asking the background process to make a Cloud brain from a folder', () => {
  test('runs the same create_from_folder the CLI and local MCP run, and answers with its reply', async () => {
    const { handler, asked } = handlerRecording();

    expect(await handler(PARAMS, connection('app'), () => undefined)).toBe(REPLY);
    expect(asked).toEqual([{ kind: 'create_from_folder', ...PARAMS }]);
  });

  test.each(['cli', 'tray', 'pipe'] as const)('is refused to a %s connection', async (client) => {
    const { handler, asked } = handlerRecording();

    expect(() => handler(PARAMS, connection(client), () => undefined)).toThrow(
      expect.objectContaining({ code: 'unsupported' }),
    );
    expect(asked).toEqual([]);
  });

  test.each([
    ['without a workspace', { ...PARAMS, workspaceId: undefined }],
    ['with a wait past the longest folder sync wait', { ...PARAMS, waitMs: 241_000 }],
    ['with a field it does not take', { ...PARAMS, alias: 'trip' }],
  ])('refuses a request %s before asking anything', async (_case, params) => {
    const { handler, asked } = handlerRecording();

    let thrown: unknown;
    try {
      await handler(params, connection('app'), () => undefined);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect(thrown).toMatchObject({ code: 'bad-request' });
    expect(asked).toEqual([]);
  });
});
