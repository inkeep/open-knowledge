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
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Notice } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

interface ToastCall {
  kind: Notice['tone'];
  text: string;
}

const toasts: ToastCall[] = [];

vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: ({ title, tone }: Notice) => {
        toasts.push({ kind: tone, text: String(title) });
      },
    },
  };
});
vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
});

const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');
const { DiffViewBoundary } = await import('./DiffViewBoundary');
const { _resetCloudFolderState } = await import('@/lib/cloud-folder-state');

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

beforeEach(() => {
  resolveCalls.length = 0;
  stageCalls.length = 0;
  unstageCalls.length = 0;
  toasts.length = 0;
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

describe('resolving a conflict while folder sync is held', () => {
  test('staging and unstaging preserve the real merge view, hunk history, original view and focus', async () => {
    installCloudWindow('both-modified', [REVIEW_HOLD]);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    const original = await screen.findByRole('button', { name: 'Show original' });
    await userEvent.click(original);
    const diff = screen.getByRole('region', { name: `Conflict diff for ${FILE}` });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
    );
    const apply = screen.getByRole('button', { name: 'Stage this choice' });
    await userEvent.click(apply);
    await screen.findByTestId('conflict-staged');
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
    expect(original.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(screen.getByTestId('conflict-unstage'));
    const unstage = screen.getByTestId('conflict-unstage');
    await userEvent.click(unstage);
    await waitFor(() => expect(screen.queryByTestId('conflict-staged')).toBeNull());
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
    expect(original.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(screen.getByTestId('conflict-held-notice'));
    await userEvent.click(apply);
    await waitFor(() => expect(stageCalls).toHaveLength(2));
    expect(stageCalls[1]?.manualContent).toBe(stageCalls[0]?.manualContent);
  });

  test('a successful stage remains authoritative when its follow-up read fails', async () => {
    const fetchContent = installCloudWindow('both-modified', [REVIEW_HOLD]);
    stageResults = [
      {
        ok: true,
        status: { ...safety([REVIEW_HOLD]), stagedChoicesRevision: 'command-confirmed' },
        staged: { conflictId: DOC, strategy: 'content', stagedAtMs: 5 },
      },
    ];
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await screen.findByRole('button', { name: 'Show original' });
    const diff = screen.getByRole('region', { name: `Conflict diff for ${FILE}` });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
    );
    fetchContent.mockResolvedValue(null);
    await userEvent.click(screen.getByRole('button', { name: 'Stage this choice' }));
    await screen.findByTestId('conflict-refresh-error');
    expect(screen.getByTestId('conflict-staged').textContent).toContain(
      'Staged: Use the merged version',
    );
    expect(screen.getByTestId('conflict-staged').textContent).not.toContain('Last confirmed');
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
  });

  test('retrying a failed staged-choice refresh keeps focus on the persistent notice and preserves the merge', async () => {
    const fetchContent = installCloudWindow('both-modified', [REVIEW_HOLD]);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await screen.findByRole('button', { name: 'Show original' });
    const diff = screen.getByRole('region', { name: `Conflict diff for ${FILE}` });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
    );
    fetchContent.mockResolvedValueOnce(null);
    await userEvent.click(screen.getByRole('button', { name: 'Stage this choice' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const next = Promise.withResolvers<CloudFolderConflictContent | null>();
    fetchContent.mockReturnValueOnce(next.promise);
    await userEvent.click(retry);
    expect(screen.queryByTestId('conflict-refresh-error')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('conflict-held-notice'));
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    await act(async () => next.resolve(conflictContent('both-modified')));
    expect(document.activeElement).toBe(screen.getByTestId('conflict-held-notice'));
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
    expect(screen.getByTestId('conflict-staged').textContent).toContain(
      'Staged: Use the merged version',
    );
  });

  test('a stale conflict outside a hold reports refresh failure and retries without losing the merge', async () => {
    const fetchContent = installCloudWindow('both-modified', []);
    resolveResults = [{ ok: false, reason: 'stale', message: 'conflict changed' }];
    const { container } = render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    const diff = await screen.findByRole('region', { name: `Conflict diff for ${FILE}` });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
    );
    fetchContent.mockResolvedValueOnce(null);
    await userEvent.click(screen.getByRole('button', { name: 'Apply changes' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByRole('alert').textContent).toContain("Couldn't refresh this conflict");
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
    await userEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId('conflict-refresh-error')).toBeNull());
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    expect(document.activeElement).toBe(container.firstElementChild);
  });

  test('unrelated daemon activity never refetches loaded conflict content', async () => {
    const fetchContent = installCloudWindow('both-modified', [REVIEW_HOLD]);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await screen.findByRole('button', { name: 'Show original' });
    const count = fetchContent.mock.calls.length;
    await act(async () => {
      stateListener?.({
        projectUrl: BRAIN_URL,
        state: { ...folderState([REVIEW_HOLD]), updatedAt: 2, pending: 3 },
      });
    });
    expect(fetchContent).toHaveBeenCalledTimes(count);
  });

  test('unrelated daemon events do not cancel a pending initial read', async () => {
    const fetchContent = installCloudWindow('both-modified', [REVIEW_HOLD]);
    const next = Promise.withResolvers<CloudFolderConflictContent | null>();
    fetchContent.mockReturnValue(next.promise);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await act(async () => {});
    const count = fetchContent.mock.calls.length;
    await act(async () => {
      for (let updatedAt = 2; updatedAt < 7; updatedAt++)
        stateListener?.({
          projectUrl: BRAIN_URL,
          state: { ...folderState([REVIEW_HOLD]), updatedAt },
        });
    });
    expect(fetchContent).toHaveBeenCalledTimes(count);
    await act(async () => next.resolve(conflictContent('both-modified')));
    await screen.findByRole('button', { name: 'Show original' });
  });

  test('another window replacing a staged choice with the same count refreshes only its revision', async () => {
    const fetchContent = installCloudWindow('both-modified', [REVIEW_HOLD]);
    daemonStaged = { conflictId: DOC, strategy: 'cloud', stagedAtMs: 5 };
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await screen.findByTestId('conflict-staged');
    const diff = screen.getByRole('region', { name: `Conflict diff for ${FILE}` });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
    );
    const count = fetchContent.mock.calls.length;
    daemonStaged = { conflictId: DOC, strategy: 'mine', stagedAtMs: 6 };
    act(() =>
      stateListener?.({
        projectUrl: BRAIN_URL,
        state: {
          ...folderState([REVIEW_HOLD]),
          safety: { ...safety([REVIEW_HOLD]), stagedChoicesRevision: 'changed-choice' },
        },
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('conflict-staged').textContent).toContain(
        "Keep this computer's version",
      ),
    );
    expect(fetchContent).toHaveBeenCalledTimes(count + 1);
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
  });

  test('a generation refresh keeps merge history and focus, and a failed refresh retains the last confirmed staged choice', async () => {
    const fetchContent = installCloudWindow('both-modified', [REVIEW_HOLD]);
    daemonStaged = { conflictId: DOC, strategy: 'cloud', stagedAtMs: 5 };
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await screen.findByTestId('conflict-staged');
    const diff = screen.getByRole('region', { name: `Conflict diff for ${FILE}` });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
    );
    const unstage = screen.getByTestId('conflict-unstage');
    unstage.focus();
    const next = Promise.withResolvers<CloudFolderConflictContent | null>();
    fetchContent.mockReturnValueOnce(next.promise);
    act(() =>
      stateListener?.({
        projectUrl: BRAIN_URL,
        state: {
          ...folderState([REVIEW_HOLD]),
          safety: { ...safety([REVIEW_HOLD]), generation: 10 },
        },
      }),
    );
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    expect(document.activeElement).toBe(unstage);
    await act(async () => next.resolve(null));
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
    expect(screen.getByTestId('conflict-staged').textContent).toContain('Last confirmed');
    expect(screen.getByTestId('conflict-refresh-error')).toBeTruthy();
    expect(document.activeElement).toBe(unstage);
    daemonStaged = null;
    act(() =>
      stateListener?.({
        projectUrl: BRAIN_URL,
        state: { ...folderState([]), safety: { ...safety([]), generation: 11 } },
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('conflict-held-notice')).toBeNull());
    expect(screen.getByRole('region', { name: `Conflict diff for ${FILE}` })).toBe(diff);
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(false);
  });

  test('fresh mounts read staged choices from the daemon and discard choices the daemon removed', async () => {
    installCloudWindow('modify-delete', [REVIEW_HOLD]);
    daemonStaged = { conflictId: DOC, strategy: 'cloud', stagedAtMs: 5 };
    const first = render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    expect((await screen.findByTestId('conflict-staged')).textContent).toContain(
      'Accept their deletion',
    );
    await userEvent.click(screen.getByTestId('conflict-keep-mine'));
    await userEvent.click(screen.getByTestId('conflict-stage-confirm'));
    await waitFor(() => expect(stageCalls).toHaveLength(1));
    expect((await screen.findByTestId('conflict-staged')).textContent).toContain(
      "Keep this computer's version",
    );
    first.unmount();
    daemonStaged = null;
    render(<DiffViewBoundary documentPath={DOC} conflict={{ ...ENTRY, detectedAt: 'later' }} />);
    await screen.findByTestId('conflict-held-notice');
    expect(screen.queryByTestId('conflict-staged')).toBeNull();
  });

  test('a staged-choice revision refreshes staging while the same conflict stays mounted', async () => {
    installCloudWindow('modify-delete', [REVIEW_HOLD]);
    daemonStaged = { conflictId: DOC, strategy: 'cloud', stagedAtMs: 5 };
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await screen.findByTestId('conflict-staged');
    daemonStaged = null;
    act(() =>
      stateListener?.({
        projectUrl: BRAIN_URL,
        state: {
          ...folderState([REVIEW_HOLD]),
          safety: { ...safety([REVIEW_HOLD]), stagedChoicesRevision: 'choice-2' },
          updatedAt: 2,
        },
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('conflict-staged')).toBeNull());
    expect(screen.getByTestId('conflict-held-notice')).toBeTruthy();
  });

  test('without a hold the same choice resolves at once and no staging notice shows', async () => {
    installCloudWindow('modify-delete', []);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await userEvent.click(await screen.findByTestId('conflict-keep-mine'));
    expect(resolveCalls).toEqual([{ documentPath: DOC, resolution: { strategy: 'mine' } }]);
    expect(screen.queryByTestId('conflict-held-notice')).toBeNull();
    expect(stageCalls).toEqual([]);
  });

  test('under a hold a choice is staged, never resolved, and the staged state can be removed', async () => {
    installCloudWindow('modify-delete', [REVIEW_HOLD]);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    const notice = await screen.findByTestId('conflict-held-notice');
    expect(notice.textContent).toContain(
      "It applies only after this folder's changes are reviewed and applied.",
    );

    await userEvent.click(await screen.findByTestId('conflict-accept-deletion'));
    expect(resolveCalls).toEqual([]);
    expect(screen.getByTestId('conflict-stage-pending').textContent).toContain(
      'Your choice: Accept their deletion',
    );
    await userEvent.click(screen.getByTestId('conflict-stage-confirm'));
    await waitFor(() => expect(stageCalls).toHaveLength(1));
    expect(stageCalls[0]).toEqual({
      projectUrl: BRAIN_URL,
      bindingId: 'binding-1',
      generation: 9,
      conflictId: DOC,
      conflictRevision: 'rev-1',
      strategy: 'cloud',
    });
    const staged = await screen.findByTestId('conflict-staged');
    expect(staged.textContent).toContain('Staged: Accept their deletion. Not applied yet.');
    expect(resolveCalls).toEqual([]);
    expect(toasts.map((toast) => toast.text).join(' ')).not.toMatch(/resolved/i);

    await userEvent.click(screen.getByTestId('conflict-keep-mine'));
    await userEvent.click(screen.getByTestId('conflict-stage-confirm'));
    await waitFor(() => expect(stageCalls).toHaveLength(2));
    expect(stageCalls[1]?.strategy).toBe('mine');
    expect((await screen.findByTestId('conflict-staged')).textContent).toContain(
      "Staged: Keep this computer's version.",
    );

    await userEvent.click(screen.getByTestId('conflict-unstage'));
    await waitFor(() => expect(unstageCalls).toHaveLength(1));
    expect(unstageCalls[0]).toEqual({
      projectUrl: BRAIN_URL,
      bindingId: 'binding-1',
      generation: 9,
      conflictId: DOC,
    });
    await waitFor(() => expect(screen.queryByTestId('conflict-staged')).toBeNull());
    expect(resolveCalls).toEqual([]);
  });

  test('a resolve the folder host holds offers to stage the same choice instead', async () => {
    installCloudWindow('modify-delete', []);
    resolveResults = [
      { ok: false, reason: 'held-stage-instead', message: 'folder sync is paused' },
    ];
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await userEvent.click(await screen.findByTestId('conflict-keep-mine'));
    expect(resolveCalls).toHaveLength(1);
    expect((await screen.findByTestId('conflict-held-notice')).textContent).toContain(
      'Folder sync is paused',
    );
    expect(screen.getByTestId('conflict-stage-pending').textContent).toContain(
      "Your choice: Keep this computer's version",
    );
    await userEvent.click(screen.getByTestId('conflict-stage-confirm'));
    await waitFor(() => expect(stageCalls).toHaveLength(1));
    expect(stageCalls[0]?.strategy).toBe('mine');
    expect(resolveCalls).toHaveLength(1);
  });

  test('when the hold is already gone, staging is refused and the person is asked to choose again', async () => {
    installCloudWindow('modify-delete', []);
    resolveResults = [{ ok: false, reason: 'held-stage-instead', message: 'paused' }];
    stageResults = [
      { ok: false, reason: 'not-held', message: 'no safety hold', status: safety([]) },
    ];
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await userEvent.click(await screen.findByTestId('conflict-keep-mine'));
    await userEvent.click(await screen.findByTestId('conflict-stage-confirm'));
    await waitFor(() => expect(screen.queryByTestId('conflict-held-notice')).toBeNull());
    expect(toasts.at(-1)?.text).toBe(
      "Folder sync isn't paused anymore. Choose again to resolve this conflict now.",
    );
    expect(resolveCalls).toHaveLength(1);
  });

  test('a merged result under a hold is staged with its content by Stage this choice', async () => {
    installCloudWindow('both-modified', [REVIEW_HOLD]);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Use the cloud change for conflict 1' }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Stage this choice' }));
    await waitFor(() => expect(stageCalls).toHaveLength(1));
    expect(stageCalls[0]).toMatchObject({ strategy: 'content', conflictRevision: 'rev-1' });
    expect(stageCalls[0]?.manualContent).toContain('ship in Q4');
    expect(resolveCalls).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
  });
});
