import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, useEffect } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { registerCommentDraftFlush } from '@/comments/comment-draft-lifecycle';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  docTabId,
  editorTabSessionItem,
  folderTabId,
  skillPreviewTabId,
  writeEditorTabSession,
} from './editor-tabs';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from './stored-names.test-helper';

let mockCollabUrl: string | null = null;

vi.doMock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: mockCollabUrl,
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

setBrainRuntime(false);

const { DocumentProvider, useDocumentContext, useDocumentTransition } = await import(
  './DocumentContext'
);

type Target =
  | Extract<ResolvedNavigationTarget, { kind: 'doc' }>
  | Extract<ResolvedNavigationTarget, { kind: 'folder' }>
  | Extract<ResolvedNavigationTarget, { kind: 'skill-preview' }>;

type ReplayCapture = { current: ((deliberate?: boolean) => void) | null };

const PRESERVE_ACTIVE_TARGET_OPTIONS = {
  disposition: 'permanent' as const,
  consumeActiveNewTab: true,
  preserveActiveTarget: true,
};

const DOC_TARGET: Target = {
  kind: 'doc',
  target: 'preview-target.md',
  documentPath: 'preview-target.md',
};
const OTHER_DOC_TARGET: Target = {
  kind: 'doc',
  target: 'other-target.md',
  documentPath: 'other-target.md',
};
const FOLDER_TARGET: Target = {
  kind: 'folder',
  target: 'preview-folder',
  folderPath: 'preview-folder',
};
const OTHER_FOLDER_TARGET: Target = {
  kind: 'folder',
  target: 'other-folder',
  folderPath: 'other-folder',
};
const SKILL_PREVIEW_TARGET: Target = {
  kind: 'skill-preview',
  target: 'explore/inkeep/open-knowledge-skills/trip-log',
  flavor: 'explore',
  source: 'inkeep/open-knowledge-skills',
  name: 'trip-log',
  subtitle: 'inkeep/open-knowledge-skills',
  level: 'project',
};
const SELECTED_SKILL_PREVIEW_TARGET: Target = {
  ...SKILL_PREVIEW_TARGET,
  path: 'references/gear.md',
};

const originalFetch = globalThis.fetch;

function tabIdForTarget(target: Target): string {
  if (target.kind === 'doc') return docTabId(target.documentPath);
  if (target.kind === 'folder') return folderTabId(target.folderPath);
  return skillPreviewTabId(target);
}

function TargetHarness({
  target,
  otherTarget,
  replayCapture,
  replayTarget = target,
}: {
  target: Target;
  otherTarget: Target;
  replayCapture: ReplayCapture;
  replayTarget?: Target;
}) {
  const ctx = useDocumentContext();
  const { openTargetTransition } = useDocumentTransition();
  const focusedPreviewTabId = ctx.previewTabIdsByPane.get(ctx.focusedPaneId) ?? null;
  useEffect(() => {
    if (replayCapture.current !== null) return;
    replayCapture.current = (deliberate = false) =>
      openTargetTransition(replayTarget, {
        ...PRESERVE_ACTIVE_TARGET_OPTIONS,
        deliberate,
      });
  }, [openTargetTransition, replayCapture, replayTarget]);

  return (
    <>
      <span data-testid="session-loaded">{String(ctx.tabSessionLoaded)}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <span data-testid="preview-tab">{focusedPreviewTabId ?? ''}</span>
      <span data-testid="active-path">
        {ctx.activeTarget?.kind === 'skill-preview' ? (ctx.activeTarget.path ?? '') : ''}
      </span>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(target, { disposition: 'preview', consumeActiveNewTab: false })
        }
      >
        Open target as preview
      </button>
      <button type="button" onClick={() => replayCapture.current?.()}>
        Replay captured target
      </button>
      <button type="button" onClick={() => replayCapture.current?.(true)}>
        Replay captured target deliberately
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(otherTarget, { disposition: 'permanent', consumeActiveNewTab: true })
        }
      >
        Open different target
      </button>
      <button
        type="button"
        onClick={() =>
          openTargetTransition(target, { disposition: 'permanent', consumeActiveNewTab: true })
        }
      >
        Open target permanently without preservation
      </button>
    </>
  );
}

function ProviderHarness({ children }: { children: ReactNode }) {
  return <DocumentProvider>{children}</DocumentProvider>;
}

function installSharedDeferredCommentFlush() {
  let calls = 0;
  const { promise: pendingFlush, resolve: releaseFlush } = Promise.withResolvers<void>();
  const unregister = registerCommentDraftFlush(() => {
    calls += 1;
    return pendingFlush;
  });
  return {
    calls: () => calls,
    release: () => releaseFlush(),
    unregister,
  };
}

