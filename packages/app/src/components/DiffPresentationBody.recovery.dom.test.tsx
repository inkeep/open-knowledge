import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { getSchema } from '@tiptap/core';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { prepareSourceDiff } from '@/lib/diff-presentation/prepare-source-diff';
import {
  type DiffJob,
  type DiffMode,
  type DiffReply,
  JOB_DEADLINE_MS,
  type WorkerMessage,
} from '@/lib/diff-presentation/protocol';
import { useDiffPresentation } from '@/lib/diff-presentation/use-diff-presentation';
import { DiffPresentationBody } from './DiffPresentationBody';

vi.mock('@/lib/rendered-diff/diff-extensions', () => ({ diffSchema: getSchema(sharedExtensions) }));
vi.mock('./RenderedDiffView', () => ({ RenderedDiffView: () => <div>Rendered comparison</div> }));
vi.mock('./ActivityPanelDiffView', () => ({
  ActivityPanelDiffView: () => <div>Source comparison</div>,
}));

class ComparisonWorker {
  static workers: ComparisonWorker[] = [];
  onmessage: ((event: MessageEvent<WorkerMessage>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  request!: DiffJob;
  constructor() {
    ComparisonWorker.workers.push(this);
  }
  postMessage(request: DiffJob) {
    this.request = request;
  }
  terminate() {}
  ready() {
    act(() => this.onmessage?.({ data: { kind: 'ready' } } as MessageEvent<WorkerMessage>));
  }
  reply(reply: DiffReply) {
    act(() => this.onmessage?.({ data: reply } as MessageEvent<DiffReply>));
  }
}
const input = { identity: 'note', before: 'before\n', after: 'after\n' };
const UNAVAILABLE_SOURCE_NOTICE = 'Comparison could not be prepared. Showing source.';
const LIMIT_SOURCE_NOTICE = 'Comparison exceeds the display limit. Showing source.';
function Viewer({ mode }: { mode: DiffMode }) {
  const presentation = useDiffPresentation(input, mode);
  return <DiffPresentationBody documentPath="note.md" {...presentation} />;
}
function worker() {
  const current = ComparisonWorker.workers.at(-1);
  if (!current) throw new Error('Expected a comparison worker');
  return current;
}
function showSource() {
  const current = worker();
  current.ready();
  const diff = prepareSourceDiff(current.request.before, current.request.after);
  if (!diff) throw new Error('Unexpected fixture ceiling');
  current.reply({ mode: 'source', ok: true, diff });
}

beforeEach(() => {
  ComparisonWorker.workers = [];
  vi.stubGlobal('Worker', ComparisonWorker);
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('the persistent status announces retry loading and completion', async () => {
  render(<Viewer mode="source" />);
  worker().ready();
  act(() => vi.advanceTimersByTime(JOB_DEADLINE_MS));
  const retry = screen.getByRole('button', { name: 'Try again' });
  retry.focus();
  expect(document.activeElement).toBe(retry);
  const status = screen.getByRole('status');
  fireEvent.click(retry);
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Loading diff');
  showSource();
  await act(async () => {});
  expect(screen.getByText('Source comparison')).toBeTruthy();
  expect(status.textContent).toBe('Source comparison ready.');
});

const SCHEMA_REJECTED_REPLY: DiffReply = {
  mode: 'rendered',
  ok: true,
  beforeDoc: { type: 'doc', content: [{ type: 'text', text: 'loose text' }] },
  afterDoc: { type: 'doc', content: [{ type: 'paragraph' }] },
  changes: [],
  markChanges: [],
  stat: null,
};

test.each([
  ['parse', { mode: 'rendered', ok: false, reason: 'parse' }, UNAVAILABLE_SOURCE_NOTICE],
  ['schema', SCHEMA_REJECTED_REPLY, UNAVAILABLE_SOURCE_NOTICE],
  ['compute', { mode: 'rendered', ok: false, reason: 'compute' }, UNAVAILABLE_SOURCE_NOTICE],
  ['ceiling', { mode: 'rendered', ok: false, reason: 'ceiling' }, LIMIT_SOURCE_NOTICE],
] satisfies [string, DiffReply, string][])(
  'a deterministic Rendered %s failure explains the Source fallback without offering retry',
  async (_reason, reply, notice) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<Viewer mode="rendered" />);
    const rendered = worker();
    rendered.ready();
    rendered.reply(reply);
    showSource();
    await act(async () => {});
    expect(screen.getByText('Source comparison')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe(notice);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  },
);

test('a Rendered timeout followed by a Source ceiling preserves the transient explanation and retry', () => {
  render(<Viewer mode="rendered" />);
  worker().ready();
  act(() => vi.advanceTimersByTime(JOB_DEADLINE_MS));
  const source = worker();
  source.ready();
  source.reply({ mode: 'source', ok: false, reason: 'ceiling' });
  const status = screen.getByRole('status');
  expect(status.textContent).toContain('Rendered comparison timed out.');
  expect(status.textContent).toContain('Source comparison exceeds the display limit.');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  worker().ready();
  expect(worker().request.mode).toBe('rendered');
});

test('an initialization defect has generic copy and no stale-deploy reload', () => {
  render(<Viewer mode="source" />);
  act(() =>
    worker().onerror?.(
      new ErrorEvent('error', { error: new Error('Schema initialization failed') }),
    ),
  );
  expect(screen.getByRole('status').textContent).toContain('Comparison could not be prepared.');
  expect(
    screen.queryByText('A newer version may have been deployed since this tab opened.'),
  ).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

test.each(['source', 'rendered'] as const)(
  'a classified worker asset failure in %s uses a complete notice and offers Reload',
  (mode) => {
    render(<Viewer mode={mode} />);
    if (mode === 'rendered') {
      worker().ready();
      act(() => vi.advanceTimersByTime(JOB_DEADLINE_MS));
    }
    act(() =>
      worker().onerror?.(
        new ErrorEvent('error', {
          error: new TypeError('Failed to fetch dynamically imported module: /missing.js'),
        }),
      ),
    );
    expect(screen.getByRole('status').textContent).toBe(
      "Couldn't load part of the app. Showing snapshot excerpts. Some content and changes may be omitted.",
    );
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  },
);
