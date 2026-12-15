import {
  type DocumentListEntry,
  DocumentListEntrySchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { RecentFiles } from './RecentFiles';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function file(docName: string, age: number, fields: Partial<DocumentListEntry> = {}) {
  return DocumentListEntrySchema.parse({
    kind: 'document',
    docName,
    docExt: '.md',
    path: `${docName}.md`,
    size: 12,
    modified: new Date(Date.now() - age).toISOString(),
    isSymlink: false,
    canonicalDocName: null,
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
        file('sixth', 6 * DAY),
        file('meetings/third', 3 * DAY),
        file('first', 12 * MINUTE),
        file('fifth', 5 * DAY),
        file('second', 2 * 60 * MINUTE),
        file('fourth', 4 * DAY, { docExt: '.mdx', path: 'fourth.mdx' }),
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
  renderWithI18n(<RecentFiles entries={[file('meetings/Weekly sync', DAY)]} />);
  expect(screen.getByRole('link').getAttribute('href')).toBe('#/meetings/Weekly%20sync.md');
});

test.each([
  { skipped: 'a file with no edit time', entry: file('notes', 0, { modified: undefined }) },
  {
    skipped: 'a file with a 1970 edit time',
    entry: file('notes', 0, { modified: '1970-01-01T00:00:00.000Z' }),
  },
  {
    skipped: 'a text file that is not Markdown',
    entry: file('notes.txt', 0, { docExt: '', path: 'notes.txt' }),
  },
  { skipped: 'a hidden file', entry: file('.drafts/notes', 0) },
  {
    skipped: 'a link to another file',
    entry: file('notes', 0, { isSymlink: true, canonicalDocName: 'real', targetPath: 'real.md' }),
  },
])('hides the section when the only entry is $skipped', ({ entry }) => {
  renderWithI18n(<RecentFiles entries={[entry]} />);
  expect(screen.queryByText('Jump back in')).toBeNull();
  expect(rows()).toEqual([]);
});
