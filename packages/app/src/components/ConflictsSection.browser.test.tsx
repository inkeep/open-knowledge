import type { ConflictEntryWire } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

interface MockConflictsResult {
  conflicts: Array<
    Pick<ConflictEntryWire, 'file' | 'detectedAt' | 'documentPath'> &
      Partial<Pick<ConflictEntryWire, 'conflict'>>
  >;
  loading: boolean;
}

let mockResult: MockConflictsResult = { conflicts: [], loading: false };

vi.doMock('@/hooks/use-conflicts', () => ({
  useConflicts: () => mockResult,
}));

const { ConflictsSection } = await import('./ConflictsSection');

describe('ConflictsSection', () => {
  beforeEach(() => {
    mockResult = { conflicts: [], loading: false };
    window.location.hash = '';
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
          documentPath: 'docs/notes.md',
        },
        {
          file: 'team/draft.md',
          detectedAt: '2026-05-20T10:01:00.000Z',
          documentPath: 'team/draft.md',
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

  test('a row whose entry has no documentPath is present but not navigable', () => {
    mockResult = {
      conflicts: [
        {
          file: 'outside/notes.md',
          detectedAt: '2026-05-20T10:00:00.000Z',
          documentPath: null,
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);

    const row = screen.getByTestId('conflicts-section-row');
    expect(row.getAttribute('data-navigable')).toBe('false');
    expect(row).toBeDisabled();
    fireEvent.click(row);
    expect(window.location.hash).toBe('');
  });

  test('a row navigates to the entry documentPath, not to a path-derived guess', async () => {
    mockResult = {
      conflicts: [
        {
          file: 'content/docs/notes.md',
          detectedAt: '2026-05-20T10:00:00.000Z',
          documentPath: 'docs/notes.md',
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);

    await userEvent.click(screen.getByTestId('conflicts-section-row'));
    expect(window.location.hash).toBe('#/docs/notes.md');
  });

  test('clicking a row navigates to the address of its .md document', async () => {
    mockResult = {
      conflicts: [
        {
          file: 'docs/notes.md',
          detectedAt: '2026-05-20T10:00:00.000Z',
          documentPath: 'docs/notes.md',
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);

    const row = screen.getByTestId('conflicts-section-row');
    await userEvent.click(row);
    expect(window.location.hash).toBe('#/docs/notes.md');
  });

  test('clicking a row navigates to the address of its .mdx document', async () => {
    mockResult = {
      conflicts: [
        {
          file: 'docs/page.mdx',
          detectedAt: '2026-05-20T10:00:00.000Z',
          documentPath: 'docs/page.mdx',
        },
      ],
      loading: false,
    };
    render(<ConflictsSection />);
    await userEvent.click(screen.getByTestId('conflicts-section-row'));
    expect(window.location.hash).toBe('#/docs/page.mdx');
  });

  test('section has NO quick-action buttons ([Keep mine] / [Keep theirs])', () => {
    mockResult = {
      conflicts: [
        {
          file: 'docs/notes.md',
          detectedAt: '2026-05-20T10:00:00.000Z',
          documentPath: 'docs/notes.md',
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
          documentPath: 'a.md',
        },
        {
          file: 'b.md',
          detectedAt: 't',
          documentPath: 'b.md',
        },
        {
          file: 'c.md',
          detectedAt: 't',
          documentPath: 'c.md',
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
