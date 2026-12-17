import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import type { Messages } from '@lingui/core';
import { act, cleanup, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { MIN_DOC_PANEL_WIDTH } from '@/lib/doc-panel-width-store';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  expectScrollingFieldFillsItsBox,
  OVERFLOWING_COMMENT,
} from './comment-composer-geometry.test-helper';

const fixture = vi.hoisted(() => ({
  workspace: 'thread-workspace',
  principal: { id: 'principal-me', displayName: 'Jane Doe', source: 'git_config' } as Record<
    string,
    string
  >,
  identity: { name: 'Curious Rabbit', color: '#C8E0FF', coeditor: 'standalone', tabId: 'tab-1' },
}));
vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => ({
    getInitialRosterThreadIds: () => new Set<string>(),
    getThread: () => null,
    subscribe: () => () => {},
    refreshThreads: async () => [],
  }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: fixture.principal }),
}));
vi.mock('@/presence/identity', () => ({ useIdentity: () => fixture.identity }));
vi.mock('@/lib/server-instance-store', () => ({ useServerInstanceId: () => fixture.workspace }));
vi.mock('@/components/emoji-picker', async () => {
  const { Button } = await import('@/components/ui/base-button');
  return {
    FrimousseEmojiPicker: ({ onSelect }: { onSelect: (emoji: string) => void }) => (
      <Button
        type="button"
        variant="ghost"
        aria-label="Party popper"
        onClick={() => onSelect('🎉')}
      >
        🎉
      </Button>
    ),
  };
});
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));

import {
  colorFromSeed,
  deriveIconColor,
  HUMAN_COLORS,
} from '@inkeep/openknowledge-core/utils/identity';
import { Rabbit } from 'lucide-react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { i18n } from '@/lib/i18n';
import spanish from '@/locales/es/messages.json';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { CommentOutboxProvider } from './CommentOutboxStatus';
import { openCommentDraftSession } from './comment-draft-repository';
import { storeUnreadableDraft } from './stored-comment-draft.test-helper';
import { emitOpenThread, getOpenThread } from './thread-bus';
import { useCommentDraftScope } from './use-comment-draft';
import { V1ThreadCard } from './V1ThreadCard';

function soleMessageThread(): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'private',
    createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        id: 'message-root',
        threadId: 'thread-1',
        createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Root message',
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function renderThreadCard(
  canDeleteThread: boolean,
  thread = soleMessageThread(),
  anchorState: Parameters<typeof V1ThreadCard>[0]['anchorState'] = 'attached',
  active = true,
) {
  const onDeleteMessage = vi.fn(async () => ({ kind: 'applied' as const }));
  const onDeleteThread = vi.fn(async () => ({ kind: 'applied' as const }));
  const { container } = renderWithI18n(
    <CommentOutboxProvider>
      <TooltipProvider>
        <V1ThreadCard
          thread={thread}
          anchorState={anchorState}
          anchorText="Selected passage"
          principalId="principal-me"
          active={active}
          focused={false}
          cardRef={() => {}}
          onDeleteMessage={onDeleteMessage}
          onStatus={async () => ({ kind: 'applied' as const })}
          onDeleteThread={onDeleteThread}
          canDeleteThread={canDeleteThread}
        />
      </TooltipProvider>
    </CommentOutboxProvider>,
  );
  return { container, onDeleteMessage, onDeleteThread };
}

beforeEach(() => {
  fixture.workspace = crypto.randomUUID();
  fixture.principal = { id: 'principal-me', displayName: 'Jane Doe', source: 'git_config' };
});

afterEach(() => {
  act(() => setBrainOpenState(BRAIN_OPEN));
  cleanup();
  emitOpenThread(null);
});

test.each([
  ['shared', null],
  ['private', 'Only me'],
] as const)('a %s Cloud thread shows the audience label %j', (visibility, label) => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderThreadCard(true, { ...soleMessageThread(), visibility });
  expect(screen.getByText('Root message')).toBeTruthy();
  expect(screen.queryByText('Only me')?.textContent ?? null).toBe(label);
});

test('a Cloud thread whose audience this build does not know shows no audience badge', () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderThreadCard(true, { ...soleMessageThread(), visibility: 'workspace' });
  expect(screen.getByText('Root message')).toBeTruthy();
  expect(screen.queryByText('Only me')).toBeNull();
});

test.each([
  [null, 'Pip', 'P', 0],
  [{ name: 'Claude' }, "Pip's Claude", 'Claude icon', 1],
  [{ name: 'Agent' }, "Pip's agent", '', 1],
] as const)(
  'on a Cloud brain, a message written through %o reads %j, with the avatar text %j and %i agent icons',
  (actor, author, avatarText, icons) => {
    const cloudPage = markPageAsCloudWeb();
    onTestFinished(() => cloudPage.remove());
    const thread = soleMessageThread();
    const pip = { userId: 'principal-other', name: 'Pip', image: null, email: '' };
    const message = { ...thread.messages[0], createdBy: pip, actor };
    const { container } = renderThreadCard(false, {
      ...thread,
      createdBy: pip,
      actor,
      messages: [message],
    });
    const avatar = within(container)
      .getByText(exactTextContent(author))
      .closest('[id]')
      ?.parentElement?.querySelector<HTMLElement>('[aria-hidden="true"]');
    if (!avatar) throw new Error('No avatar beside the author header');
    expect([avatar.textContent, avatar.querySelectorAll('svg').length]).toEqual([
      avatarText,
      icons,
    ]);
  },
);

