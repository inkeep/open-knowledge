import { basename, dirname, resolve } from 'node:path';
import { brainKey } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import { brainOfAgentKey } from '../../shared/agent-host.ts';
import type { SignedInAccount } from '../endpoint-client/account-read.ts';
import { localBrain } from '../landing/references.test-helper.ts';
import { agentBrainFor } from './agent-brain.ts';
import { brainWindowAgentOwner, homeAgentWindowBrain } from './home-agent-brain.ts';

function cloudHome(accountId: string, workspaceId: string): WindowView {
  return {
    kind: 'home',
    place: {
      host: 'cloud',
      account: { server: 'https://cloud.example', accountId },
      workspaceId,
    },
  } as WindowView;
}

function signedIn(accountId: string, cloudOrigin = 'https://cloud.example'): SignedInAccount {
  return { status: 'signed-in', cloudOrigin, accountId };
}

const unknownAccount: SignedInAccount = { status: 'unknown' };

function homeChatBrainFor(view: WindowView) {
  const resolved = homeAgentWindowBrain(view, unknownAccount);
  if (resolved === null) throw new Error('expected a Home view');
  return agentBrainFor({
    home: resolve('/h'),
    cliPath: '/app/ok.sh',
    cliCommand: '/app/open-knowledge-cloud.sh',
    cliCommandName: 'open-knowledge-cloud',
    name: resolved.name,
    project: resolved.identity,
    syncedFolder: resolved.folder,
  });
}

describe('Home agent chats follow the Home they started on', () => {
  test('This Mac, each Cloud workspace and each Cloud account keep separate chats, and each workspace keeps its own state folder', () => {
    const places = [
      { kind: 'home', place: { host: 'device' } } as WindowView,
      cloudHome('acct-1', 'ws-1'),
      cloudHome('acct-1', 'ws-2'),
      cloudHome('acct-2', 'ws-1'),
    ];
    const brains = places.map(homeChatBrainFor);

    expect(new Set(brains.map((brain) => brain.key)).size).toBe(places.length);
    expect(brains.map((brain) => basename(dirname(brain.stateDir)))).toEqual([
      'this_device',
      'ws-1',
      'ws-2',
      'ws-1',
    ]);
    expect(places.map(homeChatBrainFor).map((brain) => brain.key)).toEqual(
      brains.map((brain) => brain.key),
    );
  });

  test("a Home chat's brain carries the Cloud workspace's name its window reported, and This Mac's carries none", () => {
    const named = { ...cloudHome('acct-1', 'ws-1'), name: 'Acme' } as WindowView;
    const cloud = homeChatBrainFor(named);
    const unnamed = homeChatBrainFor(cloudHome('acct-1', 'ws-2'));
    const device = homeChatBrainFor({ kind: 'home', place: { host: 'device' } } as WindowView);

    expect(brainOfAgentKey(cloud.key, cloud.homeName)).toEqual({
      kind: 'home',
      place: (named as Extract<WindowView, { kind: 'home' }>).place,
      name: 'Acme',
    });
    expect(brainOfAgentKey(unnamed.key, unnamed.homeName)).not.toHaveProperty('name');
    expect(brainOfAgentKey(device.key, device.homeName)).toEqual({
      kind: 'home',
      place: { host: 'device' },
    });
  });

  test('a Cloud workspace Home tells its agent which workspace to create brains in', () => {
    const cloud = homeChatBrainFor(cloudHome('acct-1', 'ws-synthetic-7'));
    const device = homeChatBrainFor({ kind: 'home', place: { host: 'device' } } as WindowView);

    for (const note of [cloud.note, cloud.mcpNote]) {
      expect(note).toContain('ws-synthetic-7');
    }
    for (const note of [device.note, device.mcpNote]) {
      expect(note).not.toContain('Cloud workspace with ID');
    }
  });
});

describe('homeAgentWindowBrain', () => {
  test('This Mac Home runs agents in the home brain with no Cloud origin', () => {
    const view = { kind: 'home', place: { host: 'device' } } as WindowView;
    expect(homeAgentWindowBrain(view, { status: 'signed-out' })).toEqual({
      identity: { kind: 'home', place: { host: 'device' } },
      name: '',
      folder: null,
      cloudOrigin: undefined,
    });
  });

  test('Cloud workspace Home signs its agents in to that workspace server', () => {
    const view = {
      kind: 'home',
      place: {
        host: 'cloud',
        account: { server: 'https://cloud.example', accountId: 'acct-1' },
        workspaceId: 'ws-1',
      },
    } as WindowView;
    expect(homeAgentWindowBrain(view, signedIn('acct-1'))?.cloudOrigin).toBe(
      'https://cloud.example',
    );
  });

  test.each([
    ['another account on the same server', signedIn('acct-2')],
    ['the same account id on another server', signedIn('acct-1', 'https://other.example')],
    ['nobody, after sign-out', { status: 'signed-out' } as SignedInAccount],
  ])('Cloud workspace Home gets no agents while main is signed in as %s', (_name, account) => {
    expect(homeAgentWindowBrain(cloudHome('acct-1', 'ws-1'), account)).toBeNull();
  });

  test('Cloud workspace Home keeps its agents while main has not yet read the account', () => {
    expect(homeAgentWindowBrain(cloudHome('acct-1', 'ws-1'), unknownAccount)).toEqual({
      identity: { kind: 'home', place: cloudHome('acct-1', 'ws-1').place },
      name: '',
      folder: null,
      cloudOrigin: 'https://cloud.example',
    });
  });

  test.each([
    ['a window with no report yet', undefined],
    ['a settings window', { kind: 'other', place: null } as WindowView],
  ])('%s is not Home, so it gets no agents', (_name, view) => {
    expect(homeAgentWindowBrain(view, signedIn('acct-1'))).toBeNull();
  });
});

describe('brainWindowAgentOwner', () => {
  test('a Home window stages chat attachments under the same owner as its Home chats', () => {
    for (const view of [
      { kind: 'home', place: { host: 'device' } } as WindowView,
      cloudHome('acct-1', 'ws-1'),
    ]) {
      expect(brainWindowAgentOwner(null, view)).toBe(homeChatBrainFor(view).key);
    }
  });

  test('a brain window stages under its brain, and a window showing neither has no owner', () => {
    expect(brainWindowAgentOwner({ brain: localBrain(1) }, undefined)).toBe(
      brainKey(localBrain(1)),
    );
    expect(brainWindowAgentOwner(null, undefined)).toBeNull();
    expect(brainWindowAgentOwner(null, { kind: 'other', place: null } as WindowView)).toBeNull();
  });
});
