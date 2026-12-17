import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { brainCapabilities, type CloudBrain } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import type { PrincipalState } from '@/comments/machines/principal-machine';
import { Button } from '@/components/ui/base-button';
import type { useControlPlane } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const fixture = vi.hoisted(() => ({
  controlPlane: { kind: 'none' } as ReturnType<typeof useControlPlane>,
  context: {} as Record<string, unknown>,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => null,
  useDocumentContext: () => fixture.context,
}));
vi.mock('@/editor/active-editor', () => ({ useVisibleEditorForDoc: () => null }));
vi.mock('@/lib/single-file-mode', () => ({ useSingleFileMode: () => false }));
vi.mock('@/lib/brain-capabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-capabilities')>()),
  useControlPlane: () => fixture.controlPlane,
}));
vi.mock('./V1CommentsPanel', () => ({
  V1CommentsPanel: ({
    docId,
    view,
    scopeSwitch,
  }: {
    docId: string | null;
    view: string;
    scopeSwitch?: ReactNode;
  }) => (
    <div tabIndex={-1} data-comments-state="open">
      <p>{`Comments for ${docId}`}</p>
      {scopeSwitch}
      <p>{`Scope ${view}`}</p>
      <Button type="button">Comment card</Button>
    </div>
  ),
}));

import { CommentsTab } from './CommentsTab';
import { setCommentsAvailable } from './provider';
import { revealComments } from './reveal-queue';

interface FakeProvider {
  readonly provider: HocuspocusProvider;
  sync(): void;
  identify(docId: string): void;
  destroy(): void;
}

function fakeProvider(name: string): FakeProvider {
  const document = new Y.Doc();
  const listeners = new Set<() => void>();
  const state = { isSynced: false };
  const provider = {
    configuration: { name },
    document,
    get isSynced() {
      return state.isSynced;
    },
    on: (_event: 'synced', listener: () => void) => listeners.add(listener),
    off: (_event: 'synced', listener: () => void) => listeners.delete(listener),
  };
  return {
    provider: provider as unknown as HocuspocusProvider,
    sync() {
      state.isSynced = true;
      for (const listener of listeners) listener();
    },
    identify(docId) {
      document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, docId);
    },
    destroy() {
      document.destroy();
    },
  };
}