test('a local thread shows context and messages in server order without an audience badge', () => {
  const thread = soleMessageThread();
  thread.messages.push({
    brainId: FIXTURE_BRAIN_ID,
    documentId: thread.documentId,
    id: 'message-reply',
    threadId: thread.id,
    createdBy: { userId: 'principal-other', name: 'Jane Doe', image: null, email: '' },
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body: 'Reply message',
    createdAt: new Date(2000).toISOString(),
    updatedAt: null,
  });
  renderThreadCard(true, thread, 'context-lost');

  expect(screen.queryByText('Only me')).toBeNull();
  expect(screen.getByText('The original text is no longer available.')).toBeTruthy();
  const messages = within(screen.getByRole('list')).getAllByRole('listitem');
  expect(messages.map((item) => item.textContent)).toEqual([
    expect.stringContaining('Root message'),
    expect.stringContaining('Reply message'),
  ]);
  expect(within(messages[0]).getByText('You')).toBeTruthy();
  expect(within(messages[1]).getByText('Jane Doe')).toBeTruthy();
  expect(screen.queryByText('principal-other')).toBeNull();
});

function avatarBeside(item: HTMLElement, author: string): HTMLElement {
  const avatar = within(item)
    .getByText(exactTextContent(author))
    .closest('[id]')
    ?.parentElement?.querySelector<HTMLElement>('[aria-hidden="true"]');
  if (!avatar) throw new Error(`No avatar beside ${author}`);
  return avatar;
}

function shownColor(color: string): string {
  const probe = document.createElement('span');
  probe.style.backgroundColor = color;
  document.body.append(probe);
  onTestFinished(() => probe.remove());
  return getComputedStyle(probe).backgroundColor;
}

test('in a local brain with no git name, your message reads You beside the animal your presence shows', () => {
  fixture.principal = {
    id: 'principal-me',
    displayName: 'Local User',
    displayEmail: 'local-1234@openknowledge.local',
    source: 'synthesized',
  };
  renderThreadCard(true);
  const presenceColor = colorFromSeed('principal-me', HUMAN_COLORS);
  const { container: drawn } = renderWithI18n(
    <Rabbit size={14} color={deriveIconColor(presenceColor)} strokeWidth={1.5} />,
  );

  const message = within(screen.getByRole('list')).getAllByRole('listitem')[0];
  const avatar = avatarBeside(message, 'You');
  const icon = avatar.querySelector('svg');
  expect(avatar.textContent).toBe('');
  expect(icon?.outerHTML).toBe(drawn.querySelector('svg')?.outerHTML);
  expect(icon?.parentElement && getComputedStyle(icon.parentElement).backgroundColor).toBe(
    shownColor(presenceColor),
  );
  expect(screen.queryByText('Local User')).toBeNull();
});

test('with a git name, your message keeps the initial of that name beside You', () => {
  fixture.principal = {
    id: 'principal-me',
    displayName: 'Alex Rivera',
    displayEmail: 'alex@example.com',
    source: 'git_config',
  };
  renderThreadCard(true);

  const message = within(screen.getByRole('list')).getAllByRole('listitem')[0];
  const avatar = avatarBeside(message, 'You');
  expect([avatar.textContent, avatar.querySelectorAll('svg').length]).toEqual(['A', 0]);
});

test('in a local brain, a reply your agent wrote reads the agent’s name alone, not its person’s', () => {
  const thread = soleMessageThread();
  thread.messages.push({
    ...thread.messages[0],
    id: 'message-agent',
    createdBy: { userId: 'principal-me', name: 'Local User', image: null, email: '' },
    actor: { name: 'Claude' },
    body: 'Agent message',
    createdAt: new Date(2000).toISOString(),
  });
  renderThreadCard(true, thread);

  const messages = within(screen.getByRole('list')).getAllByRole('listitem');
  expect(within(messages[1]).getByText(exactTextContent('Claude'))).toBeTruthy();
  expect(within(messages[1]).getByTitle('Claude icon')).toBeTruthy();
  expect(screen.queryByText(/Local User/)).toBeNull();
});

test('on a Cloud brain, a message your agent wrote is headed with your agent’s name above it, not You', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  const thread = soleMessageThread();
  thread.messages.push({
    brainId: FIXTURE_BRAIN_ID,
    documentId: thread.documentId,
    id: 'message-agent',
    threadId: thread.id,
    createdBy: { userId: 'principal-me', name: 'Jane Doe', image: null, email: '' },
    actor: { name: 'Agent' },
    resolvedDocuments: [],
    resolvedMentions: [],
    body: 'Agent message',
    createdAt: new Date(2000).toISOString(),
    updatedAt: null,
  });
  renderThreadCard(true, thread);

  const messages = within(screen.getByRole('list')).getAllByRole('listitem');
  expect(within(messages[0]).getByText('You')).toBeTruthy();
  expect(within(messages[1]).getByText(exactTextContent("Jane Doe's agent"))).toBeTruthy();
  expect(within(messages[1]).queryByText('You')).toBeNull();
  const byline = within(messages[1]).getByText(exactTextContent("Jane Doe's agent"));
  const bubble = within(messages[1]).getByText('Agent message');
  expect(byline.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(bubble.getBoundingClientRect().left).toBeLessThanOrEqual(
    byline.getBoundingClientRect().left,
  );
});

