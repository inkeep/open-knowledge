import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { installDesktop, uninstallDesktop } from '@/components/CloudFolderBadge.test-helper';
import { PageListProvider, usePageList } from '@/components/PageListContext';
import { type BrainListing, listBrainEntries } from '@/lib/brain-listing';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  echoThread,
  mountThread,
  receive,
  resetThreadView,
} from './thread-view-socket.test-helper';

vi.mock('@/lib/brain-listing', () => ({ listBrainEntries: vi.fn() }));

const brainPath = '/team/reply-listing';
function listingOf(...docNames: string[]): BrainListing {
  return {
    entries: docNames.map((docName) => ({
      kind: 'document',
      docName,
      docExt: '.md',
      path: `${docName}.md`,
      isSymlink: false,
      canonicalDocName: null,
      targetPath: null,
    })),
    truncated: false,
  };
}

const listing = listingOf('Guide/First', 'Guide/Second');

let refreshListing: () => Promise<unknown> = async () => undefined;

function ListingWitness() {
  const { listed, loading, savedListing, pageMeta, refetch } = usePageList();
  refreshListing = refetch;
  return listed && !loading && !savedListing ? (
    <output aria-label="Listed pages">{[...pageMeta.keys()].sort().join(', ')}</output>
  ) : null;
}

async function listAgain(next: BrainListing, shown: string) {
  vi.mocked(listBrainEntries).mockResolvedValue(next);
  await act(async () => {
    await refreshListing();
  });
  await screen.findByText(shown);
}

function replyChunk(text: string, ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    ts,
  };
}

function mountReply(result: Promise<BrainListing>, events: ThreadEvent[]) {
  switchBrainScope({ brainPath });
  installDesktop(null, { shown: 'cloud' });
  vi.mocked(listBrainEntries).mockReturnValue(result);
  const info = echoThread({ lastSeq: events.length - 1 });
  mountThread(info, events, true, (tree) => (
    <PageListProvider>
      {tree}
      <ListingWitness />
    </PageListProvider>
  ));
  return info;
}

async function openReply(result: Promise<BrainListing>) {
  const text = [
    '[Open first](Guide/First.md)',
    '[Open third](Guide/Third.md)',
    '[Open renamed](Guide/Renamed.md)',
    'Guide/First.md',
    '`Guide/Second.md`',
    '[Full address](https://handbook.example/team/reply-listing/~/Guide/Second.md)',
  ].join('\n\n');
  mountReply(result, [
    { kind: 'user_message', content: 'Link to the first guide.', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    replyChunk(text, 3),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 },
  ]);
  const reply = within(await screen.findByTestId('agent-thread-agent-message'));
  await reply.findByRole('link', { name: 'Full address' });
  return reply;
}

afterEach(() => {
  resetThreadView();
  uninstallDesktop();
});

test('an already visible Cloud reply links its filename when the listing arrives', async ({
  onTestFinished,
}) => {
  const answer = Promise.withResolvers<BrainListing>();
  onTestFinished(() => answer.resolve(listing));
  const reply = await openReply(answer.promise);
  expect(reply.getByText(/Open first/)).toBeVisible();
  expect(reply.queryByRole('link', { name: 'Open first' })).toBeNull();

  answer.resolve(listing);
  await screen.findByText('Guide/First, Guide/Second');
  expect(reply.queryByRole('link', { name: 'Open first' })?.getAttribute('href')).toBe(
    '/team/reply-listing/~/Guide/First.md',
  );
});

test('a listed filename in Cloud reply prose or inline code stays text', async () => {
  const reply = await openReply(Promise.resolve(listing));
  await screen.findByText('Guide/First, Guide/Second');
  for (const filename of ['Guide/First.md', 'Guide/Second.md']) {
    const label = reply.getByText(filename, { exact: true });
    expect(label).toBeVisible();
    expect(label.closest('a, [role="link"]')).toBeNull();
  }
});

test('a focused Cloud reply link keeps focus when another page is listed', async () => {
  const reply = await openReply(Promise.resolve(listing));
  await screen.findByText('Guide/First, Guide/Second');
  const focused = reply.getByRole('link', { name: 'Open first' });
  focused.focus();
  expect(focused).toHaveFocus();

  await listAgain(
    listingOf('Guide/First', 'Guide/Second', 'Guide/Third'),
    'Guide/First, Guide/Second, Guide/Third',
  );
  expect((await reply.findByRole('link', { name: 'Open third' })).getAttribute('href')).toBe(
    '/team/reply-listing/~/Guide/Third.md',
  );
  expect(focused).toHaveFocus();
  expect(focused.getAttribute('href')).toBe('/team/reply-listing/~/Guide/First.md');
});

