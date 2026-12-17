import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { GraphNodeSelection } from '@/components/graph-view-utils';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const create = vi.fn();
const addPage = vi.fn();
const refetch = vi.fn();
const listing: { pages: Set<string>; error: string | null; listed: boolean } = {
  pages: new Set(),
  error: null,
  listed: true,
};
const error = vi.fn();
const changed = vi.fn();
const graph: { select?: (node: GraphNodeSelection) => void } = {};

vi.doMock('@/lib/toast', async (load) => {
  const actual = await load<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice: import('@/lib/toast').Notice) {
        if (notice.tone === 'error') error(notice);
        return actual.toast.show(notice);
      },
    },
  };
});
vi.doMock('@/lib/create-page-request', async (importOriginal) => {
  const actualCreatePageRequest =
    await importOriginal<typeof import('@/lib/create-page-request')>();
  return {
    ...actualCreatePageRequest,
    createPageRequest: create,
  };
});
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actualPageListContext =
    await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actualPageListContext,
    usePageList: () =>
      pageListDouble({
        pages: createTargetNamespace('document', ['docs/Active.md', ...listing.pages]),
        error: listing.error,
        listed: listing.listed,
        addPage,
        refetch,
      }),
  };
});

expectPageListDoublesToConform('usePageList');
vi.doMock('@/components/GraphView', async (importOriginal) => {
  const actualGraphView = await importOriginal<typeof import('@/components/GraphView')>();
  return {
    ...actualGraphView,
    GraphView: ({
      isExpanded,
      onSelectNode,
    }: {
      isExpanded: boolean;
      onSelectNode: typeof graph.select;
    }) => {
      graph.select = onSelectNode;
      return <div data-testid="graph-view" data-expanded={String(isExpanded)} />;
    },
  };
});

beforeEach(() => {
  create.mockReset();
  addPage.mockReset();
  error.mockReset();
  changed.mockReset();
  window.addEventListener('openknowledge:documents-changed', changed);
  refetch.mockReset();
  listing.pages = new Set();
  listing.error = null;
  listing.listed = true;
  window.location.hash = '#/docs/Active.md';
});
afterEach(() => {
  window.removeEventListener('openknowledge:documents-changed', changed);
  cleanup();
  graph.select = undefined;
});