test('on a Cloud brain, a byline names the agent as its person’s, an older one with no person as An agent, and a person with no name as Unknown', () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  const thread = soleMessageThread();
  const reply = (
    id: string,
    createdBy: CommentThread['createdBy'],
    actor: CommentThread['actor'],
  ) => ({
    ...thread.messages[0],
    id,
    createdBy,
    actor,
    body: id,
  });
  renderThreadCard(true, {
    ...thread,
    messages: [
      thread.messages[0],
      reply(
        'through-claude',
        { userId: 'principal-pip', name: 'Pip', image: null, email: '' },
        {
          name: 'Claude',
        },
      ),
      reply(
        'nameless',
        { userId: 'principal-pat', name: '', image: null, email: 'pat@example.com' },
        null,
      ),
      reply('older-agent', null, { name: 'Agent' }),
    ],
  });

  const messages = within(screen.getByRole('list')).getAllByRole('listitem');
  expect(within(messages[1]).getByText(exactTextContent("Pip's Claude"))).toBeTruthy();
  expect(within(messages[1]).getByTitle('Claude icon')).toBeTruthy();
  expect(within(messages[2]).getByText(exactTextContent('Unknown'))).toBeTruthy();
  expect(within(messages[2]).queryByText(/pat@example\.com/)).toBeNull();
  expect(within(messages[3]).getByText(exactTextContent('An agent'))).toBeTruthy();
});

test('on a Cloud brain, an agent message byline follows the active language', () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  i18n.load('es', spanish.messages as unknown as Messages);
  act(() => i18n.activate('es'));
  onTestFinished(() => act(() => i18n.activate('en')));
  const thread = soleMessageThread();
  renderThreadCard(true, {
    ...thread,
    messages: [
      thread.messages[0],
      {
        ...thread.messages[0],
        id: 'through-claude',
        createdBy: { userId: 'principal-pip', name: 'Pip', image: null, email: '' },
        actor: { name: 'Claude' },
        body: 'through-claude',
      },
    ],
  });

  const messages = within(screen.getByRole('list')).getAllByRole('listitem');
  expect(within(messages[1]).getByText(exactTextContent('Claude de Pip'))).toBeTruthy();
});

test('edit and delete follow the credited person, and a private thread you can read is yours to delete', () => {
  const me = { userId: 'principal-me', name: 'Jane Doe', image: null, email: '' };
  const someone = { userId: 'principal-original', name: 'Original Author', image: null, email: '' };
  const thread = soleMessageThread();
  const imported = {
    ...thread,
    createdBy: someone,
    messages: [{ ...thread.messages[0], createdBy: someone }],
  };
  renderThreadCard(true, imported);
  expect(screen.getAllByRole('button', { name: 'Delete thread' })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Edit message' })).toBeNull();
  cleanup();

  renderThreadCard(true, {
    ...thread,
    visibility: 'shared',
    createdBy: me,
    actor: { name: 'Agent' },
    messages: [{ ...thread.messages[0], createdBy: me, actor: { name: 'Agent' } }],
  });
  expect(screen.getAllByRole('button', { name: 'Delete thread' })).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'Edit message' })).toHaveLength(1);
});

test('a shared thread credited to someone else offers no thread delete', () => {
  const someone = { userId: 'principal-original', name: 'Original Author', image: null, email: '' };
  const thread = soleMessageThread();
  renderThreadCard(true, {
    ...thread,
    visibility: 'shared',
    createdBy: someone,
    messages: [{ ...thread.messages[0], createdBy: someone }],
  });
  expect(screen.queryByRole('button', { name: 'Delete thread' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit message' })).toBeNull();
});

test('deleting the only message of a thread deletes the thread', async () => {
  const { onDeleteMessage, onDeleteThread } = renderThreadCard(true);
  expect(screen.getAllByRole('button', { name: 'Delete thread' })).toHaveLength(1);

  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));

  expect(screen.queryByRole('button', { name: 'Delete message' })).toBeNull();
  const editCard = screen.getByRole('textbox', { name: 'Edit message' }).closest('li');
  if (!editCard) throw new Error('The edit field is not inside its message');
  await userEvent.click(within(editCard).getByRole('button', { name: 'Delete thread' }));
  await waitFor(() => expect(onDeleteThread).toHaveBeenCalledOnce());
  expect(onDeleteMessage).not.toHaveBeenCalled();
});

test('offers no delete while editing the only message of a thread the viewer cannot delete', async () => {
  renderThreadCard(false);

  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));

  expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Delete message' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Delete thread' })).toBeNull();
});

async function renderUnreadableDraft(
  kind: 'edit' | 'reply',
  thread = soleMessageThread(),
  active = true,
) {
  setBrowserBrainId(crypto.randomUUID());
  onTestFinished(() => setBrowserBrainId(null));
  const { result } = renderHook(useCommentDraftScope);
  if (!result.current) throw new Error('The comment draft scope did not resolve');
  await storeUnreadableDraft(await openCommentDraftSession(result.current), {
    kind,
    id: kind === 'edit' ? `edit:${thread.messages[0].id}` : `reply:${thread.id}`,
    docId: thread.documentId,
  });
  renderThreadCard(true, thread, 'attached', active);
  if (kind === 'edit') await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  return screen.findByRole('button', { name: 'Set draft aside' });
}

async function setAsideWithKeyboard(action: HTMLElement) {
  act(() => action.focus());
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(action.isConnected).toBe(false));
}

