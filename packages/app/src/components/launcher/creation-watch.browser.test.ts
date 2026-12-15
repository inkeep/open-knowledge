import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import {
  beginBrainSessionSignOut,
  cancelBrainSessionSignOut,
  navigateAfterBrainSave,
  registerBrainSessionRecovery,
} from '@/lib/brain-session-ended';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import {
  markPendingBrainFailed,
  markPendingBrainReady,
  markPendingBrainSynced,
  notePendingWriting,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
} from '@/lib/pending-brain-record';
import {
  installCreationUnloadHandler,
  noteCreation,
  resetWatchedCreationsForTests,
} from './creation-watch';
import type { WatchedCreation } from './creation-watch-state';

const creation = (brainId: string, name: string): Omit<WatchedCreation, 'phase'> => ({
  brainId,
  workspaceId: 'w1',
  workspaceAlias: 'acme',
  name,
  description: '',
  alias: name.toLowerCase(),
  audience: 'team',
});

let uninstall = () => {};

beforeEach(() => {
  uninstall = installCreationUnloadHandler();
});

afterEach(() => {
  uninstall();
  resetWatchedCreationsForTests();
  resetPendingBrainsForTests();
  resetPageAccountForTests();
  document.head.querySelector(`meta[name="${LAUNCHER_SHELL_META_NAME}"]`)?.remove();
  localStorage.clear();
});

function signedInToCloudWebAs(accountId: string): void {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
  bindPageAccount(accountId);
}

function pendingBrain(accountId: string) {
  recordAcceptedBrain(accountId, {
    brainId: 'brain-roadmap',
    workspaceId: 'w1',
    workspaceAlias: 'acme',
    alias: 'roadmap',
    name: 'Roadmap',
    description: '',
    createdAt: Date.now(),
    audience: 'team',
  });
  return 'brain-roadmap';
}

function leavingIsQuestioned(): boolean {
  const leaving = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leaving);
  return leaving.defaultPrevented;
}

test('asks before the tab is left while a creation it started is pending, and stops once it is ready', () => {
  expect(leavingIsQuestioned()).toBe(false);
  noteCreation({ kind: 'accepted', creation: creation('op-1', 'Roadmap') });
  expect(leavingIsQuestioned()).toBe(true);
  noteCreation({ kind: 'ended', brainId: 'op-1' });
  expect(leavingIsQuestioned()).toBe(false);
});

test('stops asking once the creation failed, and keeps asking while another is still pending', () => {
  noteCreation({ kind: 'accepted', creation: creation('op-1', 'Roadmap') });
  noteCreation({ kind: 'accepted', creation: creation('op-2', 'Lab') });
  noteCreation({ kind: 'failed', brainId: 'op-1' });
  expect(leavingIsQuestioned()).toBe(true);
  noteCreation({ kind: 'failed', brainId: 'op-2' });
  expect(leavingIsQuestioned()).toBe(false);
});

test('does not ask while the person is signing out, and asks again if the sign-out is called off', () => {
  noteCreation({ kind: 'accepted', creation: creation('op-1', 'Roadmap') });
  expect(beginBrainSessionSignOut()).toBe(true);
  expect(leavingIsQuestioned()).toBe(false);
  cancelBrainSessionSignOut();
  expect(leavingIsQuestioned()).toBe(true);
});

test('asks while the app saves before leaving, not while the app itself leaves the page, and again once that is refused', async () => {
  noteCreation({ kind: 'accepted', creation: creation('op-1', 'Roadmap') });
  const save = Promise.withResolvers<void>();
  onTestFinished(registerBrainSessionRecovery({ save: () => save.promise, resume: () => {} }));
  const questionedWhileLeaving: boolean[] = [];
  const leaving = navigateAfterBrainSave(() => {
    questionedWhileLeaving.push(leavingIsQuestioned());
    return false;
  });
  expect(leavingIsQuestioned()).toBe(true);
  save.resolve();
  expect(await leaving).toBe(false);
  expect(questionedWhileLeaving).toEqual([false]);
  expect(leavingIsQuestioned()).toBe(true);
});

test('asks before the tab is left while writing in a Brain being set up is not yet synced, through ready, until it is', () => {
  signedInToCloudWebAs('account-a');
  const brainId = pendingBrain('account-a');
  expect(leavingIsQuestioned()).toBe(false);
  notePendingWriting('account-a', brainId);
  expect(leavingIsQuestioned()).toBe(true);
  markPendingBrainReady('account-a', brainId);
  expect(leavingIsQuestioned()).toBe(true);
  markPendingBrainSynced('account-a', brainId, []);
  expect(leavingIsQuestioned()).toBe(false);
});

test('asks for pending writing kept from an earlier visit, after this tab has started fresh', () => {
  signedInToCloudWebAs('account-a');
  notePendingWriting('account-a', pendingBrain('account-a'));
  resetPendingBrainsForTests();
  expect(leavingIsQuestioned()).toBe(true);
});

test("does not ask for another account's pending writing, nor once that setup failed, nor while signing out", () => {
  signedInToCloudWebAs('account-b');
  const brainId = pendingBrain('account-a');
  notePendingWriting('account-a', brainId);
  expect(leavingIsQuestioned()).toBe(false);
  resetPageAccountForTests();
  bindPageAccount('account-a');
  expect(leavingIsQuestioned()).toBe(true);
  expect(beginBrainSessionSignOut()).toBe(true);
  expect(leavingIsQuestioned()).toBe(false);
  cancelBrainSessionSignOut();
  expect(leavingIsQuestioned()).toBe(true);
  markPendingBrainFailed('account-a', brainId, 'setup-failed');
  expect(leavingIsQuestioned()).toBe(false);
});