const known: PrincipalState = {
  kind: 'known',
  principal: {
    id: 'me',
    display_name: 'Me',
    display_email: '',
    displayName: 'Me',
    displayEmail: '',
    source: 'authenticated',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
};

let page: FakeProvider;
let recycleDocument: ReturnType<typeof vi.fn<(documentPath: string) => void>>;
let retryPrincipal: ReturnType<typeof vi.fn<() => void>>;

function setContext(principalState: PrincipalState) {
  fixture.context = {
    activeProvider: page.provider,
    principal: principalState.kind === 'known' ? principalState.principal : null,
    principalState,
    retryPrincipal,
    recycleDocument,
  };
}

const brainPermissions = {
  kind: 'cloud',
  id: 'b3000001-0000-4000-8000-000000000000',
  workspaceId: 'workspace',
  name: 'Notes',
  alias: 'notes',
  description: '',
  status: 'ready',
  origin: null,
  url: null,
  collabUrl: null,
  audience: 'restricted',
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  lastOpenedAt: null,
  owners: [],
} satisfies CloudBrain;

beforeEach(() => {
  page = fakeProvider('notes');
  recycleDocument = vi.fn<(documentPath: string) => void>();
  retryPrincipal = vi.fn<() => void>();
  fixture.controlPlane = { kind: 'none' };
  setContext(known);
  setCommentsAvailable(true);
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET' &&
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
      '/v1/brains/local'
      ? Promise.resolve(Response.json(brainPermissions))
      : beneath(input, init),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  setCommentsAvailable(false);
  page.destroy();
  vi.unstubAllGlobals();
});

test('a document still connecting is a named wait, not an alert, and only a document that synced without an id offers recovery', async () => {
  renderWithI18n(<CommentsTab documentPath="notes" />);

  const waiting = screen.getByRole('region', { name: 'Comments' });
  expect(waiting.getAttribute('aria-busy')).toBe('true');
  expect(waiting.getAttribute('data-comments-state')).toBe('waiting:document');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();

  act(() => page.sync());

  expect(screen.getByRole('alert').textContent).toBe(
    'Comments are waiting for the document to finish connecting.',
  );
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(recycleDocument).toHaveBeenCalledWith('notes');

  act(() => page.identify('doc-1'));

  expect(await screen.findByText('Comments for doc-1')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('after Try again on a document that synced without an id, focus stays in the comments tab as the panel opens', async () => {
  renderWithI18n(<CommentsTab documentPath="notes" />);
  act(() => page.sync());
  const retry = screen.getByRole('button', { name: 'Try again' });
  await userEvent.click(retry);
  expect(document.activeElement).toBe(retry);

  act(() => page.identify('doc-1'));

  const panel = await screen.findByText('Comments for doc-1');
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement?.contains(panel)).toBe(true);
});

test('after Try again on a failed read of who you are, focus stays in the comments tab through the retry and the next wait', async () => {
  fixture.controlPlane = { kind: 'cloud', links: null };
  page.identify('doc-1');
  setContext({ kind: 'failed', failures: 1, reason: 'unreachable' });
  const { rerender } = renderWithI18n(<CommentsTab documentPath="notes" />);
  const retry = screen.getByRole('button', { name: 'Try again' });
  await userEvent.click(retry);

  setContext({ kind: 'retrying', failures: 1, reason: 'unreachable' });
  rerender(<CommentsTab documentPath="notes" />);
  expect(document.activeElement).toBe(retry);
  setContext(known);
  rerender(<CommentsTab documentPath="notes" />);

  const waiting = screen.getByRole('region', { name: 'Comments' });
  expect(waiting.getAttribute('data-comments-state')).toBe('waiting:permission');
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement?.contains(waiting)).toBe(true);
});

test('after Try again, focus the user moved elsewhere stays there as the panel opens', async () => {
  renderWithI18n(
    <>
      <Button type="button">Elsewhere</Button>
      <CommentsTab documentPath="notes" />
    </>,
  );
  act(() => page.sync());
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
  act(() => elsewhere.focus());

  act(() => page.identify('doc-1'));

  expect(await screen.findByText('Comments for doc-1')).toBeTruthy();
  expect(document.activeElement).toBe(elsewhere);
});

test('after a Try again that failed again and focus left the page, a later recovery does not pull focus into the comments tab', async () => {
  fixture.controlPlane = { kind: 'cloud', links: null };
  page.identify('doc-1');
  setContext({ kind: 'failed', failures: 1, reason: 'unreachable' });
  const { rerender } = renderWithI18n(<CommentsTab documentPath="notes" />);
  const retry = screen.getByRole('button', { name: 'Try again' });
  await userEvent.click(retry);
  setContext({ kind: 'retrying', failures: 1, reason: 'unreachable' });
  rerender(<CommentsTab documentPath="notes" />);
  setContext({ kind: 'failed', failures: 2, reason: 'unreachable' });
  rerender(<CommentsTab documentPath="notes" />);
  expect(document.activeElement).toBe(retry);

  act(() => retry.blur());
  setContext(known);
  rerender(<CommentsTab documentPath="notes" />);

  expect(screen.getByRole('region', { name: 'Comments' }).getAttribute('data-comments-state')).toBe(
    'waiting:permission',
  );
  expect(document.activeElement).toBe(document.body);
});

test('a document whose id arrives before it syncs goes straight from the wait to the panel', async () => {
  renderWithI18n(<CommentsTab documentPath="notes" />);
  expect(screen.queryByRole('alert')).toBeNull();

  act(() => page.identify('doc-1'));

  expect(await screen.findByText('Comments for doc-1')).toBeTruthy();
});

test('in Cloud, a failed read of who you are is a retryable error, not an endless loading panel', async () => {
  fixture.controlPlane = { kind: 'cloud', links: null };
  page.identify('doc-1');
  setContext({ kind: 'failed', failures: 1, reason: 'unreachable' });

  renderWithI18n(<CommentsTab documentPath="notes" />);

  expect(screen.getByRole('alert').textContent).toBe('Comments are temporarily unavailable.');
  expect(screen.getByRole('region', { name: 'Comments' }).getAttribute('data-comments-state')).toBe(
    'failed:identity',
  );
  expect(screen.queryByText('Comments for doc-1')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(retryPrincipal).toHaveBeenCalledTimes(1);
});

test('in Cloud, a read of who you are still in flight names the identity wait', () => {
  fixture.controlPlane = { kind: 'cloud', links: null };
  page.identify('doc-1');
  setContext({ kind: 'resolving' });

  renderWithI18n(<CommentsTab documentPath="notes" />);

  const waiting = screen.getByRole('region', { name: 'Comments' });
  expect(waiting.getAttribute('aria-busy')).toBe('true');
  expect(waiting.getAttribute('data-comments-state')).toBe('waiting:identity');
  expect(screen.queryByRole('alert')).toBeNull();
});

test('Try again shows the identity retry is in flight without replacing the alert', () => {
  fixture.controlPlane = { kind: 'cloud', links: null };
  page.identify('doc-1');
  setContext({ kind: 'failed', failures: 1, reason: 'unreachable' });
  const { rerender } = renderWithI18n(<CommentsTab documentPath="notes" />);
  const alert = screen.getByRole('alert');
  expect(screen.getByRole('button', { name: 'Try again' }).getAttribute('aria-busy')).not.toBe(
    'true',
  );

  setContext({ kind: 'retrying', failures: 1, reason: 'unreachable' });
  rerender(<CommentsTab documentPath="notes" />);

  expect(screen.getByRole('alert')).toBe(alert);
  const button = screen.getByRole('button', { name: 'Try again' });
  expect(button.getAttribute('aria-busy')).toBe('true');
  expect(button.getAttribute('aria-disabled')).toBe('true');
});

test('an identity retry in flight is announced as text from a status region mounted before it', () => {
  fixture.controlPlane = { kind: 'cloud', links: null };
  page.identify('doc-1');
  setContext({ kind: 'failed', failures: 1, reason: 'unreachable' });
  const { rerender } = renderWithI18n(<CommentsTab documentPath="notes" />);
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('');

  setContext({ kind: 'retrying', failures: 1, reason: 'unreachable' });
  rerender(<CommentsTab documentPath="notes" />);

  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Retrying');
});

test('the comment scope someone chose survives a page that is still connecting', async () => {
  page.identify('doc-1');
  const { rerender } = renderWithI18n(<CommentsTab documentPath="notes" />);
  expect(await screen.findByText('Scope doc')).toBeTruthy();

  act(() => revealComments('project'));
  expect(await screen.findByText('Scope project')).toBeTruthy();

  rerender(<CommentsTab documentPath="elsewhere" />);
  expect(screen.getByRole('region', { name: 'Comments' }).getAttribute('data-comments-state')).toBe(
    'waiting:document',
  );
  rerender(<CommentsTab documentPath="notes" />);

  expect(await screen.findByText('Scope project')).toBeTruthy();
});

async function coverBrainListDuringJump(destination: FakeProvider, synced: boolean) {
  page.identify('doc-1');
  const { rerender } = renderWithI18n(<CommentsTab documentPath="notes" inCover />);
  expect(await screen.findByText('Scope doc')).toBeTruthy();
  act(() => revealComments('project'));
  expect(await screen.findByText('Scope project')).toBeTruthy();
  fixture.context = { ...fixture.context, activeProvider: destination.provider };
  if (synced) act(() => destination.sync());
  rerender(<CommentsTab documentPath="destination" inCover />);
  expect(await screen.findByText('Comments for null')).toBeTruthy();
  const card = screen.getByRole('button', { name: 'Comment card' });
  await userEvent.click(card);
  expect(document.activeElement).toBe(card);
  return { rerender, card };
}

test.each([
  ['waiting:document', false],
  ['failed:document', true],
] as const)(
  'when the cover docks during a %s jump in project scope, focus moves from the project list it removes to the comments panel',
  async (state, synced) => {
    const destination = fakeProvider('destination');
    onTestFinished(() => destination.destroy());
    const { rerender, card } = await coverBrainListDuringJump(destination, synced);

    rerender(<CommentsTab documentPath="destination" />);

    const panel = screen.getByRole('region', { name: 'Comments' });
    expect(panel.getAttribute('data-comments-state')).toBe(state);
    expect(card.isConnected).toBe(false);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.contains(panel)).toBe(true);
  },
);

test('when the cover docks with the panel open in project scope, the tab leaves a still-mounted comment to the dock focus restore', async () => {
  page.identify('doc-1');
  const { rerender } = renderWithI18n(<CommentsTab documentPath="notes" inCover />);
  expect(await screen.findByText('Scope doc')).toBeTruthy();
  act(() => revealComments('project'));
  expect(await screen.findByText('Scope project')).toBeTruthy();
  const card = screen.getByRole('button', { name: 'Comment card' });
  await userEvent.click(card);
  act(() => card.blur());

  rerender(<CommentsTab documentPath="notes" />);

  expect(await screen.findByText('Comments for doc-1')).toBeTruthy();
  expect(card.isConnected).toBe(true);
  expect(document.activeElement).toBe(document.body);
});

test.each([
  ['waiting:document', false],
  ['failed:document', true],
] as const)(
  'in the cover during a %s jump, choosing a scope that replaces the scope switch leaves focus on the chosen scope',
  async (state, synced) => {
    const destination = fakeProvider('destination');
    onTestFinished(() => destination.destroy());
    await coverBrainListDuringJump(destination, synced);

    const listDocScope = screen.getByRole('button', { name: 'This doc' });
    await userEvent.click(listDocScope);

    const panel = screen.getByRole('region', { name: 'Comments' });
    expect(panel.getAttribute('data-comments-state')).toBe(state);
    expect(listDocScope.isConnected).toBe(false);
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'This doc', pressed: true }),
    );

    const panelBrainScope = screen.getByRole('button', { name: 'This brain' });
    await userEvent.click(panelBrainScope);

    expect(await screen.findByText('Comments for null')).toBeTruthy();
    expect(panelBrainScope.isConnected).toBe(false);
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'This brain', pressed: true }),
    );
  },
);