test.each([
  ['edit', 'Edit message'],
  ['reply', 'Reply'],
] as const)(
  'setting aside an unreadable %s draft returns focus to its own composer',
  async (kind, label) => {
    await setAsideWithKeyboard(await renderUnreadableDraft(kind));
    await expect.element(page.getByRole('textbox', { name: label })).toHaveFocus();
  },
);

test.each([
  ['resolved', true],
  ['open', false],
] as const)(
  'setting aside an unreadable reply focuses the %s thread when its composer is hidden',
  async (status, active) => {
    const action = await renderUnreadableDraft('reply', { ...soleMessageThread(), status }, active);
    expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull();
    await setAsideWithKeyboard(action);
    await expect.element(page.getByRole('article')).toHaveFocus();
  },
);

test.each(['Cancel', 'Save'])(
  'leaving the edit composer with %s and no change returns focus to Edit message',
  async (exit) => {
    renderThreadCard(true);
    await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    const editField = screen.getByRole('textbox', { name: 'Edit message' });
    await waitFor(() => expect(editField.textContent).toBe('Root message'));

    await userEvent.click(screen.getByRole('button', { name: exit }));

    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit message' })),
    );
  },
);

test('an emoji picked from the edit footer goes into the message being edited', async () => {
  renderThreadCard(true);
  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  const editField = screen.getByRole('textbox', { name: 'Edit message' });
  const replyField = screen.getByRole('textbox', { name: 'Reply' });
  await waitFor(() => expect(editField.textContent).toBe('Root message'));
  const message = editField.closest('li');
  if (!message) throw new Error('The edit field is not inside its message');

  await userEvent.click(within(message).getByRole('button', { name: 'Emoji' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Party popper' }));

  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Emoji picker' })).toBeNull());
  await waitFor(() => expect(editField.textContent).toContain('🎉'));
  expect(replyField.textContent).not.toContain('🎉');
  await waitFor(() => expect(editField.contains(document.activeElement)).toBe(true));
});

test('a long message being edited scrolls inside the full width of its box, clear of every control', async () => {
  renderThreadCard(true);
  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  const field = screen.getByRole('textbox', { name: 'Edit message' });
  await userEvent.fill(field, OVERFLOWING_COMMENT);
  await waitFor(() => expect(field.textContent).toContain('Line 24 of a comment'));
  const message = field.closest('li');
  if (!message) throw new Error('The edit field is not inside its message');
  expectScrollingFieldFillsItsBox(field, message);
});

test('a click on the reply box around its text puts the caret in the reply and leaves the thread as it was', async () => {
  renderThreadCard(true);
  const field = screen.getByRole('textbox', { name: 'Reply' });
  const actionRow = screen.getByRole('button', { name: 'Reply' }).parentElement;
  if (!actionRow) throw new Error('The send button has no action row');
  expect(getOpenThread()).toBeNull();

  const { height } = actionRow.getBoundingClientRect();
  await page.elementLocator(actionRow).click({ position: { x: 4, y: height / 2 } });

  await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
  expect(getOpenThread()).toBeNull();
});

test('a long reply scrolls inside the full width of its box, above its emoji and send buttons', async () => {
  renderThreadCard(true);
  const field = screen.getByRole('textbox', { name: 'Reply' });
  await userEvent.fill(field, OVERFLOWING_COMMENT);
  await waitFor(() => expect(field.textContent).toContain('Line 24 of a comment'));
  const card = field.closest('article');
  if (!card) throw new Error('The reply field is not inside its thread card');
  expect(within(card).getByRole('button', { name: 'Reply' })).toBeTruthy();
  expectScrollingFieldFillsItsBox(field, card);
});

function renderLostCard(
  quote: string | undefined,
  anchorState: 'context-lost' | 'ambiguous' = 'context-lost',
) {
  renderWithI18n(
    <CommentOutboxProvider>
      <TooltipProvider>
        <V1ThreadCard
          thread={{
            ...soleMessageThread(),
            target: { kind: 'text', quote: quote ?? null, prefix: null, suffix: null },
          }}
          anchorState={anchorState}
          anchorText={null}
          principalId="principal-me"
          active={false}
          focused={false}
          cardRef={() => {}}
          onDeleteMessage={async () => ({ kind: 'applied' as const })}
          onStatus={async () => ({ kind: 'applied' as const })}
          onDeleteThread={async () => ({ kind: 'applied' as const })}
          onReattach={async () => ({ kind: 'applied' as const })}
        />
      </TooltipProvider>
    </CommentOutboxProvider>,
  );
}

test('a context-lost thread shows its whole stored quote as text no longer in the page', () => {
  const quote = Array.from(
    { length: 12 },
    (_, index) => `Sentence ${index + 1} of the passage that was rewritten away.`,
  ).join(' ');
  renderLostCard(quote);

  const shown = screen.getByText(`“${quote}”`);
  expect(shown.scrollHeight).toBeLessThanOrEqual(shown.clientHeight);
  expect(screen.getByText('This text is no longer in the page.')).toBeTruthy();
  expect(screen.queryByText('The original text is no longer available.')).toBeNull();
  expect(screen.queryByRole('button', { name: `“${quote}”` })).toBeNull();
  expect(screen.getByRole('button', { name: 'Re-place on selected text' })).toBeTruthy();
});

test('a context-lost thread with no stored quote says the original text is unavailable', () => {
  renderLostCard(undefined);

  expect(screen.getByText('The original text is no longer available.')).toBeTruthy();
  expect(screen.queryByText('This text is no longer in the page.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Re-place on selected text' })).toBeTruthy();
});

test('a thread whose text now appears more than once says so instead of calling it gone', () => {
  renderLostCard('the repeated sentence', 'ambiguous');

  expect(screen.getByText('This text now appears more than once in the page.')).toBeTruthy();
  expect(screen.getByText('“the repeated sentence”')).toBeTruthy();
  expect(screen.queryByText('This text is no longer in the page.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Re-place on selected text' })).toBeTruthy();
});

const CHECKING: BrainOpenState = { phase: 'checking', done: 1, total: 10 };
const FAILED: BrainOpenState = {
  phase: 'failed',
  failures: [{ file: 'handbook/notes.md', mismatch: 'stored-copy' }],
  failureCount: 1,
};

function renderWritableCard() {
  const writes = {
    onStatus: vi.fn(async () => ({ kind: 'applied' as const })),
    onDeleteThread: vi.fn(async () => ({ kind: 'applied' as const })),
  };
  renderWithI18n(
    <CommentOutboxProvider>
      <TooltipProvider>
        <V1ThreadCard
          thread={soleMessageThread()}
          anchorState="attached"
          anchorText="Selected passage"
          principalId="principal-me"
          active
          focused={false}
          cardRef={() => {}}
          onDeleteMessage={async () => ({ kind: 'applied' as const })}
          canDeleteThread
          {...writes}
        />
      </TooltipProvider>
    </CommentOutboxProvider>,
  );
  return writes;
}

describe.each([
  ['while the project finishes opening', CHECKING, 'You can comment in a few seconds.'],
  [
    'after the project failed to finish opening',
    FAILED,
    "This brain couldn't finish opening, so commenting is off.",
  ],
] as const)('a thread %s', (_name, state, reason) => {
  test('shows its messages, holds resolve, delete, edit and reply with the reason, then takes them at the open', async () => {
    act(() => setBrainOpenState(state));
    const writes = renderWritableCard();
    expect(screen.getByText('Root message')).toBeTruthy();

    for (const name of ['Resolve', 'Delete thread', 'Edit message']) {
      const control = screen.getByRole('button', { name });
      expect(control.getAttribute('aria-disabled')).toBe('true');
      expect(control).toHaveAccessibleDescription(reason);
      await userEvent.click(control, { force: true });
    }
    expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull();

    await userEvent.click(screen.getByRole('textbox', { name: 'Reply' }));
    await userEvent.keyboard('Still checking this');
    const send = screen.getByRole('button', { name: 'Reply' });
    await waitFor(() => expect(send.getAttribute('aria-disabled')).toBe('true'));
    expect(send).toHaveAccessibleDescription(reason);
    await userEvent.click(send, { force: true });
    await userEvent.click(screen.getByRole('textbox', { name: 'Reply' }));
    await userEvent.keyboard('{Enter}');

    expect(writes.onStatus).not.toHaveBeenCalled();
    expect(writes.onDeleteThread).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Reply' }).textContent).toContain(
      'Still checking this',
    );

    act(() => setBrainOpenState(BRAIN_OPEN));
    const resolve = screen.getByRole('button', { name: 'Resolve' });
    await waitFor(() => expect(resolve.getAttribute('aria-disabled')).toBeNull());
    await userEvent.click(resolve);
    await waitFor(() => expect(writes.onStatus).toHaveBeenCalledWith('resolved'));
  });
});

