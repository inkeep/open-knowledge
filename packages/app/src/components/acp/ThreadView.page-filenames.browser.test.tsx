import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { installDesktop, uninstallDesktop } from '@/components/CloudFolderBadge.test-helper';
import { PageListProvider, usePageList } from '@/components/PageListContext';
import { listBrainEntries } from '@/lib/brain-listing';
import { switchBrainScope } from '@/lib/brain-scope';
import { echoThread, mountThread, resetThreadView } from './thread-view-socket.test-helper';

vi.mock('@/lib/brain-listing', () => ({ listBrainEntries: vi.fn() }));

const brainPath = '/team/handbook';
const address = 'https://handbook.example/team/handbook/~/Guide/Day%20One';

function page(docName: string, docExt: string): DocumentListEntry {
  return {
    kind: 'document',
    docName,
    docExt,
    path: `${docName}${docExt}`,
    isSymlink: false,
    canonicalDocName: null,
    targetPath: null,
  };
}

function ListedThread({ children }: { children: ReactNode }) {
  const listing = usePageList();
  if (listing.error !== null) throw new Error(listing.error);
  return listing.listed && !listing.loading && listing.pages.has('Guide/Day One') ? children : null;
}

async function reply(shown: 'local' | 'cloud' = 'cloud') {
  switchBrainScope({ brainPath: shown === 'cloud' ? brainPath : null });
  installDesktop(null, { shown });
  vi.mocked(listBrainEntries).mockResolvedValue({
    entries: [
      page('Guide/Day One', '.md'),
      page('Guide/Examples', '.mdx'),
      page('Guide/Agenda', '.md'),
      page('Archive/Agenda', '.md'),
    ],
    truncated: false,
  });
  const text = [
    '[Day One](Guide/Day%20One.md)',
    '[Examples](Guide/Examples.mdx)',
    '[Wrong extension](Guide/Examples.md)',
    '[Missing](Guide/Missing.md)',
    '[Agenda](Agenda.md)',
    '[Nested examples](Examples.mdx)',
    '`Guide/Day One.md`',
    `[Exact address](${address})`,
    `[Suffixed address](${address}.md)`,
  ].join('\n\n');
  const events: ThreadEvent[] = [
    { kind: 'user_message', content: 'Link to the pages.', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    {
      kind: 'session_update',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      ts: 3,
    },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 },
  ];
  mountThread(echoThread({ lastSeq: events.length - 1 }), events, true, (tree) => (
    <PageListProvider>
      <ListedThread>{tree}</ListedThread>
    </PageListProvider>
  ));
  const message = within(await screen.findByTestId('agent-thread-agent-message'));
  await message.findByRole('link', { name: 'Exact address' });
  return message;
}

afterEach(() => {
  resetThreadView();
  uninstallDesktop();
});

test('a folderless Cloud reply links the listed Markdown filename to its page', async () => {
  const message = await reply();
  expect(message.queryByRole('link', { name: 'Day One' })?.getAttribute('href')).toBe(
    '/team/handbook/~/Guide/Day%20One.md',
  );
});

test('a folderless Cloud reply links the listed MDX filename to its page', async () => {
  const message = await reply();
  expect(message.queryByRole('link', { name: 'Examples' })?.getAttribute('href')).toBe(
    '/team/handbook/~/Guide/Examples.mdx',
  );
});

test.each([
  ['a different stored extension', 'Wrong extension'],
  ['a missing filename', 'Missing'],
  ['an ambiguous basename', 'Agenda'],
  ['a basename whose only listed match is nested', 'Nested examples'],
])('a folderless Cloud reply leaves %s inert', async (_, label) => {
  const message = await reply();
  const reference = message.getByText(new RegExp(label));
  expect(reference).toBeVisible();
  expect(reference.closest('a, [role="link"]')).toBeNull();
});

test('a Cloud reply preserves exact and filename-suffixed full URLs', async () => {
  const message = await reply();
  expect(message.getByRole('link', { name: 'Exact address' }).getAttribute('href')).toBe(address);
  expect(message.getByRole('link', { name: 'Suffixed address' }).getAttribute('href')).toBe(
    `${address}.md`,
  );
});

test('a local reply links a listed Markdown filename to its page', async () => {
  const message = await reply('local');
  expect(message.queryByRole('link', { name: 'Day One' })?.getAttribute('href')).toBe(
    '#/Guide/Day%20One.md',
  );
  expect(
    (await message.findByRole('link', { name: 'Guide/Day One.md' })).getAttribute('href'),
  ).toBe('#/Guide/Day%20One.md');
});