function hideEditorAndRecordRequests() {
  const requests: PaneVisibilityRequest[] = [];
  let recording = false;
  const unsubscribe = paneVisibilityStore.subscribeRequests((request) => {
    if (recording) requests.push(request);
  });
  act(() => {
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    });
  });
  recording = true;
  return { requests, unsubscribe };
}

async function renderTargetHarness(
  target: Target,
  otherTarget: Target,
  replayCapture: ReplayCapture,
  replayTarget: Target = target,
) {
  mockCollabUrl = 'ws://localhost:1/collab';
  globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
  setBrowserBrainId(TEST_LOCAL_BRAIN_ID);
  writeEditorTabSession(editorTabSessionItem(localBrainScope()), {
    updatedAt: '2026-05-13T00:00:00.000Z',
    panes: [{ id: 'pane-main', openTabs: [], pinnedTabIds: [], activeTabId: null, size: 100 }],
    focusedPaneId: 'pane-main',
  });
  render(
    <TargetHarness
      target={target}
      otherTarget={otherTarget}
      replayCapture={replayCapture}
      replayTarget={replayTarget}
    />,
    {
      wrapper: ProviderHarness,
    },
  );
  await waitFor(() => expect(screen.getByTestId('session-loaded').textContent).toBe('true'));
  await waitFor(() => expect(replayCapture.current).not.toBeNull());
  return userEvent.setup();
}

async function queuePreview(user: ReturnType<typeof userEvent.setup>, target: Target) {
  const tabId = tabIdForTarget(target);
  await user.click(screen.getByRole('button', { name: 'Open target as preview' }));
  expect(screen.getByTestId('active-tab').textContent).toBe(tabId);
  expect(screen.getByTestId('preview-tab').textContent).toBe(tabId);
  return tabId;
}