describe('people mentioned in a comment', () => {
  const departed = 'usr_janedoe00001';
  const neverSeen = 'usr_neverseen001';

  afterEach(async () => {
    const { __resetMentionDirectoryForTests } = await import('@/editor/mentions/mention-discovery');
    const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
    const { setCommentsAvailable } = await import('./provider');
    vi.unstubAllGlobals();
    __resetMentionDirectoryForTests();
    setBrowserBrainId(null);
    setCommentsAvailable(false);
  });

  test('someone who left keeps their name marked Deactivated, and an ID the brain never saw reads as Unknown user', async () => {
    const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
    const { setCommentsAvailable } = await import('./provider');
    setBrowserBrainId('project-comment-mentions');
    setCommentsAvailable(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          candidates: [],
          people: [{ userId: departed, displayName: 'Jane Doe', removed: true }],
          peopleComplete: false,
        }),
      ),
    );
    const thread = soleMessageThread();
    renderWithI18n(
      <CommentOutboxProvider>
        <TooltipProvider>
          <V1ThreadCard
            thread={{
              ...thread,
              messages: [
                {
                  ...thread.messages[0],
                  body: `Ask <@${departed}> and <@${neverSeen}>`,
                  resolvedMentions: [
                    { userId: departed, name: 'Jane Doe', image: null, email: '' },
                    { userId: neverSeen, name: '', image: null, email: '' },
                  ],
                },
              ],
            }}
            anchorState="attached"
            anchorText="Selected passage"
            principalId="principal-me"
            active
            focused={false}
            cardRef={() => {}}
            onDeleteMessage={async () => ({ kind: 'applied' as const })}
            onStatus={async () => ({ kind: 'applied' as const })}
            onDeleteThread={async () => ({ kind: 'applied' as const })}
          />
        </TooltipProvider>
      </CommentOutboxProvider>,
    );

    const chip = (userId: string) =>
      document.querySelector(`[data-user-mention][data-user-id="${userId}"]`);
    await waitFor(() => expect(chip(departed)?.textContent).toBe('Jane Doe Deactivated'));
    expect(chip(departed)?.getAttribute('data-deactivated')).toBe('true');
    expect(chip(neverSeen)?.textContent).toBe('Unknown user');
    expect(chip(neverSeen)?.getAttribute('data-deactivated')).toBe('false');
    expect(document.body.textContent).not.toContain(neverSeen);
  });

  test('on a Cloud brain, someone who left the workspace is named and marked Deactivated from the workspace member read', async () => {
    const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
    const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');
    const { setCommentsAvailable } = await import('./provider');
    const { brainMemberPage } = await import('@/lib/data/brain-member-page.test-helper');
    const { publicApiError } = await import('@/test-utils/brain-api-fetch.test-helper');
    const workspaceId = 'workspace-comment-mentions';
    const brainId = 'brn_01m9cloudmention000000000';
    const meta = markPageAsCloudWeb();
    onTestFinished(() => {
      meta.remove();
      switchBrainScope({ brainPath: null });
    });
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: window.location.origin, accountId: 'account-a' },
        workspaceId,
        brainId,
      },
      name: 'Cloud notes',
    } as Parameters<typeof enterBrain>[0]);
    setBrowserBrainId(brainId);
    setCommentsAvailable(true);
    const memberReads: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const { pathname } = new URL(String(input instanceof Request ? input.url : input));
        if (pathname.endsWith('/members')) return Response.json(brainMemberPage([]));
        if (pathname.startsWith(`/v1/workspaces/${workspaceId}/members/`)) {
          memberReads.push(pathname);
          return pathname.endsWith(departed)
            ? Response.json({
                user: {
                  userId: departed,
                  name: 'Jane Doe',
                  image: null,
                  email: 'jane@example.com',
                },
                role: 'member',
                status: 'removed',
                removedAt: '2026-11-01T00:00:00.000Z',
                createdAt: '2026-09-01T00:00:00.000Z',
                updatedAt: '2026-11-01T00:00:00.000Z',
                capabilities: {
                  changeRole: { allowed: false, reasons: ['member_removed'], assignableRoles: [] },
                  remove: { allowed: false, reasons: ['member_removed'] },
                },
              })
            : publicApiError(404, 'NOT_FOUND', 'Person not found');
        }
        throw new Error(`unexpected request to ${pathname}`);
      }),
    );
    const thread = soleMessageThread();
    renderWithI18n(
      <CommentOutboxProvider>
        <TooltipProvider>
          <V1ThreadCard
            thread={{
              ...thread,
              messages: [
                {
                  ...thread.messages[0],
                  body: `Ask <@${departed}> and <@${neverSeen}>`,
                  resolvedMentions: [
                    { userId: departed, name: 'Jane Doe', image: null, email: '' },
                    { userId: neverSeen, name: '', image: null, email: '' },
                  ],
                },
              ],
            }}
            anchorState="attached"
            anchorText="Selected passage"
            principalId="principal-me"
            active
            focused={false}
            cardRef={() => {}}
            onDeleteMessage={async () => ({ kind: 'applied' as const })}
            onStatus={async () => ({ kind: 'applied' as const })}
            onDeleteThread={async () => ({ kind: 'applied' as const })}
          />
        </TooltipProvider>
      </CommentOutboxProvider>,
    );

    const chip = (userId: string) =>
      document.querySelector(`[data-user-mention][data-user-id="${userId}"]`);
    await waitFor(() => expect(chip(departed)?.textContent).toBe('Jane Doe Deactivated'));
    expect(chip(departed)?.getAttribute('data-deactivated')).toBe('true');
    await waitFor(() => expect(chip(neverSeen)?.textContent).toBe('Unknown user'));
    expect(new Set(memberReads)).toEqual(
      new Set([
        `/v1/workspaces/${workspaceId}/members/${departed}`,
        `/v1/workspaces/${workspaceId}/members/${neverSeen}`,
      ]),
    );
  });
});

