import {
  type DocumentListEntry,
  DocumentListEntrySchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, fireEvent, renderHook, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { HomeBlobStage } from '@/components/home/blob/HomeBlobStage';
import { useHomeBlob } from '@/components/home/blob/use-home-blob';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { RecentFiles } from './RecentFiles';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function file(path: string, age: number, fields: Partial<DocumentListEntry> = {}) {
  return DocumentListEntrySchema.parse({
    kind: 'document',
    documentPath: path,
    docExt: '.md',
    path,
    size: 12,
    modified: new Date(Date.now() - age).toISOString(),
    isSymlink: false,
    targetPath: null,
    ...fields,
  });
}

function rows() {
  return screen.queryAllByRole('link').map((row) => row.textContent);
}

afterEach(cleanup);

test('lists the five most recently edited files, newest first, by name and edit time', () => {
  renderWithI18n(
    <RecentFiles
      entries={[
        file('sixth.md', 6 * DAY),
        file('meetings/third.md', 3 * DAY),
        file('first.md', 12 * MINUTE),
        file('fifth.md', 5 * DAY),
        file('second.md', 2 * 60 * MINUTE),
        file('fourth.mdx', 4 * DAY, { docExt: '.mdx' }),
      ]}
    />,
  );
  expect(screen.getByRole('region', { name: 'Jump back in' })).toBeTruthy();
  expect(rows()).toEqual([
    'firstEdited 12 minutes ago',
    'secondEdited 2 hours ago',
    'thirdEdited 3 days ago',
    'fourthEdited 4 days ago',
    'fifthEdited 5 days ago',
  ]);
});

test('each row links to its file', () => {
  renderWithI18n(<RecentFiles entries={[file('meetings/Weekly sync.md', DAY)]} />);
  expect(screen.getByRole('link').getAttribute('href')).toBe('#/meetings/Weekly%20sync.md');
});

test('the mascot says the same escaped file name as the recent link', () => {
  vi.useFakeTimers({
    toFake: [
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'performance',
      'setTimeout',
      'clearTimeout',
    ],
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  onTestFinished(() => random.mockRestore());
  const { result } = renderHook(useHomeBlob);
  act(() => result.current.release());
  const rawName = 'a\u200bb\u202ec';
  const entry = file(`notes/${rawName}.md`, DAY);
  renderWithI18n(
    <HomeBlobStage blob={result.current} onRageStreak={undefined}>
      <RecentFiles entries={[entry]} />
    </HomeBlobStage>,
  );

  const link = screen.getByRole('link');
  fireEvent.pointerOver(link);
  const displayName = 'a\\u200bb\\u202ec';
  expect(within(link).getByText(displayName)).toBeVisible();
  expect(link).toHaveAttribute('href', '#/notes/a%E2%80%8Bb%E2%80%AEc.md');
  const bubble = screen.getByTestId('home-blob-says');
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  for (const animation of bubble.getAnimations()) animation.finish();
  expect(bubble).toBeVisible();
  expect(bubble.textContent).toContain(displayName);
  expect(bubble.textContent).not.toContain(rawName);
});

test.each([
  { skipped: 'a file with no edit time', entry: file('notes.md', 0, { modified: undefined }) },
  {
    skipped: 'a file with a 1970 edit time',
    entry: file('notes.md', 0, { modified: '1970-01-01T00:00:00.000Z' }),
  },
  {
    skipped: 'a text file that is not Markdown',
    entry: file('notes.txt', 0, { docExt: '' }),
  },
  { skipped: 'a hidden file', entry: file('.drafts/notes.md', 0) },
  {
    skipped: 'a link to another file',
    entry: file('notes.md', 0, {
      isSymlink: true,
      targetPath: 'real.md',
    }),
  },
])('hides the section when the only entry is $skipped', ({ entry }) => {
  renderWithI18n(<RecentFiles entries={[entry]} />);
  expect(screen.queryByText('Jump back in')).toBeNull();
  expect(rows()).toEqual([]);
});
