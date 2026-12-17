import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';

const live = vi.hoisted(() => ({ provider: null as unknown }));

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    activeProvider: live.provider,
    activePath: 'notes.md',
  }),
}));

import { __resetSyncPromiseCache } from '@/editor/sync-promise';
import { switchBrainScope } from '@/lib/brain-scope';
import type { DiffJob, DiffReply, WorkerMessage } from '@/lib/diff-presentation/protocol';
import {
  closeTimelineDiff,
  openTimelineDiff,
  type TimelineDiffView,
} from '@/lib/timeline-diff-store';
import {
  documentMetadataAnswer,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { computeRenderedDiff } from '@/test-utils/rendered-diff.test-helper';
import { SourceDiffWorker } from '@/test-utils/source-diff-worker.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { TimelineDiffPane } = await import('./TimelineDiffPane');

const VERSION_ID = 'v'.repeat(40);
const PARENT_ID = 'p'.repeat(40);

const view: TimelineDiffView = {
  documentPath: 'notes.md',
  version: VERSION_ID,
  parentVersion: PARENT_ID,
  laterEdits: 2,
  authorLabel: 'Jane Doe',
  timestamp: '2026-11-10T19:27:00.000Z',
};

const INVITES = 'Jane sent invites to these:\n\n- Example Cloud\n- Example Database\n';

class InThreadDiffWorker extends SourceDiffWorker {
  override postMessage(job: DiffJob) {
    if (job.mode === 'source') {
      super.postMessage(job);
      return;
    }
    queueMicrotask(() => {
      const diff = computeRenderedDiff(job.before, job.after);
      if (!diff.ok) throw new Error('Unexpected Rendered fixture failure');
      const reply: DiffReply = {
        mode: 'rendered',
        ok: true,
        beforeDoc: diff.beforeDoc.toJSON(),
        afterDoc: diff.afterDoc.toJSON(),
        changes: diff.changes,
        markChanges: diff.markChanges,
        stat: null,
      };
      this.onmessage?.({ data: reply } as MessageEvent<WorkerMessage>);
    });
  }
}

class PageProvider {
  readonly document = new Y.Doc();
  readonly configuration = { websocketProvider: { status: 'connecting' } };
  private readonly listeners = new Map<string, Set<() => void>>();
  constructor(
    text: string,
    public synced: boolean,
  ) {
    this.document.getText('source').insert(0, text);
  }
  on(event: string, listener: () => void) {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }
  off(event: string, listener: () => void) {
    this.listeners.get(event)?.delete(listener);
  }
  awaitingSync(): boolean {
    return (this.listeners.get('synced')?.size ?? 0) > 0;
  }
  finishSync(text: string) {
    const source = this.document.getText('source');
    source.delete(0, source.length);
    source.insert(0, text);
    this.synced = true;
    for (const listener of this.listeners.get('synced') ?? []) listener();
  }
}

function openPageWith(current: string, { synced = true } = {}): PageProvider {
  const provider = new PageProvider(current, synced);
  live.provider = provider;
  return provider;
}

function serveVersion(content: string, parent = '', release?: Promise<void>) {
  const requests: string[] = [];
  const stored = new Map([
    [VERSION_ID, content],
    [PARENT_ID, parent],
  ]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) {
        requests.push('lookup');
        return metadata;
      }
      const requested = readsDocumentVersion(input) ?? '';
      requests.push(requested);
      if (release) await release;
      const answer = stored.get(requested);
      return answer === undefined
        ? new Response(null, { status: 404 })
        : Response.json({ version: requested, content: answer, createdAt: view.timestamp });
    }),
  );
  return requests;
}

function renderPane() {
  openTimelineDiff(view);
  renderWithI18n(<TimelineDiffPane view={view} />);
  return screen.getByTestId('timeline-diff-pane');
}

async function renderComparedToCurrent() {
  const pane = renderPane();
  await userEvent.click(within(pane).getByTestId('timeline-diff-compare-current'));
  return pane;
}

beforeEach(() => {
  vi.stubGlobal('Worker', InThreadDiffWorker);
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  cleanup();
  closeTimelineDiff();
  __resetSyncPromiseCache();
  (live.provider as PageProvider | null)?.document.destroy();
  live.provider = null;
  vi.unstubAllGlobals();
});

describe('a Timeline version is compared with the current page', () => {
  test('the diff shows what restoring the version would change on the page', async () => {
    openPageWith(`## #Hello\n\n${INVITES}`);
    serveVersion(`## Logins you need to know about\n\n${INVITES}`);
    const pane = await renderComparedToCurrent();

    const rendered = await within(pane).findByTestId('rendered-diff-view');
    await waitFor(() =>
      expect(rendered.querySelector('.ok-diff-ins, .ok-diff-ins-block')?.textContent).toContain(
        'Logins you need to know about',
      ),
    );
    expect(rendered.querySelector('[data-diff-deleted]')?.textContent).toContain('#Hello');

    await userEvent.click(within(pane).getByTestId('timeline-diff-render-source'));
    await waitFor(() =>
      expect(within(pane).getByTestId('timeline-diff-stat').getAttribute('aria-label')).toBe(
        '1 added, 1 removed',
      ),
    );
  });

  test('a version that already matches the page says so instead of showing changes', async () => {
    const page = `## #Hello\n\n${INVITES}`;
    openPageWith(page);
    serveVersion(page);
    const pane = await renderComparedToCurrent();

    await waitFor(() =>
      expect(within(pane).getByText('This version matches the current page')).toBeTruthy(),
    );
    expect(within(pane).queryByTestId('timeline-diff-stat')).toBeNull();
  });

  test('a page still syncing is compared only once its synced text arrives', async () => {
    const synced = `## #Hello\n\n${INVITES}`;
    const provider = openPageWith('## Stale local copy\n', { synced: false });
    serveVersion(synced);
    const pane = await renderComparedToCurrent();

    await waitFor(() => expect(provider.awaitingSync()).toBe(true));
    expect(within(pane).getByRole('status').textContent).toContain('Loading diff');
    expect(within(pane).queryByTestId('rendered-diff-view')).toBeNull();

    provider.finishSync(synced);

    await waitFor(() =>
      expect(within(pane).getByText('This version matches the current page')).toBeTruthy(),
    );
    expect(within(pane).queryByText(/Stale local copy/)).toBeNull();
  });
});