function effectiveOpacity(element: Element): number {
  let opacity = 1;
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity);
  }
  return opacity;
}

test('a code block in a comment reads like agent chat and keeps all of its text', async () => {
  const longLine = `const route = "${'segment/'.repeat(40)}";`;
  const thread = soleMessageThread();
  thread.messages[0].body = `Try this:\n\n\`\`\`\`md\n\`\`\`ts\nconst inner = 1;\n\`\`\`\n${longLine}\n\`\`\`\``;
  renderThreadCard(true, thread);

  const block = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-streamdown="code-block"]');
    if (found === null) throw new Error('waiting for the chat code block');
    return found;
  });

  expect(block.textContent).toContain('```ts');
  expect(block.textContent).toContain(longLine);
  expect(document.querySelectorAll('[data-streamdown="code-block"]')).toHaveLength(1);
  expect(within(block).getByRole('button', { name: /copy/i })).toBeTruthy();
  const body = block.querySelector<HTMLElement>('[data-streamdown="code-block-body"]');
  if (body === null) throw new Error('the code block has no body');
  expect(body.scrollWidth).toBeGreaterThan(body.clientWidth);
});

test('an empty code block in your message keeps a readable width', async () => {
  const thread = soleMessageThread();
  thread.messages[0].body = '```ts\n```';
  renderThreadCard(true, thread);

  const block = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-streamdown="code-block"]');
    if (found === null) throw new Error('waiting for the chat code block');
    return found;
  });

  const list = screen.getByRole('list').getBoundingClientRect();
  expect(block.getBoundingClientRect().width).toBeGreaterThan(list.width / 2);
});