describe('hash-sync preserve-active-target boundary', () => {
  afterEach(() => {
    cleanup();
    __resetPaneVisibilityStoreForTests();
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    setBrowserBrainId(null);
    window.localStorage.clear();
    window.location.hash = '';
  });

  test.each([
    ['document', DOC_TARGET, OTHER_DOC_TARGET],
    ['folder', FOLDER_TARGET, OTHER_FOLDER_TARGET],
  ] as const)(
    'preserves a queued same-active %s preview through one shared draft flush',
    async (_, target, other) => {
      const replayCapture: ReplayCapture = { current: null };
      const user = await renderTargetHarness(target, other, replayCapture);
      const tabId = tabIdForTarget(target);
      const flush = installSharedDeferredCommentFlush();
      try {
        await user.click(screen.getByRole('button', { name: 'Open target as preview' }));
        await user.click(screen.getByRole('button', { name: 'Replay captured target' }));

        expect(flush.calls()).toBe(2);
        expect(screen.getByTestId('active-tab').textContent).toBe('');
        expect(screen.getByTestId('preview-tab').textContent).toBe('');

        await act(async () => {
          flush.release();
        });
        await waitFor(() => expect(screen.getByTestId('active-tab').textContent).toBe(tabId));
        expect(screen.getByTestId('preview-tab').textContent).toBe(tabId);
      } finally {
        flush.unregister();
        await act(async () => {
          flush.release();
        });
      }
    },
  );

  test('a queued stale document replay opens after an intervening target replaces the initial state', async () => {
    const replayCapture: ReplayCapture = { current: null };
    const user = await renderTargetHarness(DOC_TARGET, OTHER_DOC_TARGET, replayCapture);
    const targetTabId = tabIdForTarget(DOC_TARGET);
    const otherTabId = tabIdForTarget(OTHER_DOC_TARGET);
    const flush = installSharedDeferredCommentFlush();
    try {
      await user.click(screen.getByRole('button', { name: 'Replay captured target' }));
      expect(flush.calls()).toBe(1);
      expect(screen.getByTestId('active-tab').textContent).toBe('');

      flush.unregister();
      await user.click(screen.getByRole('button', { name: 'Open different target' }));
      expect(screen.getByTestId('active-tab').textContent).toBe(otherTabId);

      await act(async () => {
        flush.release();
      });
      await waitFor(() => expect(screen.getByTestId('active-tab').textContent).toBe(targetTabId));
      expect(screen.getByTestId('preview-tab').textContent).toBe('');
    } finally {
      flush.unregister();
      await act(async () => {
        flush.release();
      });
    }
  });

  test('an explicit permanent open without preservation still promotes an active preview', async () => {
    const replayCapture: ReplayCapture = { current: null };
    const user = await renderTargetHarness(DOC_TARGET, OTHER_DOC_TARGET, replayCapture);
    const tabId = await queuePreview(user, DOC_TARGET);

    await user.click(
      screen.getByRole('button', { name: 'Open target permanently without preservation' }),
    );

    expect(screen.getByTestId('active-tab').textContent).toBe(tabId);
    expect(screen.getByTestId('preview-tab').textContent).toBe('');
  });

  test('an already-active preview skips the draft flush entirely', async () => {
    const replayCapture: ReplayCapture = { current: null };
    const user = await renderTargetHarness(DOC_TARGET, OTHER_DOC_TARGET, replayCapture);
    const tabId = await queuePreview(user, DOC_TARGET);
    const flush = installSharedDeferredCommentFlush();
    try {
      await user.click(screen.getByRole('button', { name: 'Replay captured target' }));
      expect(flush.calls()).toBe(0);
      expect(screen.getByTestId('active-tab').textContent).toBe(tabId);
      expect(screen.getByTestId('preview-tab').textContent).toBe(tabId);
    } finally {
      flush.unregister();
      await act(async () => {
        flush.release();
      });
    }
  });

  test.each([false, true])(
    'an already-active preview handles deliberate=%s at the transition guard',
    async (deliberate) => {
      const replayCapture: ReplayCapture = { current: null };
      const user = await renderTargetHarness(DOC_TARGET, OTHER_DOC_TARGET, replayCapture);
      const tabId = await queuePreview(user, DOC_TARGET);
      const flush = installSharedDeferredCommentFlush();
      const visibility = hideEditorAndRecordRequests();
      try {
        await user.click(
          screen.getByRole('button', {
            name: deliberate ? 'Replay captured target deliberately' : 'Replay captured target',
          }),
        );

        expect(flush.calls()).toBe(0);
        expect(visibility.requests).toEqual(deliberate ? [{ pane: 'editor', open: true }] : []);
        expect(screen.getByTestId('active-tab').textContent).toBe(tabId);
        expect(screen.getByTestId('preview-tab').textContent).toBe(tabId);
      } finally {
        flush.unregister();
        await act(async () => {
          flush.release();
        });
        visibility.unsubscribe();
      }
    },
  );

  test.each([false, true])(
    'a queued same-target replay handles deliberate=%s after the draft flush',
    async (deliberate) => {
      const replayCapture: ReplayCapture = { current: null };
      const user = await renderTargetHarness(DOC_TARGET, OTHER_DOC_TARGET, replayCapture);
      const tabId = tabIdForTarget(DOC_TARGET);
      const flush = installSharedDeferredCommentFlush();
      try {
        replayCapture.current?.(deliberate);
        expect(flush.calls()).toBe(1);
        expect(screen.getByTestId('active-tab').textContent).toBe('');

        flush.unregister();
        await user.click(screen.getByRole('button', { name: 'Open target as preview' }));
        expect(screen.getByTestId('active-tab').textContent).toBe(tabId);
        const visibility = hideEditorAndRecordRequests();
        try {
          await act(async () => {
            flush.release();
          });
          await waitFor(() => expect(screen.getByTestId('preview-tab').textContent).toBe(tabId));
          expect(visibility.requests).toEqual(deliberate ? [{ pane: 'editor', open: true }] : []);
        } finally {
          visibility.unsubscribe();
        }
      } finally {
        flush.unregister();
        await act(async () => {
          flush.release();
        });
      }
    },
  );

  test('a same-tab skill preview path change still selects the requested file', async () => {
    const replayCapture: ReplayCapture = { current: null };
    const user = await renderTargetHarness(
      SKILL_PREVIEW_TARGET,
      OTHER_DOC_TARGET,
      replayCapture,
      SELECTED_SKILL_PREVIEW_TARGET,
    );
    const tabId = await queuePreview(user, SKILL_PREVIEW_TARGET);
    expect(tabIdForTarget(SELECTED_SKILL_PREVIEW_TARGET)).toBe(tabId);

    expect(screen.getByTestId('active-path').textContent).toBe('');

    await user.click(screen.getByRole('button', { name: 'Replay captured target' }));

    await waitFor(() =>
      expect(screen.getByTestId('active-path').textContent).toBe('references/gear.md'),
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(tabId);
    expect(screen.getByTestId('preview-tab').textContent).toBe('');
  });

  test('an exact same-tab skill preview path replay remains a no-op', async () => {
    const replayCapture: ReplayCapture = { current: null };
    const user = await renderTargetHarness(
      SELECTED_SKILL_PREVIEW_TARGET,
      OTHER_DOC_TARGET,
      replayCapture,
    );
    const tabId = await queuePreview(user, SELECTED_SKILL_PREVIEW_TARGET);
    const flush = installSharedDeferredCommentFlush();
    try {
      await user.click(screen.getByRole('button', { name: 'Replay captured target' }));

      expect(flush.calls()).toBe(0);
      expect(screen.getByTestId('active-path').textContent).toBe('references/gear.md');
      expect(screen.getByTestId('active-tab').textContent).toBe(tabId);
      expect(screen.getByTestId('preview-tab').textContent).toBe(tabId);
    } finally {
      flush.unregister();
      await act(async () => {
        flush.release();
      });
    }
  });
});
