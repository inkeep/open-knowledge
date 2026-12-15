import { describe, expect, test } from 'vitest';
import { buildFolderOverviewData } from './folder-overview-data';

describe('buildFolderOverviewData', () => {
  test('produces a single sorted list with folders first, then files', () => {
    const data = buildFolderOverviewData('reports', {
      pages: new Set([
        'reports/index.md',
        'reports/weekly.md',
        'reports/monthly.md',
        'reports/q1/index.md',
        'reports/q1/summary.md',
        'reports/q2/details.md',
      ]),
      pageTitles: new Map([
        ['reports/index.md', 'Reports'],
        ['reports/weekly.md', 'Weekly Review'],
        ['reports/monthly.md', 'Monthly Review'],
        ['reports/q1/index.md', 'Quarter One'],
      ]),
      pageMeta: new Map([
        ['reports/index.md', { size: 100, modified: '2026-04-10T00:00:00Z' }],
        ['reports/weekly.md', { size: 200, modified: '2026-04-12T00:00:00Z' }],
        ['reports/monthly.md', { size: 150, modified: '2026-04-11T00:00:00Z' }],
      ]),
      folderPaths: new Set(['reports/q1', 'reports/q2', 'reports/q2/deep']),
    });

    expect(data.title).toBe('Reports');

    expect(data.children).toEqual([
      { kind: 'folder', path: 'reports/q2', name: 'q2', title: 'q2' },
      { kind: 'folder', path: 'reports/q1', name: 'q1', title: 'Quarter One', fileName: 'q1' },
      {
        kind: 'file',
        path: 'reports/monthly.md',
        name: 'monthly.md',
        title: 'Monthly Review',
        fileName: 'monthly.md',
        size: 150,
        modified: '2026-04-11T00:00:00Z',
      },
      {
        kind: 'file',
        path: 'reports/index.md',
        name: 'index.md',
        title: 'Reports',
        fileName: 'index.md',
        size: 100,
        modified: '2026-04-10T00:00:00Z',
      },
      {
        kind: 'file',
        path: 'reports/weekly.md',
        name: 'weekly.md',
        title: 'Weekly Review',
        fileName: 'weekly.md',
        size: 200,
        modified: '2026-04-12T00:00:00Z',
      },
    ]);
  });

  test('a folder takes the title of its index page whatever that page extension is', () => {
    const data = buildFolderOverviewData('', {
      pages: new Set(['guides/index.mdx', 'notes/notes.md']),
      pageTitles: new Map([
        ['guides/index.mdx', 'Guides'],
        ['notes/notes.md', 'Field notes'],
      ]),
      pageMeta: new Map(),
      folderPaths: new Set(['guides', 'notes']),
    });

    expect(data.children).toEqual([
      { kind: 'folder', path: 'notes', name: 'notes', title: 'Field notes', fileName: 'notes' },
      { kind: 'folder', path: 'guides', name: 'guides', title: 'Guides' },
    ]);
  });

  test.each(['docs/readme.md', 'docs/readme'])(
    'uses the leaf when the title echoes %s',
    (title) => {
      const data = buildFolderOverviewData('docs', {
        pages: new Set(['docs/readme.md']),
        pageTitles: new Map([['docs/readme.md', title]]),
        pageMeta: new Map(),
        folderPaths: new Set(),
      });

      expect(data.children[0]).toMatchObject({ kind: 'file', title: 'readme' });
      expect(data.children[0]?.fileName).toBeUndefined();
    },
  );

  test('file name is the file name the path ends in', () => {
    const data = buildFolderOverviewData('docs', {
      pages: new Set(['docs/guide.mdx']),
      pageTitles: new Map([['docs/guide.mdx', 'Getting started']]),
      pageMeta: new Map([['docs/guide.mdx', { size: 1, modified: '', docExt: '.mdx' }]]),
      folderPaths: new Set(),
    });

    expect(data.children[0]).toMatchObject({
      path: 'docs/guide.mdx',
      title: 'Getting started',
      fileName: 'guide.mdx',
    });
  });

  test('no file name when the title already is the full file name', () => {
    const data = buildFolderOverviewData('docs', {
      pages: new Set(['docs/notes.md']),
      pageTitles: new Map([['docs/notes.md', 'Notes.md']]),
      pageMeta: new Map(),
      folderPaths: new Set(),
    });

    expect(data.children[0]).toMatchObject({ title: 'Notes.md' });
    expect(data.children[0]?.fileName).toBeUndefined();
  });

  test('a text document keeps its whole file name as its title', () => {
    const data = buildFolderOverviewData('', {
      pages: new Set(['config.yaml']),
      pageTitles: new Map(),
      pageMeta: new Map(),
      folderPaths: new Set(),
    });

    expect(data.children).toEqual([
      {
        kind: 'file',
        path: 'config.yaml',
        name: 'config.yaml',
        title: 'config.yaml',
        size: 0,
        modified: '',
      },
    ]);
  });

  test('content-root (empty folderPath) lists only top-level children', () => {
    const data = buildFolderOverviewData('', {
      pages: new Set(['intro.md', 'README.md', 'docs/a.md', 'docs/b.md', 'reports/q1/summary.md']),
      pageTitles: new Map([['intro.md', 'Intro']]),
      pageMeta: new Map([['intro.md', { size: 10, modified: '2026-05-01T00:00:00Z' }]]),
      folderPaths: new Set(['docs', 'reports', 'reports/q1']),
    });

    expect(data.children).toEqual([
      { kind: 'folder', path: 'docs', name: 'docs', title: 'docs' },
      { kind: 'folder', path: 'reports', name: 'reports', title: 'reports' },
      {
        kind: 'file',
        path: 'intro.md',
        name: 'intro.md',
        title: 'Intro',
        size: 10,
        modified: '2026-05-01T00:00:00Z',
      },
      {
        kind: 'file',
        path: 'README.md',
        name: 'README.md',
        title: 'README',
        size: 0,
        modified: '',
      },
    ]);
  });
});