test("your message lines up with a teammate's on the left", () => {
  const thread = soleMessageThread();
  thread.messages[0].body = 'Mine';
  thread.messages.push({
    brainId: FIXTURE_BRAIN_ID,
    documentId: thread.documentId,
    id: 'message-teammate',
    threadId: thread.id,
    createdBy: { userId: 'principal-other', name: 'Jane Doe', image: null, email: '' },
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body: 'Theirs',
    createdAt: new Date(2000).toISOString(),
    updatedAt: null,
  });
  renderThreadCard(true, thread);

  const list = screen.getByRole('list').getBoundingClientRect();
  const mine = screen.getByText('Mine').getBoundingClientRect();
  const theirs = screen.getByText('Theirs').getBoundingClientRect();

  expect(Math.abs(mine.left - list.left)).toBeLessThan(1);
  expect(Math.abs(theirs.left - list.left)).toBeLessThan(1);
});

function horizontalClientBounds(element: HTMLElement) {
  const left = element.getBoundingClientRect().left + element.clientLeft;
  return { left, right: left + element.clientWidth };
}

function expectUnclippedText(element: HTMLElement, container: HTMLElement, message: string) {
  let { left, right } = horizontalClientBounds(container);
  const range = document.createRange();
  range.selectNodeContents(element);
  const text = range.getBoundingClientRect();
  expect(text.width).toBeGreaterThan(0);

  for (
    let node: HTMLElement | null = element;
    node !== null && node !== container;
    node = node.parentElement
  ) {
    const style = getComputedStyle(node);
    if (
      style.overflowX === 'visible' ||
      style.display === 'inline' ||
      style.display === 'contents'
    ) {
      continue;
    }
    const clip = horizontalClientBounds(node);
    left = Math.max(left, clip.left);
    right = Math.min(right, clip.right);
  }
  expect(Math.max(left - text.left, text.right - right, 0), message).toBeLessThanOrEqual(1);
}

test.each([
  { size: 'short', person: 'Pip', author: "Pip's agent" },
  {
    size: 'long',
    person: 'Willow Ridge Documentation Archive',
    author: "Willow Ridge Documentation Archive's agent",
  },
])(
  'keeps the full posting time visible in the Comments panel with a $size author name',
  async ({ person, author }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(new Date(2026, 8, 15, 12));
    const cloudPage = markPageAsCloudWeb();
    onTestFinished(() => cloudPage.remove());

    const createdAt = new Date(2026, 8, 14, 10, 43);
    const posting = {
      createdBy: { userId: 'principal-other', name: person, image: null, email: '' },
      actor: { name: 'Agent' },
      createdAt: createdAt.toISOString(),
      updatedAt: null,
    };
    const thread = soleMessageThread();
    const { container } = renderThreadCard(false, {
      ...thread,
      ...posting,
      visibility: 'shared',
      messages: [{ ...thread.messages[0], ...posting }],
    });

    container.style.width = `${MIN_DOC_PANEL_WIDTH}px`;
    await document.fonts.ready;

    const card = within(container).getByRole('article');
    expect(within(card).getByText(exactTextContent(author))).toBeInTheDocument();
    const time = within(card).getByRole('time');
    expect(time).toHaveAttribute('datetime', posting.createdAt);

    expectUnclippedText(time, container, 'clipped posting time in CSS pixels');
  },
);

test.each([
  { size: 'short', person: 'Pip', author: "Pip's agent", wraps: false },
  {
    size: 'long',
    person: 'Willow Ridge Documentation Archive',
    author: "Willow Ridge Documentation Archive's agent",
    wraps: true,
  },
])(
  'keeps the avatar beside the first line of a $size author header in the Comments panel',
  async ({ person, author, wraps }) => {
    const cloudPage = markPageAsCloudWeb();
    onTestFinished(() => cloudPage.remove());

    const thread = soleMessageThread();
    const message = {
      ...thread.messages[0],
      createdBy: { userId: 'principal-other', name: person, image: null, email: '' },
      actor: { name: 'Agent' },
    };
    const { container } = renderThreadCard(false, {
      ...thread,
      createdBy: message.createdBy,
      actor: message.actor,
      visibility: 'shared',
      messages: [message],
    });
    container.style.width = `${MIN_DOC_PANEL_WIDTH}px`;
    await document.fonts.ready;

    const card = within(container).getByRole('article');
    const name = within(card).getByText(exactTextContent(author));
    const firstLine = name.getClientRects()[0];
    const time = within(card).getByRole('time').getBoundingClientRect();
    expect(time.top >= firstLine.bottom).toBe(wraps);

    const avatar = name
      .closest('[id]')
      ?.parentElement?.querySelector<HTMLElement>('[aria-hidden="true"]');
    if (!avatar) throw new Error('No avatar beside the author header');
    const avatarBox = avatar.getBoundingClientRect();
    const avatarCenter = avatarBox.top + avatarBox.height / 2;
    const firstLineCenter = firstLine.top + firstLine.height / 2;
    expect(
      Math.abs(avatarCenter - firstLineCenter),
      'avatar center offset from the first line center in CSS pixels',
    ).toBeLessThanOrEqual(firstLine.height / 4);
  },
);

test('hovering a card shows its thread actions, and hovering your message shows Edit', async () => {
  renderThreadCard(true);
  await page.elementLocator(document.body).hover({ position: { x: 0, y: 0 } });
  const resolve = screen.getByRole('button', { name: 'Resolve' });
  const edit = screen.getByRole('button', { name: 'Edit message' });
  await expect.poll(() => [effectiveOpacity(resolve), effectiveOpacity(edit)]).toEqual([0, 0]);

  await page.elementLocator(screen.getByText('Selected passage', { exact: false })).hover();
  await expect.poll(() => effectiveOpacity(resolve)).toBe(1);

  await page.elementLocator(screen.getByText('Root message')).hover();
  await expect.poll(() => effectiveOpacity(edit)).toBe(1);
});

