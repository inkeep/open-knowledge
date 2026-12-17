import type { CommentMessage, CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Command } from '@/components/ui/command';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommandPaletteCommentResults } from './CommandPaletteCommentResults';

const viewer = vi.hoisted(() => ({
  principal: null as { id: string } | null,
  threads: [] as CommentThread[],
  status: 'ready' as 'ready' | 'cached',
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useOptionalDocumentContext: () =>
    viewer.principal === null ? null : { principal: viewer.principal },
}));
vi.mock('@/comments/v1-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/v1-store')>()),
  useCommentThreads: () => ({
    status: viewer.status,
    threads: viewer.threads,
    refreshing: viewer.status === 'cached',
    failure: null,
  }),
}));

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3302');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

const LOCAL_USER = { id: 'principal-me', name: 'Local User', image: null, email: '' };

const TEAMMATE = { id: 'principal-pip', name: 'Pip', image: null, email: '' };

function messageOf(
  id: string,
  createdBy: CommentMessage['createdBy'],
  actor: CommentMessage['actor'],
  body: string,
): CommentMessage {
  return {
    brainId: BRAIN_ID,
    documentId: 'doc-1',
    id,
    threadId: 'thread-1',
    createdBy,
    actor,
    resolvedDocuments: [],
    resolvedMentions: [],
    body,
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
  };
}

function threadOf(messages: CommentMessage[]): CommentThread {
  const [first] = messages;
  if (first === undefined) throw new Error('a thread needs a message');
  return {
    brainId: BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc-1',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: first.createdBy,
    actor: first.actor,
    status: 'open',
    createdAt: first.createdAt,
    updatedAt: null,
    path: 'Product notes.md',
    passage: null,
    messages,
  };
}

function threadBy(actor: CommentThread['actor']): CommentThread {
  return threadOf([messageOf('message-1', LOCAL_USER, actor, 'Can we make this line shorter?')]);
}

function renderResults(query = '') {
  renderWithI18n(
    <Command>
      <CommandPaletteCommentResults query={query} unavailable={false} onOpenThread={() => {}} />
    </Command>,
  );
}

afterEach(() => {
  viewer.principal = null;
  viewer.threads = [];
  viewer.status = 'ready';
});

test('a search with no match among loaded comments says none match', async () => {
  viewer.threads = [threadBy(null)];
  renderResults('zebra');

  await expect.element(page.getByText('No comments match "zebra".')).toBeVisible();
});

test('a search with no match among comments still being read says they are loading, not that none match', async () => {
  viewer.threads = [threadBy(null)];
  viewer.status = 'cached';
  renderResults('zebra');

  await expect.element(page.getByText('Loading comments')).toBeVisible();
  expect(page.getByText('No comments match "zebra".').query()).toBeNull();
});

test('a comment you wrote lists you as You, as its thread does', async () => {
  viewer.principal = { id: 'principal-me' };
  viewer.threads = [threadBy(null)];
  renderResults();

  const row = page.getByTestId('command-palette-comment-thread-1');
  await expect.element(row).toBeVisible();
  const text = row.element().textContent;
  expect(text).toContain('Can we make this line shorter?');
  expect(text).toContain('You');
  expect(text).not.toContain('Local User');
});

test('a comment your agent wrote keeps its agent label', async () => {
  viewer.principal = { id: 'principal-me' };
  viewer.threads = [threadBy({ name: 'Claude' })];
  renderResults();

  const row = page.getByTestId('command-palette-comment-thread-1');
  await expect.element(row).toBeVisible();
  const text = row.element().textContent;
  expect(text).toContain('Claude');
  expect(text).not.toContain('You');
  expect(text).not.toContain('Local User');
});

test("a teammate's comment keeps the teammate's name", async () => {
  viewer.principal = { id: 'principal-me' };
  viewer.threads = [
    threadOf([messageOf('message-1', TEAMMATE, null, 'Can we make this line shorter?')]),
  ];
  renderResults();

  const row = page.getByTestId('command-palette-comment-thread-1');
  await expect.element(row).toBeVisible();
  const text = row.element().textContent;
  expect(text).toContain('Pip');
  expect(text).not.toContain('You');
});

test('a match in a reply names who wrote that reply, not who started the thread', async () => {
  viewer.principal = { id: 'principal-me' };
  viewer.threads = [
    threadOf([
      messageOf('message-1', LOCAL_USER, null, 'Can we make this line shorter?'),
      messageOf(
        'message-2',
        LOCAL_USER,
        { name: 'Claude' },
        'Try: keeps your team on the same page.',
      ),
    ]),
  ];
  renderResults('same page');

  const row = page.getByTestId('command-palette-comment-thread-1');
  await expect.element(row).toBeVisible();
  const text = row.element().textContent;
  expect(text).toContain('Try: keeps your team on the same page.');
  expect(text).toContain('Claude');
  expect(text).not.toContain('You');
});
