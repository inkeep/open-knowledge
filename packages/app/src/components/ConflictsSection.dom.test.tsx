import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ConflictEntryWire } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { documentIndexOf } from '@/editor/document-index';

interface MockConflictsResult {
  conflicts: Array<
    Pick<ConflictEntryWire, 'file' | 'detectedAt' | 'docName'> &
      Partial<Pick<ConflictEntryWire, 'conflict'>>
  >;
  loading: boolean;
}

let mockResult: MockConflictsResult = { conflicts: [], loading: false };

vi.doMock('@/hooks/use-conflicts', () => ({
  useConflicts: () => mockResult,
}));

const LISTED_PATHS: Record<string, string> = {
  'docs/notes': 'docs/notes.md',
  'docs/page': 'docs/page.mdx',
  'team/draft': 'team/draft.md',
  a: 'a.md',
  b: 'b.md',
  c: 'c.md',
};

const listedPageList = pageListDouble({
  pages: new Set(Object.keys(LISTED_PATHS)),
  documentIndex: documentIndexOf(
    new Map(
      Object.entries(LISTED_PATHS).map(([docName, path]) => [docName, storedDocumentPath(path)]),
    ),
    true,
  ),
});

vi.doMock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  usePageList: () => listedPageList,
}));

const { ConflictsSection } = await import('./ConflictsSection');

describe('ConflictsSection', () => {
  beforeEach(() => {
    mockResult = { conflicts: [], loading: false };
    if (typeof window !== 'undefined') {
      window.location.hash = '';
    }
  });

  afterEach(() => {
    cleanup();
  });

  test('renders nothing when there are no conflicts (auto-hide at zero)', () => {
    mockResult = { conflicts: [], loading: false };
    render(<ConflictsSection />);
    expect(screen.queryByTestId('conflicts-section')).toBeNull();
  });

  test('renders the section with header + count + one row per conflict when count > 0', () => {
    mockResult = {
      conflicts: [
        {
          file: 'docs/notes.md',
          detectedAt: '2026-05-20T10:00:00.000Z',
          docName: 'docs/notes',
        },
        {
          file: 'team/draft.md',
          detectedAt: '2026-05-20T10:01:00.000Z',
          docName: 'team/draft',
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);

    expect(screen.getByTestId('conflicts-section')).not.toBeNull();
    expect(screen.getByTestId('conflicts-section-count').textContent).toBe('2');
    expect(screen.getByText(/Conflicts/i)).not.toBeNull();

    const rows = screen.getAllByTestId('conflicts-section-row');
    expect(rows.length).toBe(2);
    expect(rows[0]?.getAttribute('data-file')).toBe('docs/notes.md');
    expect(rows[1]?.getAttribute('data-file')).toBe('team/draft.md');
  });

  test('a row whose entry has no docName is present but not navigable', () => {
    mockResult = {
      conflicts: [
        {
          file: 'outside/notes.md',
          detectedAt: '2026-05-20T10:00:00.000Z',
          docName: null,
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);

    const row = screen.getByTestId('conflicts-section-row');
    expect(row.getAttribute('data-navigable')).toBe('false');
    expect((row as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(row);
    expect(window.location.hash).toBe('');
  });

  test('a row navigates to the entry docName, not to a path-derived guess', () => {
    mockResult = {
      conflicts: [
        {
          file: 'content/docs/notes.md',
          detectedAt: '2026-05-20T10:00:00.000Z',
          docName: 'docs/notes',
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);

    fireEvent.click(screen.getByTestId('conflicts-section-row'));
    expect(window.location.hash).toBe('#/docs/notes.md');
  });

  test('clicking a row navigates by setting window.location.hash (strips .md)', () => {
    mockResult = {
      conflicts: [
        {
          file: 'docs/notes.md',
          detectedAt: '2026-05-20T10:00:00.000Z',
          docName: 'docs/notes',
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);

    const row = screen.getByTestId('conflicts-section-row');
    fireEvent.click(row);
    expect(window.location.hash).toBe('#/docs/notes.md');
  });

  test('clicking a row also strips .mdx extension', () => {
    mockResult = {
      conflicts: [
        {
          file: 'docs/page.mdx',
          detectedAt: '2026-05-20T10:00:00.000Z',
          docName: 'docs/page',
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);
    fireEvent.click(screen.getByTestId('conflicts-section-row'));
    expect(window.location.hash).toBe('#/docs/page.mdx');
  });

  test('section has NO quick-action buttons ([Keep mine] / [Keep theirs])', () => {
    mockResult = {
      conflicts: [
        {
          file: 'docs/notes.md',
          detectedAt: '2026-05-20T10:00:00.000Z',
          docName: 'docs/notes',
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);
    expect(screen.queryByRole('button', { name: /Keep mine/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Keep theirs/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Keep team/i })).toBeNull();
  });

  test('row count matches the conflicts length (parity input)', () => {
    mockResult = {
      conflicts: [
        {
          file: 'a.md',
          detectedAt: 't',
          docName: 'a',
        },
        {
          file: 'b.md',
          detectedAt: 't',
          docName: 'b',
        },
        {
          file: 'c.md',
          detectedAt: 't',
          docName: 'c',
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);
    expect(screen.getAllByTestId('conflicts-section-row').length).toBe(3);
    expect(screen.getByTestId('conflicts-section-count').textContent).toBe('3');
  });

  test('renders nothing while the initial fetch is still loading', () => {
    mockResult = { conflicts: [], loading: true };
    render(<ConflictsSection />);
    expect(screen.queryByTestId('conflicts-section')).toBeNull();
  });
});

expectPageListDoublesToConform('usePageList');