test('the edit button on your message shows when it takes keyboard focus', async () => {
  renderThreadCard(true);
  await page.elementLocator(document.body).hover({ position: { x: 0, y: 0 } });
  const edit = screen.getByRole('button', { name: 'Edit message' });
  await expect.poll(() => effectiveOpacity(edit)).toBe(0);

  act(() => edit.focus());

  await expect.poll(() => effectiveOpacity(edit)).toBe(1);
});

async function emulateNoHover(): Promise<void> {
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(hover: none)').matches).toBe(true);
}

function tappable(element: Element): boolean {
  const box = element.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return hit !== null && element.contains(hit);
}

function overlaps(a: DOMRect, b: DOMRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function ResolvableDocumentCard() {
  const [status, setStatus] = useState<CommentThread['status']>('open');
  return (
    <CommentOutboxProvider>
      <TooltipProvider>
        <V1ThreadCard
          thread={{
            ...soleMessageThread(),
            visibility: 'shared',
            target: { kind: 'document' },
            status,
          }}
          anchorState="attached"
          anchorText={null}
          principalId="principal-me"
          active
          focused={false}
          cardRef={() => {}}
          onDeleteMessage={async () => ({ kind: 'applied' as const })}
          onStatus={async (next) => {
            setStatus(next);
            return { kind: 'applied' as const };
          }}
          onDeleteThread={async () => ({ kind: 'applied' as const })}
          canDeleteThread
        />
      </TooltipProvider>
    </CommentOutboxProvider>
  );
}

test('resolving and reopening a shared page comment from the keyboard keeps focus on the button', async () => {
  renderWithI18n(<ResolvableDocumentCard />);
  const resolve = screen.getByRole('button', { name: 'Resolve' });
  resolve.focus();
  await userEvent.keyboard('{Enter}');

  const reopen = await screen.findByRole('button', { name: 'Reopen' });
  expect(document.activeElement).toBe(reopen);
  await userEvent.keyboard('{Enter}');

  const resolveAgain = await screen.findByRole('button', { name: 'Resolve' });
  expect(document.activeElement).toBe(resolveAgain);
});

test('on a touch screen the selected card shows its actions beside its quote, clear of the text', async () => {
  await emulateNoHover();
  const thread = soleMessageThread();
  thread.messages.push({
    ...thread.messages[0],
    id: 'message-reply',
    body: 'My reply',
    createdAt: new Date(2000).toISOString(),
  });
  const { container } = renderThreadCard(true, thread);
  container.style.width = `${MIN_DOC_PANEL_WIDTH}px`;

  const resolveButton = screen.getByRole('button', { name: 'Resolve' });
  const resolve = resolveButton.getBoundingClientRect();
  const quote = screen.getByText('“Selected passage”').getBoundingClientRect();
  expect(tappable(resolveButton)).toBe(true);
  expect(overlaps(resolve, quote)).toBe(false);
  expect(Math.abs(resolve.top - quote.top)).toBeLessThan(resolve.height);

  const [, replyEdit] = screen.getAllByRole('button', { name: 'Edit message' });
  const replyText = screen.getByText('My reply').getBoundingClientRect();
  const replyEditBox = replyEdit.getBoundingClientRect();
  expect(tappable(replyEdit)).toBe(true);
  expect(replyEditBox.bottom).toBeLessThanOrEqual(replyText.top);
});

test('on a touch screen a selected page comment shows its actions above its message', async () => {
  await emulateNoHover();
  renderWithI18n(<ResolvableDocumentCard />);

  const resolve = screen.getByRole('button', { name: 'Resolve' });
  const message = screen.getByText('Root message').getBoundingClientRect();
  expect(tappable(resolve)).toBe(true);
  expect(resolve.getBoundingClientRect().bottom).toBeLessThanOrEqual(message.top);
});

test('on a touch screen a card that is not selected keeps its actions out of sight until one takes keyboard focus', async () => {
  await emulateNoHover();
  renderThreadCard(true, soleMessageThread(), 'attached', false);

  const resolve = screen.getByRole('button', { name: 'Resolve' });
  expect(tappable(resolve)).toBe(false);

  act(() => resolve.focus());

  await expect.poll(() => tappable(resolve)).toBe(true);
});

test('keeps a fitting author name readable beside a posting time in the Comments panel', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());

  const author = "Willow Ridge Archive's agent";
  const thread = soleMessageThread();
  const message = {
    ...thread.messages[0],
    createdBy: { userId: 'principal-other', name: 'Willow Ridge Archive', image: null, email: '' },
    actor: { name: 'Agent' },
  };
  const { container } = renderThreadCard(false, {
    ...thread,
    createdBy: message.createdBy,
    actor: message.actor,
    visibility: 'shared',
    messages: [message],
  });
  container.style.width = `${MIN_DOC_PANEL_WIDTH}px`;
  await document.fonts.ready;

  const card = within(container).getByRole('article');
  expect(within(card).getByRole('time')).toHaveAttribute('datetime', message.createdAt);
  const name = within(card).getByText(exactTextContent(author));
  expectUnclippedText(name, container, 'clipped author name in CSS pixels');
});