test.each([
  ['waiting:document', false],
  ['failed:document', true],
] as const)(
  'when the cover docks during a %s jump with focus on the scope switch, focus moves from the switch it removes to the comments panel',
  async (state, synced) => {
    const destination = fakeProvider('destination');
    onTestFinished(() => destination.destroy());
    const { rerender } = await coverBrainListDuringJump(destination, synced);
    await userEvent.click(screen.getByRole('button', { name: 'This doc' }));
    const docScope = screen.getByRole('button', { name: 'This doc', pressed: true });
    expect(document.activeElement).toBe(docScope);

    rerender(<CommentsTab documentPath="destination" />);

    const panel = screen.getByRole('region', { name: 'Comments' });
    expect(panel.getAttribute('data-comments-state')).toBe(state);
    expect(docScope.isConnected).toBe(false);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.contains(panel)).toBe(true);
  },
);

test('when the cover docks during a failed:document jump in doc scope, the tab leaves a still-mounted comments panel to the dock focus restore', async () => {
  const destination = fakeProvider('destination');
  onTestFinished(() => destination.destroy());
  const { rerender } = await coverBrainListDuringJump(destination, true);
  await userEvent.click(screen.getByRole('button', { name: 'This doc' }));
  const panel = screen.getByRole('region', { name: 'Comments' });
  act(() => panel.focus());
  act(() => panel.blur());

  rerender(<CommentsTab documentPath="destination" />);

  expect(panel.getAttribute('data-comments-state')).toBe('failed:document');
  expect(panel.isConnected).toBe(true);
  expect(document.activeElement).toBe(document.body);
});

test('in Cloud, a throttled read of who you are is described as temporary and offers Try again', () => {
  fixture.controlPlane = { kind: 'cloud', links: null };
  page.identify('doc-1');
  setContext({ kind: 'failed', failures: 1, reason: 'throttled' });

  renderWithI18n(<CommentsTab documentPath="notes" />);

  expect(screen.getByRole('alert').textContent).toBe('Comments are temporarily unavailable.');
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

test.each([
  'refused',
  'rejected',
  'server-error',
  'unreadable',
  'internal',
  'identity-refused',
] as const)('in Cloud, a %s read of who you are is not described as temporary', (reason) => {
  fixture.controlPlane = { kind: 'cloud', links: null };
  page.identify('doc-1');
  setContext({ kind: 'failed', failures: 1, reason });

  renderWithI18n(<CommentsTab documentPath="notes" />);

  expect(screen.getByRole('alert').textContent).toBe('Comments couldn’t confirm your account.');
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});
