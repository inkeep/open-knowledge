import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderCommandResult,
  CloudFolderConflictContent,
  CloudFolderConflictShape,
  CloudFolderResolution,
  CloudFolderSafety,
  CloudFolderStageChoiceRequest,
  CloudFolderStageResult,
  CloudFolderState,
  CloudFolderStateEvent,
  CloudFolderUnstageChoiceRequest,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { getFiletypeFromFileName, getHighlighterOptions, preloadHighlighter } from '@pierre/diffs';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');
const { DiffViewBoundary } = await import('./DiffViewBoundary');
const { _resetCloudFolderState } = await import('@/lib/cloud-folder-state');
const { okPierreTheme } = await import('@/lib/pierre-theme');

const CLOUD_SERVER = 'https://ok.example.com';
const BRAIN_ID = '44444444-4444-4444-8444-444444444444';
const BRAIN_URL = cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}
const DOC = 'notes/plan.md';
const FILE = DOC;
const REVIEW_HOLD = { kind: 'bulk-review-required', since: 1, detail: {} };

const resolveCalls: { documentPath: string; resolution: CloudFolderResolution }[] = [];
const stageCalls: (CloudFolderStageChoiceRequest & { projectUrl: string })[] = [];
const unstageCalls: (CloudFolderUnstageChoiceRequest & { projectUrl: string })[] = [];
let resolveResults: CloudFolderCommandResult[] = [];
let stageResults: CloudFolderStageResult[] = [];
let daemonStaged: CloudFolderConflictContent['stagedChoice'] = null;
let stateListener: ((event: CloudFolderStateEvent) => void) | null = null;

function safety(holds: CloudFolderSafety['holds']): CloudFolderSafety {
  return {
    bindingId: 'binding-1',
    generation: 9,
    phase: holds.length > 0 ? 'paused' : 'ready',
    holds,
    rescanRequired: false,
  };
}

function folderState(holds: CloudFolderSafety['holds']): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/Users/ada/Notes',
    phase: holds.length > 0 ? 'paused' : 'up-to-date',
    pauseReason: null,
    safety: safety(holds),
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1,
  };
}

function conflictContent(shape: CloudFolderConflictShape): CloudFolderConflictContent {
  return {
    documentPath: DOC,
    relPath: FILE,
    base: '# Plan\n\n- ship in October\n',
    ours: '# Plan\n\n- ship in November\n',
    theirs: '# Plan\n\n- ship in Q4\n',
    reason: 'block-conflict',
    shape,
    revision: 'rev-1',
    stagedChoice: daemonStaged,
  };
}

function installCloudWindow(shape: CloudFolderConflictShape, holds: CloudFolderSafety['holds']) {
  const fetchContent = vi.fn(
    async (): Promise<CloudFolderConflictContent | null> => conflictContent(shape),
  );
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: {},
      cloud: {
        getFolderState: async () => folderState(holds),
        onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
          stateListener = listener;
          return () => {
            stateListener = null;
          };
        },
        folderSafetyStatus: async () => ({ ok: true, status: safety([]) }),
        folderConflictContent: fetchContent,
        resolveFolderDoc: async (input: {
          documentPath: string;
          resolution: CloudFolderResolution;
        }): Promise<CloudFolderCommandResult> => {
          resolveCalls.push({ documentPath: input.documentPath, resolution: input.resolution });
          return resolveResults.shift() ?? { ok: true };
        },
        stageFolderConflictChoice: async (
          input: CloudFolderStageChoiceRequest & { projectUrl: string },
        ): Promise<CloudFolderStageResult> => {
          stageCalls.push(input);
          const result = stageResults.shift() ?? {
            ok: true,
            status: safety(holds),
            staged: { conflictId: input.conflictId, strategy: input.strategy, stagedAtMs: 5 },
          };
          if (result.ok) daemonStaged = result.staged;
          return result;
        },
        unstageFolderConflictChoice: async (
          input: CloudFolderUnstageChoiceRequest & { projectUrl: string },
        ): Promise<CloudFolderStageResult> => {
          unstageCalls.push(input);
          daemonStaged = null;
          return { ok: true, status: safety(holds), staged: null };
        },
      },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud notes',
  });
  return fetchContent;
}

