import { type DeviceBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { Messages } from '@lingui/core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import french from '@/locales/fr/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

import { storedDraftsForAccount, storeUnreadableDraft } from './stored-comment-draft.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({
    principal: { id: 'property-author', displayName: 'Me', displayImage: null },
  }),
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));
vi.mock('./provider', () => ({ useCommentsAvailable: () => true }));
vi.mock('./CommentedDocContext', () => ({
  useCommentedDocName: () => 'document',
  useCommentedDocId: () => 'doc_01m7p56r9wf3jtg6dpvx1et013',
}));
vi.mock('./v1-store', () => ({
  currentCommentsScope: () => ({}),
  refreshCommentThreads: async () => {},
}));

const { flushCommentDrafts } = await import('./comment-draft-lifecycle');
const {
  listCommentDrafts,
  listCommentOutbox,
  loadCommentDraft,
  openCommentDraftSession,
  saveCommentDraft,
  setAsideUnreadableCommentDraft,
} = await import('./comment-draft-repository');
const { PropertyCommentButton } = await import('./PropertyCommentButton');
const { subscribeCommentScopeRequests } = await import('./reveal-queue');

let brainId: DeviceBrainId;

beforeEach(() => {
  const issued = parseDeviceBrainId(crypto.randomUUID());
  if (issued === undefined) throw new Error('the fixture brain id was refused');
  brainId = issued;
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:10001',
    name: 'project',
    folder: null,
  });
});

afterEach(() => {
  act(() => setBrainOpenState(BRAIN_OPEN));
  cleanup();
  i18n.activate('en');
  switchBrainScope({ brainPath: null });
});

function openPropertyDraftSession() {
  return openCommentDraftSession({
    backendId: `local/${brainId}`,
    brainKey: `local/${brainId}`,
    principalId: 'property-author',
    branch: 'main',
  });
}

async function queuedOperations() {
  return (await listCommentOutbox(await openPropertyDraftSession())).map(
    (record) => record.operation,
  );
}

async function queuedBodies(): Promise<string[]> {
  return (await queuedOperations()).map((operation) => String(operation.payload.body));
}

async function openTitleComposer() {
  await userEvent.click(screen.getByRole('button', { name: 'Comment on title' }));
  return screen.findByRole<HTMLTextAreaElement>('textbox');
}

test('property comments keep token-shaped text literal', async () => {
  const userId = 'usr_7km2xp9qa4ls';
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  await userEvent.fill(await openTitleComposer(), `Show <@${userId}> and <@broken`);
  await userEvent.click(screen.getByRole('button', { name: 'Add Comment' }));

  await expect.poll(queuedOperations).toMatchObject([
    {
      kind: 'create',
      payload: {
        target: { kind: 'property', key: 'title' },
        body: `Show \\<@${userId}> and \\<@broken`,
      },
    },
  ]);
});

test('a Cloud property draft restores its text and audience after remount', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  onTestFinished(() => setBrowserBrainEntryAccess(null));
  const first = renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  await userEvent.type(await openTitleComposer(), 'unfinished property feedback');
  await userEvent.click(screen.getByRole('radio', { name: 'Only me' }));
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());

  first.unmount();
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const restored = await openTitleComposer();
  await waitFor(() => expect(restored.value).toBe('unfinished property feedback'));
  expect(screen.getByRole('radio', { name: 'Only me', checked: true })).toBeTruthy();
  expect(await queuedOperations()).toEqual([]);
});

async function seedUnreadableDraft() {
  const session = await openPropertyDraftSession();
  const docId = 'doc_01m7p56r9wf3jtg6dpvx1et013';
  const id = JSON.stringify(['property', docId, 'title', []]);
  await storeUnreadableDraft(session, { id, docId, kind: 'property' });
  return { session, id, docId };
}