async function selectMissing(onDestinationRequested = vi.fn()) {
  const { GraphPanel } = await import('@/components/GraphPanel');
  render(
    <TooltipProvider>
      <GraphPanel activePath="docs/Active.md" onDestinationRequested={onDestinationRequested} />
    </TooltipProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
  act(() =>
    graph.select?.({
      kind: 'doc',
      linkKind: 'missing_document',
      id: 'docs/New',
      label: 'docs/New',
      documentPath: 'docs/New',
      anchor: null,
    }),
  );
  return onDestinationRequested;
}

test.each([null, 'linked-heading'])(
  'returning to the active document preserves its location with graph anchor %s',
  async (anchor) => {
    const { GraphPanel } = await import('@/components/GraphPanel');
    window.location.hash = '#/docs/Active.md#reading-position';
    render(
      <TooltipProvider>
        <GraphPanel activePath="docs/Active.md" />
      </TooltipProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    act(() =>
      graph.select?.({
        kind: 'doc',
        linkKind: 'document',
        id: 'docs/Active.md',
        label: 'Active',
        documentPath: 'docs/Active.md',
        anchor,
      }),
    );
    const returnToDocument = screen.getByRole('button', { name: 'Back to document view' });
    returnToDocument.focus();
    await userEvent.keyboard('{Enter}');

    expect(window.location.hash).toBe('#/docs/Active.md#reading-position');
    expect(screen.queryByRole('group', { name: 'Expanded graph mode' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Expand graph' }));
  },
);

test('returning stays on the current document through repeated activation while the host is pending', async () => {
  const { GraphPanel } = await import('@/components/GraphPanel');
  let ready: (() => void) | undefined;
  const destination = vi.fn((_documentPath: string, onReady?: () => void) => {
    ready = onReady;
  });
  window.location.hash = '#/docs/Active.md#reading-position';
  render(
    <TooltipProvider>
      <GraphPanel activePath="docs/Active.md" onDestinationRequested={destination} />
    </TooltipProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
  act(() =>
    graph.select?.({
      kind: 'doc',
      linkKind: 'document',
      id: 'docs/Active.md',
      label: 'Active',
      documentPath: 'docs/Active.md',
      anchor: 'linked-heading',
    }),
  );
  screen.getByRole('button', { name: 'Back to document view' }).focus();
  await userEvent.keyboard('{Enter}');

  expect(destination).toHaveBeenCalledWith('docs/Active.md', expect.any(Function));
  expect(window.location.hash).toBe('#/docs/Active.md#reading-position');
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: 'Back to document view' }),
  );
  await userEvent.keyboard('{Enter}');
  expect(window.location.hash).toBe('#/docs/Active.md#reading-position');
  expect(screen.getByRole('group', { name: 'Expanded graph mode' })).toBeTruthy();

  act(() => ready?.());

  expect(window.location.hash).toBe('#/docs/Active.md#reading-position');
  expect(screen.queryByRole('group', { name: 'Expanded graph mode' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Expand graph' }));
});

test('opening another document keeps its selection until the host completes navigation', async () => {
  const { GraphPanel } = await import('@/components/GraphPanel');
  listing.pages = new Set(['docs/Other.md']);
  let ready: (() => void) | undefined;
  const destination = vi.fn((_documentPath: string, onReady?: () => void) => {
    ready = onReady;
  });
  const panel = (activePath: string) => (
    <TooltipProvider>
      <GraphPanel activePath={activePath} onDestinationRequested={destination} />
    </TooltipProvider>
  );
  const { rerender } = render(panel('docs/Active.md'));
  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
  act(() =>
    graph.select?.({
      kind: 'doc',
      linkKind: 'document',
      id: 'docs/Other.md',
      label: 'Other',
      documentPath: 'docs/Other.md',
      anchor: 'linked-heading',
    }),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Open', exact: true }));
  expect(window.location.hash).toBe('#/docs/Other.md#linked-heading');
  expect(destination).toHaveBeenCalledWith('docs/Other.md', expect.any(Function));

  rerender(panel('docs/Other.md'));

  const selected = screen.getByRole('status', { name: 'Selected graph item' });
  expect(within(selected).getByRole('button', { name: 'Open', exact: true })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Back to document view' })).toBeNull();
  act(() => ready?.());
  expect(window.location.hash).toBe('#/docs/Other.md#linked-heading');
  expect(screen.queryByRole('group', { name: 'Expanded graph mode' })).toBeNull();
});

test('creating a graph target waits for creation before registering and opening it', async () => {
  const pending = Promise.withResolvers<{ ok: true; path: string }>();
  create.mockReturnValue(pending.promise);
  let ready: (() => void) | undefined;
  const destination = await selectMissing(
    vi.fn((_documentPath: string, onReady?: () => void) => {
      ready = onReady;
    }),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Create page' }));
  expect(create).toHaveBeenCalledWith({ path: 'docs/New.md' });
  expect(addPage).not.toHaveBeenCalled();
  expect(destination).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('#/docs/Active.md');
  await act(async () => pending.resolve({ ok: true, path: 'docs/New.md' }));
  await waitFor(() =>
    expect(destination).toHaveBeenCalledWith('docs/New.md', expect.any(Function)),
  );
  expect(addPage).toHaveBeenCalledExactlyOnceWith('docs/New.md');
  expect(changed).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ detail: { channels: ['files', 'backlinks', 'graph'] } }),
  );
  expect(window.location.hash).toBe('#/docs/New.md');
  expect(screen.getByTestId('graph-view').getAttribute('data-expanded')).toBe('true');
  act(() => ready?.());
  expect(screen.getByTestId('graph-view').getAttribute('data-expanded')).toBe('false');
});

test('a created page the server named apart from the request opens at the path the server answered', async () => {
  create.mockResolvedValue({ ok: true, path: 'docs/Chosen.md' });
  const destination = await selectMissing();
  await userEvent.click(screen.getByRole('button', { name: 'Create page' }));
  await waitFor(() => expect(addPage).toHaveBeenCalledExactlyOnceWith('docs/Chosen.md'));
  await waitFor(() =>
    expect(destination).toHaveBeenCalledWith('docs/Chosen.md', expect.any(Function)),
  );
  expect(window.location.hash).toBe('#/docs/Chosen.md');
});

test('a refused graph creation leaves inspection open without navigating or registering a page', async () => {
  create.mockResolvedValue({
    ok: false,
    error: { kind: 'http', status: 403, title: 'Creation refused' },
  });
  const destination = await selectMissing();
  await userEvent.click(screen.getByRole('button', { name: 'Create page' }));
  await waitFor(() =>
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Creation refused',
        tone: 'error',
        lifetime: { kind: 'until-closed' },
      }),
    ),
  );
  expect(destination).not.toHaveBeenCalled();
  expect(addPage).not.toHaveBeenCalled();
  expect(refetch).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('#/docs/Active.md');
  expect(screen.getByTestId('graph-view').getAttribute('data-expanded')).toBe('true');
});

test('a repeated activation while creation is pending sends one request and keeps the action focusable', async () => {
  const pending = Promise.withResolvers<{ ok: true; path: string }>();
  create.mockReturnValue(pending.promise);
  await selectMissing();
  const selected = screen.getByRole('status', { name: 'Selected graph item' });
  const button = screen.getByRole('button', { name: 'Create page' });
  expect(button.hasAttribute('aria-disabled')).toBe(false);
  expect(button.hasAttribute('aria-busy')).toBe(false);
  expect(within(selected).queryByText('Creating page')).toBeNull();
  await userEvent.click(button);
  await userEvent.click(button);
  expect(create).toHaveBeenCalledTimes(1);
  expect(within(selected).getByText('Creating page')).toBeTruthy();
  expect(button.getAttribute('aria-disabled')).toBe('true');
  expect(screen.getByRole('button', { name: 'Create page', exact: true })).toBe(button);
  expect(button.getAttribute('aria-busy')).toBe('true');
  expect(button.querySelector('[data-icon="inline-start"]')?.getAttribute('aria-hidden')).toBe(
    'true',
  );
  expect(button.hasAttribute('disabled')).toBe(false);
  await act(async () => pending.resolve({ ok: true, path: 'docs/New.md' }));
});

test('each selected graph target owns its pending state and can be created independently', async () => {
  const first = Promise.withResolvers<{ ok: true; path: string }>();
  const second = Promise.withResolvers<{ ok: true; path: string }>();
  create.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const destination = await selectMissing();
  await userEvent.click(screen.getByRole('button', { name: 'Create page' }));
  act(() =>
    graph.select?.({
      kind: 'doc',
      linkKind: 'missing_document',
      id: 'docs/Other',
      label: 'docs/Other',
      documentPath: 'docs/Other',
      anchor: null,
    }),
  );
  const button = screen.getByRole('button', { name: 'Create page' });
  expect(button.hasAttribute('aria-busy')).toBe(false);
  expect(button.querySelector('[data-icon="inline-start"]')).toBeNull();
  await userEvent.click(button);
  expect(create).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenNthCalledWith(2, { path: 'docs/Other.md' });
  expect(button.getAttribute('aria-busy')).toBe('true');
  await act(async () => first.resolve({ ok: true, path: 'docs/New.md' }));
  expect(button.getAttribute('aria-busy')).toBe('true');
  expect(destination).not.toHaveBeenCalled();
  await act(async () => second.resolve({ ok: true, path: 'docs/Other.md' }));
  expect(button.hasAttribute('aria-busy')).toBe(false);
  expect(destination).toHaveBeenCalledWith('docs/Other.md', expect.any(Function));
});

test('a completed create does not navigate after the graph was dismissed', async () => {
  const pending = Promise.withResolvers<{ ok: true; path: string }>();
  create.mockReturnValue(pending.promise);
  const destination = await selectMissing();
  await userEvent.click(screen.getByRole('button', { name: 'Create page' }));
  await userEvent.keyboard('{Escape}');
  await act(async () => pending.resolve({ ok: true, path: 'docs/New.md' }));
  expect(destination).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('#/docs/Active.md');
});

test('a completed create does not navigate over a different graph selection', async () => {
  const pending = Promise.withResolvers<{ ok: true; path: string }>();
  create.mockReturnValue(pending.promise);
  const destination = await selectMissing();
  await userEvent.click(screen.getByRole('button', { name: 'Create page' }));
  act(() =>
    graph.select?.({
      kind: 'doc',
      linkKind: 'missing_document',
      id: 'docs/Other',
      label: 'docs/Other',
      documentPath: 'docs/Other',
      anchor: null,
    }),
  );
  await act(async () => pending.resolve({ ok: true, path: 'docs/New.md' }));
  expect(destination).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('#/docs/Active.md');
  expect(addPage).toHaveBeenCalledExactlyOnceWith('docs/New.md');
});

test('an unknown creation outcome keeps its readback instruction visible', async () => {
  create.mockResolvedValue({ ok: false, error: { kind: 'unconfirmed' } });
  const destination = await selectMissing();
  await userEvent.click(screen.getByRole('button', { name: 'Create page' }));
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({
      title: 'Your page may already be created. Check Files before trying again.',
      tone: 'error',
      lifetime: { kind: 'until-closed' },
    }),
  );
  expect(destination).not.toHaveBeenCalled();
  expect(addPage).not.toHaveBeenCalled();
});

test('a page list that failed to load offers Open instead of creating the page', async () => {
  listing.error = 'Failed to load pages';
  listing.listed = false;
  const destination = await selectMissing();
  const selected = screen.getByRole('status', { name: 'Selected graph item' });
  expect(within(selected).queryByRole('button', { name: 'Create page' })).toBeNull();
  await userEvent.click(within(selected).getByRole('button', { name: 'Open' }));
  expect(create).not.toHaveBeenCalled();
  expect(destination).toHaveBeenCalledWith('docs/New', expect.any(Function));
});

test('a create refused because the page already exists re-reads the listing and offers Open', async () => {
  create.mockResolvedValue({
    ok: false,
    error: { kind: 'http', status: 409, title: 'File already exists.' },
  });
  refetch.mockImplementation(() => listing.pages.add('docs/New.md'));
  const destination = await selectMissing();
  const selected = screen.getByRole('status', { name: 'Selected graph item' });
  await userEvent.click(within(selected).getByRole('button', { name: 'Create page' }));
  await waitFor(() => expect(within(selected).getByRole('button', { name: 'Open' })).toBeTruthy());
  expect(create).toHaveBeenCalledTimes(1);
  expect(destination).not.toHaveBeenCalled();
});

test('a create that fails offline keeps the broken link and its Create action', async () => {
  create.mockResolvedValue({ ok: false, error: { kind: 'network' } });
  refetch.mockImplementation(() => {
    listing.error = 'Failed to load pages';
  });
  await selectMissing();
  const selected = screen.getByRole('status', { name: 'Selected graph item' });
  await userEvent.click(within(selected).getByRole('button', { name: 'Create page' }));
  await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(within(selected).queryByText('Creating page')).toBeNull());
  expect(refetch).not.toHaveBeenCalled();
  expect(within(selected).getByText('Broken link')).toBeTruthy();
  expect(within(selected).getByRole('button', { name: 'Create page' })).toBeTruthy();
});

test('a failed re-read after an unknown outcome keeps the broken link and its Create action', async () => {
  create.mockResolvedValue({ ok: false, error: { kind: 'unconfirmed' } });
  refetch.mockImplementation(() => {
    listing.error = 'Failed to load pages';
  });
  await selectMissing();
  const selected = screen.getByRole('status', { name: 'Selected graph item' });
  await userEvent.click(within(selected).getByRole('button', { name: 'Create page' }));
  await waitFor(() => expect(refetch).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(within(selected).queryByText('Creating page')).toBeNull());
  expect(within(selected).getByText('Broken link')).toBeTruthy();
  expect(within(selected).getByRole('button', { name: 'Create page' })).toBeTruthy();
});

test('an existing page is not offered as a broken link after the listing resets and its reload fails', async () => {
  listing.pages = new Set(['docs/Existing.md']);
  const { GraphPanel } = await import('@/components/GraphPanel');
  const tree = () => (
    <TooltipProvider>
      <GraphPanel activePath="docs/Active.md" onDestinationRequested={vi.fn()} />
    </TooltipProvider>
  );
  const { rerender } = render(tree());
  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
  act(() =>
    graph.select?.({
      kind: 'doc',
      linkKind: 'document',
      id: 'docs/Existing.md',
      label: 'docs/Existing.md',
      documentPath: 'docs/Existing.md',
      anchor: null,
    }),
  );
  const selected = screen.getByRole('status', { name: 'Selected graph item' });
  expect(within(selected).getByRole('button', { name: 'Open' })).toBeTruthy();
  listing.pages = new Set();
  listing.listed = false;
  listing.error = 'Failed to load pages';
  rerender(tree());
  expect(within(selected).queryByRole('button', { name: 'Create page' })).toBeNull();
  expect(within(selected).getByRole('button', { name: 'Open' })).toBeTruthy();
});