const ENTRY = {
  file: FILE,
  detectedAt: '2026-09-17T00:00:00.000Z',
  conflict: 'reconcile' as const,
  documentPath: DOC,
};

beforeAll(async () => {
  await preloadHighlighter(
    getHighlighterOptions(getFiletypeFromFileName(FILE), { theme: okPierreTheme() }),
  );
});

beforeEach(() => {
  resolveCalls.length = 0;
  stageCalls.length = 0;
  unstageCalls.length = 0;
  resolveResults = [];
  stageResults = [];
  daemonStaged = null;
});

afterEach(() => {
  cleanup();
  _resetCloudFolderState();
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  vi.restoreAllMocks();
});

describe('Chromium held conflict focus', () => {
  test('the real merged-content Stage action keeps focus and merge history during its request', async () => {
    installCloudWindow('both-modified', [REVIEW_HOLD]);
    const stage = Promise.withResolvers<CloudFolderStageResult>();
    const cloud = window.okDesktop?.cloud;
    if (cloud === undefined) throw new Error('Cloud bridge was not installed');
    vi.spyOn(cloud, 'stageFolderConflictChoice').mockReturnValueOnce(stage.promise);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    const diff = await screen.findByRole('region', { name: `Conflict diff for ${FILE}` });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
    );
    const apply = screen.getByRole('button', { name: 'Stage this choice' });
    await userEvent.click(apply);
    expect(document.activeElement).toBe(screen.getByTestId('conflict-held-notice'));
    daemonStaged = { conflictId: DOC, strategy: 'content', stagedAtMs: 5 };
    await act(async () =>
      stage.resolve({ ok: true, status: safety([REVIEW_HOLD]), staged: daemonStaged }),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('conflict-unstage')),
    );
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
  });

  for (const reason of ['not-held', 'conflict-changed', 'busy'] as const) {
    test(`merged-content stage ${reason} leaves focus on a mounted destination`, async () => {
      installCloudWindow('both-modified', [REVIEW_HOLD]);
      const refusal = Promise.withResolvers<CloudFolderStageResult>();
      const cloud = window.okDesktop?.cloud;
      if (cloud === undefined) throw new Error('Cloud bridge was not installed');
      vi.spyOn(cloud, 'stageFolderConflictChoice').mockImplementationOnce((input) => {
        stageCalls.push(input);
        return refusal.promise;
      });
      const { container } = render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
      await userEvent.click(
        await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
      );
      const diff = screen.getByRole('region', { name: `Conflict diff for ${FILE}` });
      const apply = screen.getByRole('button', { name: 'Stage this choice' });
      await userEvent.click(apply);
      await waitFor(() => expect(stageCalls).toHaveLength(1));
      expect(apply.hasAttribute('disabled')).toBe(true);
      expect(document.activeElement).toBe(screen.getByTestId('conflict-held-notice'));
      await act(async () =>
        refusal.resolve({
          ok: false,
          reason,
          message: 'changed',
          status: reason === 'not-held' ? safety([]) : safety([REVIEW_HOLD]),
        }),
      );
      await waitFor(() => expect(apply.hasAttribute('disabled')).toBe(false));
      await waitFor(() =>
        expect(document.activeElement).toBe(
          reason === 'not-held'
            ? container.firstElementChild
            : screen.getByTestId('conflict-held-notice'),
        ),
      );
      expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
      expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
    });
  }

  test('an external hold clear drops pending content without stealing focus from the merge', async () => {
    installCloudWindow('both-modified', []);
    resolveResults = [{ ok: false, reason: 'held-stage-instead', message: 'paused' }];
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Apply changes' }));
    await screen.findByTestId('conflict-stage-pending');
    const diff = screen.getByRole('region', { name: `Conflict diff for ${FILE}` });
    diff.focus();
    act(() => stateListener?.({ projectUrl: BRAIN_URL, state: folderState([]) }));
    await waitFor(() => expect(screen.queryByTestId('conflict-held-notice')).toBeNull());
    expect(document.activeElement).toBe(diff);
    act(() => stateListener?.({ projectUrl: BRAIN_URL, state: folderState([REVIEW_HOLD]) }));
    await screen.findByTestId('conflict-held-notice');
    expect(screen.queryByTestId('conflict-stage-pending')).toBeNull();
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
  });

  test('an unpaused failed refresh announces an alert and Retry focuses the exact persistent view', async () => {
    const fetchContent = installCloudWindow('both-modified', []);
    resolveResults = [{ ok: false, reason: 'stale', message: 'changed' }];
    const { container } = render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
    );
    const diff = screen.getByRole('region', { name: `Conflict diff for ${FILE}` });
    fetchContent.mockResolvedValueOnce(null);
    await userEvent.click(screen.getByRole('button', { name: 'Apply changes' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't refresh this conflict");
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(document.activeElement).toBe(container.firstElementChild);
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
  });

  const strategies: readonly [CloudFolderConflictShape, string][] = [
    ['both-modified', 'conflict-keep-mine'],
    ['both-modified', 'conflict-use-theirs'],
    ['both-modified', 'conflict-keep-both'],
    ['modify-delete', 'conflict-keep-mine'],
    ['modify-delete', 'conflict-accept-deletion'],
    ['delete-modify', 'conflict-keep-deleted'],
    ['delete-modify', 'conflict-use-theirs'],
  ];
  for (const [shape, action] of strategies) {
    for (const reason of ['held-stage-instead', 'stale'] as const) {
      test(`${shape} ${action} strategy keeps focus while resolving and after ${reason}`, async () => {
        installCloudWindow(shape, []);
        const resolution = Promise.withResolvers<CloudFolderCommandResult>();
        const cloud = window.okDesktop?.cloud;
        if (cloud === undefined) throw new Error('Cloud bridge was not installed');
        vi.spyOn(cloud, 'resolveFolderDoc').mockReturnValueOnce(resolution.promise);
        const { container } = render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
        const actionButton = await screen.findByTestId(action);
        const view = container.firstElementChild;
        await userEvent.click(actionButton);
        expect(document.activeElement).toBe(view);
        await act(async () => resolution.resolve({ ok: false, reason, message: 'changed' }));
        await waitFor(() =>
          expect(document.activeElement).toBe(
            reason === 'held-stage-instead' ? screen.getByTestId('conflict-held-notice') : view,
          ),
        );
        expect(screen.getByTestId(action)).toBe(actionButton);
      });
    }
  }

  for (const reason of ['held-stage-instead', 'stale'] as const) {
    test(`real merge Apply keeps focus while resolving and after ${reason}`, async () => {
      installCloudWindow('both-modified', []);
      const resolution = Promise.withResolvers<CloudFolderCommandResult>();
      const cloud = window.okDesktop?.cloud;
      if (cloud === undefined) throw new Error('Cloud bridge was not installed');
      vi.spyOn(cloud, 'resolveFolderDoc').mockReturnValueOnce(resolution.promise);
      const { container } = render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
      const diff = await screen.findByRole('region', { name: `Conflict diff for ${FILE}` });
      await userEvent.click(
        await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
      );
      const view = container.firstElementChild;
      await userEvent.click(screen.getByRole('button', { name: 'Apply changes' }));
      expect(document.activeElement).toBe(view);
      await act(async () => resolution.resolve({ ok: false, reason, message: 'changed' }));
      await waitFor(() =>
        expect(document.activeElement).toBe(
          reason === 'held-stage-instead' ? screen.getByTestId('conflict-held-notice') : view,
        ),
      );
      expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
      expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
    });
  }

  for (const noticeControl of ['Stage this choice', 'Cancel']) {
    test(`external hold clear drops pending choice and transfers focus from ${noticeControl}`, async () => {
      installCloudWindow('both-modified', [REVIEW_HOLD]);
      render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
      const opener = await screen.findByTestId('conflict-keep-mine');
      const diff = screen.getByRole('region', { name: `Conflict diff for ${FILE}` });
      await userEvent.click(opener);
      const control = screen.getByRole('button', { name: noticeControl });
      control.focus();
      act(() => stateListener?.({ projectUrl: BRAIN_URL, state: folderState([]) }));
      await waitFor(() => expect(screen.queryByTestId('conflict-held-notice')).toBeNull());
      expect(document.activeElement).toBe(opener);
      act(() => stateListener?.({ projectUrl: BRAIN_URL, state: folderState([REVIEW_HOLD]) }));
      await screen.findByTestId('conflict-held-notice');
      expect(screen.queryByTestId('conflict-stage-pending')).toBeNull();
      expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    });
  }

  test('stage and unstage move focus before busy controls become disabled', async () => {
    installCloudWindow('modify-delete', [REVIEW_HOLD]);
    const stage = Promise.withResolvers<CloudFolderStageResult>();
    const unstage = Promise.withResolvers<CloudFolderStageResult>();
    const cloud = window.okDesktop?.cloud;
    if (cloud === undefined) throw new Error('Cloud bridge was not installed');
    vi.spyOn(cloud, 'stageFolderConflictChoice').mockReturnValueOnce(stage.promise);
    vi.spyOn(cloud, 'unstageFolderConflictChoice').mockReturnValueOnce(unstage.promise);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await userEvent.click(await screen.findByTestId('conflict-keep-mine'));
    await userEvent.click(screen.getByTestId('conflict-stage-confirm'));
    const notice = screen.getByTestId('conflict-held-notice');
    expect(document.activeElement).toBe(notice);
    daemonStaged = { conflictId: DOC, strategy: 'mine', stagedAtMs: 5 };
    await act(async () =>
      stage.resolve({ ok: true, status: safety([REVIEW_HOLD]), staged: daemonStaged }),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('conflict-unstage')),
    );
    await userEvent.click(screen.getByTestId('conflict-unstage'));
    expect(document.activeElement).toBe(notice);
    daemonStaged = null;
    await act(async () =>
      unstage.resolve({ ok: true, status: safety([REVIEW_HOLD]), staged: null }),
    );
    await waitFor(() => expect(screen.queryByTestId('conflict-staged')).toBeNull());
    expect(document.activeElement).toBe(notice);
  });

  test('unstage focuses the persistent notice while the request is still pending', async () => {
    installCloudWindow('modify-delete', [REVIEW_HOLD]);
    daemonStaged = { conflictId: DOC, strategy: 'mine', stagedAtMs: 5 };
    const unstage = Promise.withResolvers<CloudFolderStageResult>();
    const cloud = window.okDesktop?.cloud;
    if (cloud === undefined) throw new Error('Cloud bridge was not installed');
    vi.spyOn(cloud, 'unstageFolderConflictChoice').mockReturnValueOnce(unstage.promise);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await userEvent.click(await screen.findByTestId('conflict-unstage'));
    const notice = screen.getByTestId('conflict-held-notice');
    expect(document.activeElement).toBe(notice);
    daemonStaged = null;
    await act(async () =>
      unstage.resolve({ ok: true, status: safety([REVIEW_HOLD]), staged: null }),
    );
    await waitFor(() => expect(screen.queryByTestId('conflict-staged')).toBeNull());
    expect(document.activeElement).toBe(notice);
  });

  test('Cancel returns focus to the control that opened the pending choice', async () => {
    installCloudWindow('modify-delete', [REVIEW_HOLD]);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    const opener = await screen.findByTestId('conflict-keep-mine');
    await userEvent.click(opener);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('conflict-stage-pending')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  for (const reason of ['not-held', 'conflict-changed'] as const) {
    test(`${reason} closing the pending choice preserves deliberate focus`, async () => {
      installCloudWindow('modify-delete', []);
      resolveResults = [{ ok: false, reason: 'held-stage-instead', message: 'paused' }];
      stageResults = [{ ok: false, reason, message: 'changed', status: safety([]) }];
      render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
      const opener = await screen.findByTestId('conflict-keep-mine');
      await userEvent.click(opener);
      await userEvent.click(await screen.findByTestId('conflict-stage-confirm'));
      await waitFor(() => expect(screen.queryByTestId('conflict-stage-pending')).toBeNull());
      expect(document.activeElement).toBe(opener);
    });
  }
});
