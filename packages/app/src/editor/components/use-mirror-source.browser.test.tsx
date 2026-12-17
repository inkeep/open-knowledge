import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, renderHook, screen } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { acquireLiveDocProvider, disposeLiveDocPool, LIVE_DOC_POOL_MAX } from './live-doc-pool';
import { Mirror } from './Mirror';
import { useMirrorSource } from './use-mirror-source';

const SOURCE_MD = '<MirrorSource id="intro">\n\nHello from the source.\n\n</MirrorSource>';

let session: CollaborationSession;
let providerCreated: Promise<HocuspocusProvider>;

function SessionProvider({ children }: PropsWithChildren) {
  return <CollaborationSessionContext value={session}>{children}</CollaborationSessionContext>;
}

function setSource(provider: HocuspocusProvider, markdown: string) {
  const source = provider.document.getText('source');
  provider.document.transact(() => {
    source.delete(0, source.length);
    source.insert(0, markdown);
  });
  provider.synced = true;
}

describe('useMirrorSource', () => {
  beforeEach(() => {
    session = new CollaborationSession('ws://127.0.0.1:1/collab', new CollaborationLifecycle());
    vi.spyOn(session.websocket, 'connect').mockResolvedValue(undefined);
    const createProvider = session.createProvider.bind(session);
    const created = Promise.withResolvers<HocuspocusProvider>();
    providerCreated = created.promise;
    vi.spyOn(session, 'createProvider').mockImplementation((configuration) => {
      const provider = createProvider(configuration);
      created.resolve(provider);
      return provider;
    });
  });

  afterEach(() => {
    cleanup();
    disposeLiveDocPool();
    session.dispose();
    vi.restoreAllMocks();
  });

  test('a Mirror whose name was written as a number finds the source with that name', async () => {
    renderWithI18n(
      <SessionProvider>
        <Mirror src="numbers" name={42} />
      </SessionProvider>,
    );
    const provider = await providerCreated;
    act(() => setSource(provider, '<MirrorSource name="42">\n\nForty-two.\n\n</MirrorSource>'));

    expect(await screen.findByText('Forty-two.')).toBeTruthy();
  });

  test('a pool capacity refusal maps to at-capacity, never source-removed', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < LIVE_DOC_POOL_MAX; i++) {
      expect(acquireLiveDocProvider(`fill-${i}`, session).ok).toBe(true);
    }

    const { result } = renderHook(() => useMirrorSource('one-more-doc', 'intro'), {
      wrapper: SessionProvider,
    });
    expect(result.current).toEqual({ kind: 'at-capacity' });
    warn.mockRestore();
  });

  test('a reconnect replay of identical source preserves ready-status identity', async () => {
    const { result } = renderHook(() => useMirrorSource('source-doc', 'intro'), {
      wrapper: SessionProvider,
    });
    const provider = await providerCreated;
    act(() => setSource(provider, SOURCE_MD));
    expect(result.current.kind).toBe('ready');
    const before = result.current;

    act(() => {
      provider.synced = false;
      provider.synced = true;
    });
    expect(result.current).toBe(before);
  });
});
