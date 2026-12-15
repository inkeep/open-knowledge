import {
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { JSONContent } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import {
  __resetComposerDraftForTests,
  getComposerDraft,
  setComposerDraftDoc,
  subscribeComposerDraft,
} from './composer-draft-store';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER: CloudServer = issued(parseCloudServer(location.origin));
const ENCODED_SERVER = encodeURIComponent(location.origin);
const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_BRAIN_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';
const DRAFT_OF_USR_1A2B = `ok@${ENCODED_SERVER}/a/usr_1a2b:ask-ai-draft-v2`;
const DRAFT_WHILE_SIGNED_OUT = 'ok-ask-ai-draft-v2';

function draft(value: string): JSONContent {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: value }] }],
  };
}

function signInAs(accountId: string): void {
  resetPageAccountForTests();
  bindPageAccount(accountId);
}

function showCloudBrainSignedInAs(accountId: string, brainId = BRAIN_ID): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Field notes',
  });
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

function reloadWindow(): void {
  __resetComposerDraftForTests();
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
  __resetComposerDraftForTests();
});

afterEach(() => {
  resetPageAccountForTests();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  __resetComposerDraftForTests();
  localStorage.clear();
});

describe('the Ask AI draft of a signed-in account', () => {
  test("is kept under the account's name while no brain is shown, and read back after a reload", () => {
    signInAs('usr_1a2b');
    setComposerDraftDoc(draft('summarize the launch notes'));

    expect(Object.keys(localStorage)).toEqual([DRAFT_OF_USR_1A2B]);
    reloadWindow();
    expect(getComposerDraft().doc).toEqual(draft('summarize the launch notes'));
  });

  test('typed in one brain is not shown in another brain, and returns with its own brain', () => {
    signInAs('usr_1a2b');
    showCloudBrainSignedInAs('usr_1a2b');
    setComposerDraftDoc(draft('summarize the launch notes'));

    showCloudBrainSignedInAs('usr_1a2b', OTHER_BRAIN_ID);
    expect(getComposerDraft().doc).toBeNull();
    setComposerDraftDoc(draft('list open questions'));

    showCloudBrainSignedInAs('usr_1a2b');
    reloadWindow();
    expect(getComposerDraft().doc).toEqual(draft('summarize the launch notes'));
    showCloudBrainSignedInAs('usr_1a2b', OTHER_BRAIN_ID);
    expect(getComposerDraft().doc).toEqual(draft('list open questions'));
  });

  test("tells its subscribers when the shown brain changes, by when the new brain's draft reads back", () => {
    signInAs('usr_1a2b');
    showCloudBrainSignedInAs('usr_1a2b', OTHER_BRAIN_ID);
    setComposerDraftDoc(draft('list open questions'));
    showCloudBrainSignedInAs('usr_1a2b');
    expect(getComposerDraft().doc).toBeNull();

    const seen: unknown[] = [];
    const stop = subscribeComposerDraft(() => {
      seen.push(getComposerDraft().doc);
    });
    showCloudBrainSignedInAs('usr_1a2b', OTHER_BRAIN_ID);
    stop();
    expect(seen.at(-1)).toEqual(draft('list open questions'));
  });

  test('is not shown to another account, including one whose id begins the same way', () => {
    signInAs('usr_12');
    setComposerDraftDoc(draft('summarize the launch notes'));
    reloadWindow();
    expect(getComposerDraft().doc).toEqual(draft('summarize the launch notes'));

    signInAs('usr_1');
    reloadWindow();
    expect(getComposerDraft().doc).toBeNull();
  });

  test('read before the account changed is not reused for the next account', () => {
    signInAs('usr_1');
    setComposerDraftDoc(draft('summarize the launch notes'));
    expect(getComposerDraft().doc).not.toBeNull();

    signInAs('usr_12');
    expect(getComposerDraft().doc).toBeNull();
  });

  test('is kept apart from a draft typed while signed out', () => {
    setComposerDraftDoc(draft('typed while signed out'));
    expect(Object.keys(localStorage)).toEqual([DRAFT_WHILE_SIGNED_OUT]);

    signInAs('usr_1a2b');
    expect(getComposerDraft().doc).toBeNull();
    setComposerDraftDoc(draft('typed while signed in'));

    resetPageAccountForTests();
    expect(getComposerDraft().doc).toEqual(draft('typed while signed out'));
  });

  test('is neither read nor kept while the page and the shown brain name different accounts', () => {
    signInAs('usr_1a2b');
    setComposerDraftDoc(draft('summarize the launch notes'));
    showCloudBrainSignedInAs('usr_9z9z');

    expect(getComposerDraft().doc).toBeNull();
    setComposerDraftDoc(draft('typed while the accounts disagree'));
    expect(Object.keys(localStorage)).toEqual([DRAFT_OF_USR_1A2B]);
    expect(JSON.parse(localStorage.getItem(DRAFT_OF_USR_1A2B) ?? 'null')).toEqual(
      draft('summarize the launch notes'),
    );
  });
});
