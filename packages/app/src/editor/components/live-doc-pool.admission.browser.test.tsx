import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, test, vi } from 'vitest';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { __liveDocPoolSize, useLiveDocText } from './live-doc-pool';
import { useMirrorSource } from './use-mirror-source';

test('the system document is unavailable to live embeds and mirrors without opening a subscription', ({
  onTestFinished,
}) => {
  const session = new CollaborationSession(
    'ws://127.0.0.1:4321/collab',
    new CollaborationLifecycle(),
    { websocket: { WebSocketPolyfill: WebSocket } },
  );
  onTestFinished(() => session.dispose());
  const createProvider = vi.spyOn(session, 'createProvider').mockImplementation(() => {
    throw new Error('An inadmissible document must not create a collaboration provider');
  });

  function SessionProvider({ children }: { children: ReactNode }) {
    return <CollaborationSessionContext value={session}>{children}</CollaborationSessionContext>;
  }

  const { result } = renderHook(
    () => ({
      embed: useLiveDocText('__system__'),
      mirror: useMirrorSource('__system__', 'intro'),
    }),
    { wrapper: SessionProvider },
  );
  expect(result.current.embed).toEqual({ kind: 'unreachable' });
  expect(result.current.mirror).toEqual({ kind: 'source-removed' });
  expect(createProvider).not.toHaveBeenCalled();
  expect(__liveDocPoolSize()).toBe(0);
});