test('a footnote link in an open Cloud reply links a newly listed page', async () => {
  mountReply(Promise.resolve(listing), [
    { kind: 'user_message', content: 'Cite the third guide.', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    replyChunk('A footnote[^n] points at the third guide.\n\n[^n]: [Annex](Guide/Third.md)', 3),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 },
  ]);
  await screen.findByText('Guide/First, Guide/Second');
  const reply = within(await screen.findByTestId('agent-thread-agent-message'));
  expect(await reply.findByText(/Annex/)).toBeVisible();
  expect(reply.queryByRole('link', { name: 'Annex' })).toBeNull();

  await listAgain(
    listingOf('Guide/First', 'Guide/Second', 'Guide/Third'),
    'Guide/First, Guide/Second, Guide/Third',
  );
  expect((await reply.findByRole('link', { name: 'Annex' })).getAttribute('href')).toBe(
    '/team/reply-listing/~/Guide/Third.md',
  );
});

test('a focused Cloud reply link keeps focus while the reply streams more links beside it', async () => {
  const info = mountReply(Promise.resolve(listing), [
    { kind: 'user_message', content: 'Link to the guides.', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    replyChunk('See [Open first](Guide/First.md) and', 3),
  ]);
  await screen.findByText('Guide/First, Guide/Second');
  const reply = within(await screen.findByTestId('agent-thread-agent-message'));
  const focused = await reply.findByRole('link', { name: 'Open first' });
  focused.focus();
  expect(focused).toHaveFocus();

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 3,
    events: [
      replyChunk(' [Open second](Guide/Second.md) and [Docs](https://docs.example/guide).', 4),
    ],
  });
  expect((await reply.findByRole('link', { name: 'Open second' })).getAttribute('href')).toBe(
    '/team/reply-listing/~/Guide/Second.md',
  );
  expect(reply.getByRole('link', { name: 'Docs' })).toBeVisible();
  expect(focused).toHaveFocus();
});

test('a focused Cloud reply link keeps focus when a page linked beside it is listed', async () => {
  mountReply(Promise.resolve(listing), [
    { kind: 'user_message', content: 'Link to the guides.', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    replyChunk('[Open first](Guide/First.md) and [Open third](Guide/Third.md)', 3),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 },
  ]);
  await screen.findByText('Guide/First, Guide/Second');
  const reply = within(await screen.findByTestId('agent-thread-agent-message'));
  const focused = await reply.findByRole('link', { name: 'Open first' });
  focused.focus();
  expect(focused).toHaveFocus();
  expect(reply.queryByRole('link', { name: 'Open third' })).toBeNull();

  await listAgain(
    listingOf('Guide/First', 'Guide/Second', 'Guide/Third'),
    'Guide/First, Guide/Second, Guide/Third',
  );
  expect((await reply.findByRole('link', { name: 'Open third' })).getAttribute('href')).toBe(
    '/team/reply-listing/~/Guide/Third.md',
  );
  expect(focused).toHaveFocus();
});

test('a reference link in a streaming Cloud reply links when its definition arrives later', async () => {
  const info = mountReply(Promise.resolve(listing), [
    { kind: 'user_message', content: 'Cite the second guide.', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    replyChunk('A note[^n] beside [Open first](Guide/First.md) cites [Annex][a].', 3),
  ]);
  await screen.findByText('Guide/First, Guide/Second');
  const reply = within(await screen.findByTestId('agent-thread-agent-message'));
  const focused = await reply.findByRole('link', { name: 'Open first' });
  focused.focus();
  expect(focused).toHaveFocus();
  expect(reply.getByText(/Annex/)).toBeVisible();
  expect(reply.queryByRole('link', { name: 'Annex' })).toBeNull();

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 3,
    events: [replyChunk('\n\n[^n]: A note.\n\n[a]: Guide/Second.md', 4)],
  });
  expect((await reply.findByRole('link', { name: 'Annex' })).getAttribute('href')).toBe(
    '/team/reply-listing/~/Guide/Second.md',
  );
  expect(focused).toHaveFocus();
});

test('an open Cloud reply moves its link to the renamed filename', async () => {
  const reply = await openReply(Promise.resolve(listing));
  await screen.findByText('Guide/First, Guide/Second');
  expect(reply.getByRole('link', { name: 'Open first' })).toBeVisible();
  expect(reply.queryByRole('link', { name: 'Open renamed' })).toBeNull();

  await listAgain(listingOf('Guide/Renamed', 'Guide/Second'), 'Guide/Renamed, Guide/Second');
  expect((await reply.findByRole('link', { name: 'Open renamed' })).getAttribute('href')).toBe(
    '/team/reply-listing/~/Guide/Renamed.md',
  );
  expect(reply.getByText(/Open first/)).toBeVisible();
  expect(reply.queryByRole('link', { name: 'Open first' })).toBeNull();
});