test('setting a draft aside leaves focus where the user moved it during recovery', async () => {
  await seedUnreadableDraft();
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  await openTitleComposer();
  const action = await screen.findByRole('button', { name: 'Set draft aside' });
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  await userEvent.tab();
  expect(document.activeElement).toBe(action);
  act(() => {
    action.click();
    cancel.focus();
  });
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(document.activeElement).toBe(cancel);
});

test('setting aside a draft keeps both edits when another window already repaired it', async () => {
  const { session, id, docId } = await seedUnreadableDraft();
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const input = await openTitleComposer();
  const action = await screen.findByRole('button', { name: 'Set draft aside' });
  await userEvent.type(input, 'Local text');
  const other = await openPropertyDraftSession();
  const revision = await setAsideUnreadableCommentDraft(other, id);
  const saved = await saveCommentDraft(
    other,
    { id, docId, kind: 'property', value: { body: 'Newer text', mentions: [] } },
    revision,
  );
  await userEvent.tab();
  expect(document.activeElement).toBe(action);
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(document.activeElement).toBe(input);
  await act(async () => flushCommentDrafts());
  expect(await loadCommentDraft(session, id)).toEqual(saved.record);
  expect(await listCommentDrafts(session)).toEqual(
    expect.arrayContaining([
      saved.record,
      expect.objectContaining({
        conflictOf: id,
        value: expect.objectContaining({ body: 'Local text' }),
      }),
    ]),
  );
  expect(input.value).toBe('Local text');
});

test('setting aside an unreadable draft saves the text already typed in the composer', async () => {
  const { session } = await seedUnreadableDraft();
  const first = renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const input = await openTitleComposer();
  const action = await screen.findByRole('button', { name: 'Set draft aside' });
  expect(screen.getByRole('alert').textContent).toContain('This version can’t read a saved draft.');
  await userEvent.type(input, 'New feedback');
  const before = await storedDraftsForAccount(session.scope);
  const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
    throw new DOMException('Storage is full', 'QuotaExceededError');
  });
  try {
    await userEvent.tab();
    expect(document.activeElement).toBe(action);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(put).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'Couldn’t set the draft aside. Try again.',
      ),
    );
    expect(await storedDraftsForAccount(session.scope)).toEqual(before);
    expect(input.value).toBe('New feedback');
  } finally {
    put.mockRestore();
  }
  expect(document.activeElement).toBe(action);
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('New feedback');
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  first.unmount();
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const restored = await openTitleComposer();
  await waitFor(() => expect(restored.value).toBe('New feedback'));
  expect(await queuedOperations()).toEqual([]);
});

test('posting a restored shared property draft in a local brain queues it privately', async () => {
  const body = 'send this';
  await saveCommentDraft(
    await openPropertyDraftSession(),
    {
      id: JSON.stringify(['property', 'doc_01m7p56r9wf3jtg6dpvx1et013', 'title', []]),
      kind: 'property',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      value: { body, mentions: [], visibility: 'shared' },
      targetContext: { key: 'title', path: [] },
    },
    null,
  );
  const revealed: string[] = [];
  onTestFinished(subscribeCommentScopeRequests((scope) => revealed.push(scope)));
  const first = renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const input = await openTitleComposer();
  expect(screen.queryByRole('radio', { name: 'Everyone' })).toBeNull();
  expect(screen.queryByRole('radio', { name: 'Only me' })).toBeNull();
  await waitFor(() => expect(input.value).toBe(body));
  await userEvent.click(screen.getByRole('button', { name: 'Add Comment' }));

  await waitFor(async () =>
    expect(await listCommentOutbox(await openPropertyDraftSession())).toMatchObject([
      {
        operation: { kind: 'create', payload: { body, visibility: 'private' } },
        displayDraft: { body, visibility: 'private' },
      },
    ]),
  );
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  expect(revealed).toEqual(['doc']);

  first.unmount();
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  expect((await openTitleComposer()).value).toBe('');
});

