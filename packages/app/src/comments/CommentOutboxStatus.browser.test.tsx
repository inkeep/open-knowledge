import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import {
  type CommentMention,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { I18nProvider } from '@lingui/react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { i18n } from '@/lib/i18n';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: 'me', branch: 'main' },
}));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('@/components/PageListContext', async (importOriginal) => {
  const { pageListDouble } = await import('@/components/page-list-double.test-helper');
  const pageList = pageListDouble({
    pages: createTargetNamespace('document', ['notes/plan.md']),
  });
  return {
    ...(await importOriginal<typeof import('@/components/PageListContext')>()),
    useOptionalPageList: () => pageList,
  };
});

import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
  updateCommentOutbox,
} from './comment-draft-repository';

const REPLY = 'Ship the pricing page on Thursday.';
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

drainIndexedDbAfterEachTest();

afterEach(() => {
  vi.restoreAllMocks();
});

function Providers({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <CommentOutboxProvider>{children}</CommentOutboxProvider>
    </I18nProvider>
  );
}

test.each(['local', 'Cloud'] as const)(
  'shows a readable pending comment with the expected audience in a %s brain',
  async (brain) => {
    if (brain === 'Cloud') {
      const cloudPage = markPageAsCloudWeb();
      onTestFinished(() => cloudPage.remove());
    }
    fixture.scope = {
      backendId: crypto.randomUUID(),
      brainKey: crypto.randomUUID(),
      principalId: 'me',
      branch: 'main',
    };
    const session = await openCommentDraftSession(fixture.scope);
    const body = 'Hi Jane and Plan';
    const mentions: CommentMention[] = [
      { userId: 'usr_7km2xp9qa4ls', start: 3, end: 7 },
      { kind: 'file', target: 'notes/plan', start: 12, end: 16 },
    ];
    const draft = await saveCommentDraft(
      session,
      { id: 'draft', kind: 'text', docId: 'doc', value: { body, mentions, visibility: 'shared' } },
      null,
    );
    const operationId = crypto.randomUUID();
    await enqueueCommentOperation(
      session,
      'draft',
      draft.record.revision,
      {
        kind: 'create',
        operationId,
        clientCreatedAt: Date.now(),
        payload: {
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
          target: { kind: 'text' },
          visibility: 'shared',
          body: serializeCommentDraft(body, mentions),
        },
      },
      { from: 1, to: 9, text: 'selected' },
    );
    await updateCommentOutbox(session, operationId, (record) => ({
      ...record,
      attempts: 1,
      status: 'attempting',
    }));

    render(<CommentOutboxStatus docId="doc" />, { wrapper: Providers });
    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    const text = card.textContent;
    expect(text).toContain(body);
    expect(text).not.toContain('<@usr_7km2xp9qa4ls>');
    expect(text).not.toContain('[Plan](/notes/plan.md)');
    expect(text).not.toContain('Posting');
    expect(text).not.toContain('Re-place');
    expect(within(card).getByText('“selected”')).toBeTruthy();
    expect(within(card).getByRole('link', { name: 'Plan' }).getAttribute('href')).toContain(
      'notes/plan.md',
    );
    if (brain === 'Cloud') {
      expect(within(card).getByText('Everyone')).toBeTruthy();
    } else {
      expect(within(card).queryByText('Everyone')).toBeNull();
    }
  },
);

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

async function replyThatFailedToPost(body: string, status: 'failed' | 'blocked' = 'failed') {
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: crypto.randomUUID(),
    principalId: 'me',
    branch: 'main',
  };
  const session = await openCommentDraftSession(fixture.scope);
  const draft = await saveCommentDraft(
    session,
    { id: 'reply', kind: 'reply', docId: 'doc', threadId: 'thread', value: { body, mentions: [] } },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body },
  });
  await updateCommentOutbox(session, operationId, (record) => ({
    ...record,
    attempts: 1,
    status,
    lastStatus: 404,
  }));
}

function visibleInstruction(container: HTMLElement): HTMLElement {
  const line = Array.from(container.querySelectorAll<HTMLElement>('[aria-hidden="true"]')).find(
    (element) => MANUAL_COPY_INSTRUCTION.test(element.textContent ?? ''),
  );
  if (line === undefined) throw new Error('no instruction is drawn for copying by hand');
  return line;
}

describe('Copy text on a comment that could not be posted', () => {
  test('a refused copy selects the comment text and says under it how to copy it by hand', async () => {
    const write = clipboardRefuses();
    await replyThatFailedToPost(REPLY);

    render(<CommentOutboxStatus docId="doc" />, { wrapper: Providers });

    const card = await screen.findByRole('article');
    const text = within(card).getByText(REPLY);
    const button = within(card).getByRole('button', { name: 'Copy text' });
    await userEvent.click(button);

    await vi.waitFor(() => expect(window.getSelection()?.toString()).toBe(REPLY));
    expect(write).toHaveBeenCalledWith(REPLY);
    const line = visibleInstruction(card);
    expect(line.checkVisibility()).toBe(true);
    expect(line.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      text.getBoundingClientRect().bottom,
    );
    expect(button).toHaveTextContent("Couldn't copy");
    expect(within(card).getByRole('button', { name: 'Copy text' })).toBe(button);
  });
});

async function outboxStatuses(): Promise<string[]> {
  const session = await openCommentDraftSession(fixture.scope);
  return (await listCommentOutbox(session)).map((record) => record.status);
}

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
      failures: [{ file: 'doc.md', mismatch: 'stored-copy' }],
      failureCount: 1,
    },
    "This brain couldn't finish opening, so commenting is off.",
  ],
] as const satisfies ReadonlyArray<readonly [string, BrainOpenState, string]>)(
  'Try again on a comment that could not be posted %s',
  (_name, state, reason) => {
    afterEach(() => {
      act(() => setBrainOpenState(BRAIN_OPEN));
    });

    test('is held with the reason and leaves the comment as it was, then retries at the open', async () => {
      act(() => setBrainOpenState(state));
      await replyThatFailedToPost(REPLY, 'blocked');

      render(<CommentOutboxStatus docId="doc" />, { wrapper: Providers });

      const card = await screen.findByRole('article');
      const retry = within(card).getByRole('button', { name: 'Try again' });
      expect(retry.getAttribute('aria-disabled')).toBe('true');
      expect(retry).toHaveAccessibleDescription(reason);
      await userEvent.click(retry, { force: true });
      expect(await outboxStatuses()).toEqual(['blocked']);

      act(() => setBrainOpenState(BRAIN_OPEN));
      await waitFor(() => expect(retry.getAttribute('aria-disabled')).toBeNull());
      await userEvent.click(retry);
      await waitFor(async () => expect(await outboxStatuses()).toEqual(['unknown']));
    });
  },
);
