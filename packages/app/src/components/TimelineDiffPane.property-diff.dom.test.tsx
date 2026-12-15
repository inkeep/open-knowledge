import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activeDocName: 'notes' }),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { openTimelineDiff, type TimelineDiffView } from '@/lib/timeline-diff-store';
import {
  documentMetadataAnswer,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { SourceDiffWorker } from '@/test-utils/source-diff-worker.test-helper';

const { TimelineDiffPane } = await import('./TimelineDiffPane');

const VERSION_ID = 'c'.repeat(40);
const PARENT_VERSION_ID = 'p'.repeat(40);

const view: TimelineDiffView = {
  docName: 'notes',
  version: VERSION_ID,
  parentVersion: PARENT_VERSION_ID,
  laterEdits: 0,
  authorLabel: 'Alice',
  timestamp: '2026-04-17T00:00:00.000Z',
};

function mockVersions(parent: string, version: string): void {
  globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return Promise.resolve(metadata);
    const requested = readsDocumentVersion(input);
    const content =
      requested === PARENT_VERSION_ID ? parent : requested === VERSION_ID ? version : null;
    if (content === null) return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(
      new Response(
        JSON.stringify({ version: requested, content, createdAt: '2026-04-17T00:00:00.000Z' }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );
  }) as never;
}

function renderPane() {
  openTimelineDiff(view);
  return render(
    <TooltipProvider>
      <TimelineDiffPane view={view} />
    </TooltipProvider>,
  );
}

async function waitForDiffBody() {
  await waitFor(() => expect(screen.queryByText('Loading diff')).toBeNull());
}

async function showSourceMode() {
  await userEvent.click(screen.getByTestId('timeline-diff-render-source'));
  await waitFor(() => expect(document.querySelector('.activity-panel-diff')).not.toBeNull());
}

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  vi.stubGlobal('Worker', SourceDiffWorker);
  publishListedDocuments({ notes: 'notes.md' });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('TimelineDiffPane — property changes', () => {
  test('names the changed property when only frontmatter moved', async () => {
    mockVersions('---\nstatus: draft\n---\nSame body.\n', '---\nstatus: ready\n---\nSame body.\n');
    renderPane();
    await waitForDiffBody();

    const rows = await screen.findAllByTestId('property-diff-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute('data-key')).toBe('status');
    expect(screen.getByText('draft')).toBeTruthy();
    expect(screen.getByText('ready')).toBeTruthy();
  });

  test('does not claim there were no content changes when properties changed', async () => {
    mockVersions('---\nstatus: draft\n---\nSame body.\n', '---\nstatus: ready\n---\nSame body.\n');
    renderPane();
    await waitForDiffBody();
    await screen.findAllByTestId('property-diff-row');

    expect(screen.queryByText('No content changes in this version')).toBeNull();
  });

  test('still claims no content changes when nothing changed at all', async () => {
    const same = '---\nstatus: draft\n---\nSame body.\n';
    mockVersions(same, same);
    renderPane();
    await waitForDiffBody();
    await showSourceMode();

    await waitFor(() =>
      expect(screen.getByText('No content changes in this version')).toBeTruthy(),
    );
    expect(screen.queryAllByTestId('property-diff-row')).toHaveLength(0);
  });

  test('says the body is unchanged, not the version, when only properties moved', async () => {
    mockVersions('---\nstatus: draft\n---\nSame body.\n', '---\nstatus: ready\n---\nSame body.\n');
    renderPane();
    await waitForDiffBody();
    await showSourceMode();

    await waitFor(() => expect(screen.getByText('No body changes in this version')).toBeTruthy());
    expect(screen.queryByText('No content changes in this version')).toBeNull();
  });

  test('renders no property block for a body-only edit', async () => {
    mockVersions('---\nstatus: draft\n---\nOne.\n', '---\nstatus: draft\n---\nOne.\n\nTwo.\n');
    renderPane();
    await waitForDiffBody();

    expect(screen.queryAllByTestId('property-diff-row')).toHaveLength(0);
    expect(screen.queryByTestId('timeline-diff-property-stat')).toBeNull();
  });

  test('reports nothing when the frontmatter was only reordered', async () => {
    mockVersions(
      '---\ntitle: Notes\nstatus: draft\n---\nSame body.\n',
      '---\nstatus: draft\ntitle: Notes\n---\nSame body.\n',
    );
    renderPane();
    await waitForDiffBody();
    await showSourceMode();

    await waitFor(() =>
      expect(screen.getByText('No content changes in this version')).toBeTruthy(),
    );
    expect(screen.queryAllByTestId('property-diff-row')).toHaveLength(0);
  });

  test('counts properties separately from the body line stat', async () => {
    mockVersions(
      '---\nstatus: draft\n---\nOne.\n',
      '---\nstatus: ready\nowner: sheila\n---\nOne.\n\nTwo.\n',
    );
    renderPane();
    await waitForDiffBody();

    const stat = await screen.findByTestId('timeline-diff-property-stat');
    expect(stat.textContent).toBe('2 properties');
    const bodyStat = screen.getByTestId('timeline-diff-stat');
    expect(bodyStat.getAttribute('aria-label')).toBe('2 added, 0 removed');
  });
});