describe.each([
  [
    'while the project finishes opening',
    { phase: 'checking', done: 1, total: 10 },
    'You can comment in a few seconds.',
  ],
  [
    'after the project failed to finish opening',
    {
      phase: 'failed',
      failures: [{ file: 'document.md', mismatch: 'stored-copy' }],
      failureCount: 1,
    },
    "This brain couldn't finish opening, so commenting is off.",
  ],
] as const satisfies ReadonlyArray<readonly [string, BrainOpenState, string]>)(
  'a property comment %s',
  (_name, state, reason) => {
    test('keeps the draft, holds Add Comment with the reason, then posts at the open', async () => {
      act(() => setBrainOpenState(state));
      renderWithI18n(<PropertyCommentButton propertyKey="title" />);
      await userEvent.click(screen.getByRole('button', { name: 'Comment on title' }));
      await userEvent.type(await screen.findByRole('textbox'), 'title needs a date');
      await act(async () => flushCommentDrafts());

      const add = screen.getByRole('button', { name: 'Add Comment' });
      expect(add.getAttribute('aria-disabled')).toBe('true');
      expect(add).toHaveAccessibleDescription(reason);
      expect(screen.getByText(reason)).toBeTruthy();
      await userEvent.click(add, { force: true });
      expect(await queuedBodies()).toEqual([]);
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('title needs a date');

      act(() => setBrainOpenState(BRAIN_OPEN));
      await waitFor(() => expect(add.getAttribute('aria-disabled')).toBeNull());
      await userEvent.click(add);
      await waitFor(async () => expect(await queuedBodies()).toEqual(['title needs a date']));
    });
  },
);

const labels = {
  en: {
    trigger: 'Comment on tags',
    everyone: 'Everyone',
    onlyMe: 'Only me',
    cancel: 'Cancel',
    add: 'Add Comment',
  },
  fr: {
    trigger: 'Commenter tags',
    everyone: 'Tout le monde',
    onlyMe: 'Moi uniquement',
    cancel: 'Annuler',
    add: 'Ajouter un commentaire',
  },
} as const;

async function openComposer(locale: keyof typeof labels) {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  onTestFinished(() => setBrowserBrainEntryAccess(null));
  if (locale === 'fr') i18n.load('fr', french.messages as unknown as Messages);
  i18n.activate(locale);
  const label = labels[locale];
  renderWithI18n(
    <div style={{ display: 'flex', justifyContent: 'flex-end', width: '100%' }}>
      <PropertyCommentButton propertyKey="tags" />
    </div>,
  );
  await userEvent.click(screen.getByRole('button', { name: label.trigger }));
  const popover = (await screen.findByRole('textbox')).closest<HTMLElement>(
    '[data-slot="popover-content"]',
  );
  if (popover === null) throw new Error('composer popover did not open');
  const everyone = screen.getByRole('radio', { name: label.everyone });
  const addComment = screen.getByRole('button', { name: label.add });
  const controls = [
    everyone,
    screen.getByRole('radio', { name: label.onlyMe }),
    screen.getByRole('button', { name: label.cancel }),
    addComment,
  ];
  const box = popover.getBoundingClientRect();
  for (const control of controls) {
    const rect = control.getBoundingClientRect();
    expect(rect.left, control.textContent ?? '').toBeGreaterThanOrEqual(box.left);
    expect(rect.right, control.textContent ?? '').toBeLessThanOrEqual(box.right);
    expect(rect.bottom, control.textContent ?? '').toBeLessThanOrEqual(box.bottom);
  }
  return { everyone, addComment };
}

function middle(el: HTMLElement) {
  const rect = el.getBoundingClientRect();
  return rect.top + rect.height / 2;
}

test('property composer footer fits on one row inside the popover', async () => {
  const { everyone, addComment } = await openComposer('en');
  expect(Math.abs(middle(everyone) - middle(addComment))).toBeLessThan(2);
});

test('property composer footer wraps inside the popover for a longer translation', async () => {
  const { everyone, addComment } = await openComposer('fr');
  expect(middle(addComment)).toBeGreaterThan(middle(everyone));
});