describe('a Timeline version whose properties differ from the current page', () => {
  const current = '---\nstatus: draft\n---\nSame body.\n';
  const version = '---\nstatus: ready\n---\nSame body.\n';

  test('is not called a match', async () => {
    openPageWith(current);
    serveVersion(version);
    const pane = await renderComparedToCurrent();

    await within(pane).findAllByTestId('property-diff-row');
    expect(within(pane).queryByText('This version matches the current page')).toBeNull();
  });

  test('says only its properties differ, in both views', async () => {
    openPageWith(current);
    serveVersion(version);
    const pane = await renderComparedToCurrent();

    await waitFor(() =>
      expect(within(pane).getByText('Only properties differ from the current page')).toBeTruthy(),
    );
    await userEvent.click(within(pane).getByTestId('timeline-diff-render-source'));
    await waitFor(() =>
      expect(within(pane).getByText('Only properties differ from the current page')).toBeTruthy(),
    );
    expect(within(pane).queryByText('This version matches the current page')).toBeNull();
  });

  test('frontmatter that differs only in key order is not called a match', async () => {
    openPageWith('---\ntitle: Notes\nstatus: draft\n---\nSame body.\n');
    serveVersion('---\nstatus: draft\ntitle: Notes\n---\nSame body.\n');
    const pane = await renderComparedToCurrent();

    await waitFor(() =>
      expect(within(pane).getByText('Only properties differ from the current page')).toBeTruthy(),
    );
    expect(within(pane).queryAllByTestId('property-diff-row')).toHaveLength(0);
    expect(within(pane).queryByText('This version matches the current page')).toBeNull();
  });
});

describe('a Timeline version compared with the version before it', () => {
  const ADDED = 'Jane sent invites to these:\n\n- Example Cloud\n- Example Database\n';
  const BEFORE = 'Jane sent invites to these:\n\n- Example Cloud\n';

  test.each(['closing the comparison', 'switching brains'])(
    '%s during lookup cancels the request and sends neither version read',
    async (action) => {
      openPageWith(ADDED);
      const lookup = Promise.withResolvers<AbortSignal | undefined | null>();
      const release = Promise.withResolvers<void>();
      const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const metadata = documentMetadataAnswer(input);
        if (metadata === null) return new Response(null, { status: 404 });
        lookup.resolve(init?.signal);
        await release.promise;
        return metadata;
      });
      vi.stubGlobal('fetch', fetch);
      renderPane();
      const signal = await lookup.promise;
      if (action === 'closing the comparison') cleanup();
      else switchBrainScope({ brainPath: null });
      await act(async () => release.resolve());
      expect(fetch).toHaveBeenCalledOnce();
      expect(signal?.aborted).toBe(true);
    },
  );

  test('reads both versions together after one lookup and reuses them when switching comparisons', async () => {
    openPageWith(`## #Hello\n\n${ADDED}`);
    const release = Promise.withResolvers<void>();
    const requests = serveVersion(
      `## Accounts you need\n\n${ADDED}`,
      `## Accounts you need\n\n${BEFORE}`,
      release.promise,
    );
    const pane = renderPane();
    try {
      await waitFor(() => expect(requests).toEqual(['lookup', VERSION_ID, PARENT_ID]));
    } finally {
      release.resolve();
    }
    const rendered = () => within(pane).getByTestId('rendered-diff-view');
    const editsShown = () =>
      waitFor(() => {
        expect(rendered().querySelector('.ok-diff-ins, .ok-diff-ins-block')?.textContent).toContain(
          'Example Database',
        );
        expect(rendered().querySelector('[data-diff-deleted]')).toBeNull();
      });

    await editsShown();

    await userEvent.click(within(pane).getByTestId('timeline-diff-compare-current'));
    await waitFor(() =>
      expect(rendered().querySelector('[data-diff-deleted]')?.textContent).toContain('#Hello'),
    );

    await userEvent.click(within(pane).getByTestId('timeline-diff-view-edits'));
    await editsShown();
    expect(requests).toHaveLength(3);
  });

  test('an entry that changed nothing says so under View edits', async () => {
    const page = `## Accounts you need\n\n${ADDED}`;
    openPageWith(`## #Hello\n\n${ADDED}`);
    serveVersion(page, page);
    const pane = renderPane();

    await waitFor(() =>
      expect(within(pane).getByText('No content changes in this version')).toBeTruthy(),
    );
    expect(within(pane).queryByText('This version matches the current page')).toBeNull();
  });
});
