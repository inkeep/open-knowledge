import type {
  CloudFolderBranchAnswer,
  CloudFolderBranchProposal,
  CloudFolderBranchRequest,
  CloudFolderConfirmBranchesResult,
  CloudFolderGitCoverage,
  CloudFolderGitCoverageResult,
  CloudFolderGitRepository,
  CloudFolderSafety,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { _resetCloudFolderState } from '@/lib/cloud-folder-state';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { CloudFolderBranchesDialog, CloudFolderBranchRequestHost } from './CloudFolderBranchDialog';

const BRAIN_URL = 'https://ok.example.com/projects/22222222-2222-4222-8222-222222222222';
const FOLDER = '/Users/ada/Code/notes';

const STATUS: CloudFolderSafety = {
  bindingId: 'binding-1',
  generation: 9,
  phase: 'paused',
  holds: [],
  rescanRequired: false,
};

function coverage(revision: string, extraRoot: string | null = null): CloudFolderGitCoverage {
  const root = {
    coverageRoot: '',
    relation: 'root',
    layout: 'main',
    worktreeRoot: FOLDER,
    head: { kind: 'branch', ref: 'refs/heads/docs', resolved: true },
    suggestedRef: 'refs/heads/docs',
    chosenRef: null,
    selectableRefs: ['refs/heads/docs', 'refs/heads/main'],
    omittedRefs: 0,
  } as const;
  return {
    confirmable: true,
    repositories:
      extraRoot === null
        ? [root]
        : [
            root,
            {
              ...root,
              coverageRoot: extraRoot,
              relation: 'child',
              worktreeRoot: `${FOLDER}/${extraRoot}`,
            },
          ],
    blockers: [],
    coverageRevision: revision,
    policyRevision: 1,
    policyState: 'none',
    eligibility: 'held',
    associations: [],
  };
}

afterEach(() => {
  cleanup();
  _resetCloudFolderState();
  Reflect.deleteProperty(window, 'okDesktop');
});

test('a confirmation refused because the repositories changed rechecks them before Confirm works again', async () => {
  const recheck = Promise.withResolvers<CloudFolderGitCoverageResult>();
  const folderGitCoverage = vi
    .fn<() => Promise<CloudFolderGitCoverageResult>>()
    .mockResolvedValueOnce({ ok: true, status: STATUS, coverage: coverage('rev-1') })
    .mockReturnValueOnce(recheck.promise);
  const confirmFolderBranches = vi
    .fn<() => Promise<CloudFolderConfirmBranchesResult>>()
    .mockResolvedValueOnce({
      ok: false,
      reason: 'coverage-changed',
      message: 'the Git repositories in this folder changed',
      status: STATUS,
      problems: [],
      coverageRevision: 'rev-2',
    })
    .mockResolvedValueOnce({ ok: true, status: STATUS, policyRevision: 2 });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { cloud: { folderGitCoverage, confirmFolderBranches } },
  });
  const onOpenChange = vi.fn();
  renderWithI18n(
    <CloudFolderBranchesDialog projectUrl={BRAIN_URL} open={true} onOpenChange={onOpenChange} />,
  );

  const confirm = await screen.findByTestId('cloud-folder-branch-confirm');
  await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
  await userEvent.click(confirm);

  await waitFor(() => expect(folderGitCoverage).toHaveBeenCalledTimes(2));
  expect(await screen.findByText('Checking the Git repositories in this folder')).toBeTruthy();
  expect(screen.getByTestId('cloud-folder-branch-confirm').hasAttribute('disabled')).toBe(true);
  expect(
    screen.getByTestId('cloud-folder-branch-dialog').getAttribute('data-cloud-folder-branch-state'),
  ).toBe('loading');

  recheck.resolve({ ok: true, status: STATUS, coverage: coverage('rev-2', 'tools') });
  expect((await screen.findByTestId('cloud-folder-branch-changes')).textContent).toContain(
    '+ tools',
  );
  const again = screen.getByTestId('cloud-folder-branch-confirm');
  await waitFor(() => expect(again.hasAttribute('disabled')).toBe(false));
  await userEvent.click(again);
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(confirmFolderBranches).toHaveBeenCalledTimes(2);
  expect(confirmFolderBranches).toHaveBeenLastCalledWith(
    expect.objectContaining({ coverageRevision: 'rev-2' }),
  );
});

function installCoverage(shown: CloudFolderGitCoverage) {
  const folderGitCoverage = vi
    .fn<() => Promise<CloudFolderGitCoverageResult>>()
    .mockResolvedValue({ ok: true, status: STATUS, coverage: shown });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { cloud: { folderGitCoverage, confirmFolderBranches: vi.fn() } },
  });
}

test('the switch says pages edited while sync was paused are kept', async () => {
  installCoverage({
    ...coverage('rev-1'),
    associations: [
      {
        coverageRoot: '',
        state: 'branch-mismatch',
        expectedRef: 'refs/heads/main',
        actualRef: 'refs/heads/docs',
        cause: null,
        path: null,
      },
    ],
  });
  renderWithI18n(
    <CloudFolderBranchesDialog projectUrl={BRAIN_URL} open={true} onOpenChange={vi.fn()} />,
  );
  await screen.findByTestId('cloud-folder-branch-confirm');
  expect(await screen.findByRole('heading', { name: 'Sync docs instead?' })).toBeTruthy();
  expect(screen.getByTestId('cloud-folder-branch-confirm').textContent).toBe('Sync docs instead');
  expect(
    screen.getByText(
      "This brain will take the files of each repository's checked-out branch. Edits you made here since sync paused are merged in; where they conflict, both versions are kept. Files only on the branch are added. Pages that aren't on the branch are removed from this brain, unless you edited them while sync was paused.",
    ),
  ).toBeTruthy();
});

test('a folder whose repository was removed while paused is resumed as it is', async () => {
  installCoverage({
    ...coverage('rev-1'),
    repositories: [],
    associations: [
      {
        coverageRoot: '',
        state: 'repository-unavailable',
        expectedRef: 'refs/heads/main',
        actualRef: null,
        cause: null,
        path: null,
      },
    ],
  });
  renderWithI18n(
    <CloudFolderBranchesDialog projectUrl={BRAIN_URL} open={true} onOpenChange={vi.fn()} />,
  );
  const confirm = await screen.findByTestId('cloud-folder-branch-confirm');
  await waitFor(() => expect(confirm.textContent).toBe('Resume sync'));
  expect(screen.getByRole('heading', { name: 'Resume sync' })).toBeTruthy();
  expect(
    screen.getByText(
      "This brain will take the folder's files as they are now. Edits you made here since sync paused are merged in; where they conflict, both versions are kept. Files only in the folder are added. Pages that aren't in the folder are removed from this brain, unless you edited them while sync was paused.",
    ),
  ).toBeTruthy();
});

function repository(overrides: Partial<CloudFolderGitRepository> = {}): CloudFolderGitRepository {
  return {
    coverageRoot: '',
    relation: 'root',
    layout: 'main',
    worktreeRoot: FOLDER,
    head: { kind: 'branch', ref: 'refs/heads/docs', resolved: true },
    suggestedRef: 'refs/heads/docs',
    chosenRef: null,
    selectableRefs: ['refs/heads/docs', 'refs/heads/main'],
    omittedRefs: 0,
    ...overrides,
  };
}

function proposal(overrides: Partial<CloudFolderBranchProposal> = {}): CloudFolderBranchProposal {
  return { confirmable: true, repositories: [repository()], blockers: [], ...overrides };
}

function installBridge() {
  const listeners = new Set<(request: CloudFolderBranchRequest) => void>();
  const answers: CloudFolderBranchAnswer[] = [];
  const answerFolderBranchRequest = vi.fn(async (answer: CloudFolderBranchAnswer) => {
    answers.push(answer);
  });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      cloud: {
        onFolderBranchRequest: (listener: (request: CloudFolderBranchRequest) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        answerFolderBranchRequest,
      },
    },
  });
  return {
    answers,
    answerFolderBranchRequest,
    ask: (request: Partial<CloudFolderBranchRequest> = {}) =>
      act(() => {
        for (const listener of listeners)
          listener({
            requestId: 'request-1',
            projectUrl: BRAIN_URL,
            projectName: 'Notes',
            folder: FOLDER,
            proposal: proposal(),
            ...request,
          });
      }),
    listenerCount: () => listeners.size,
  };
}

describe('choosing branches while a folder is set up', () => {
  test('lists each repository with its path and preselects its current branch, never main', async () => {
    const bridge = installBridge();
    renderWithI18n(<CloudFolderBranchRequestHost />);
    expect(screen.queryByTestId('cloud-folder-branch-dialog')).toBeNull();
    bridge.ask({
      proposal: proposal({
        repositories: [
          repository(),
          repository({
            coverageRoot: 'site',
            relation: 'child',
            worktreeRoot: `${FOLDER}/site`,
            head: { kind: 'branch', ref: 'refs/heads/release', resolved: true },
            suggestedRef: 'refs/heads/release',
            selectableRefs: ['refs/heads/main', 'refs/heads/release'],
          }),
        ],
      }),
    });
    const dialog = await screen.findByTestId('cloud-folder-branch-dialog');
    expect(dialog.textContent).toContain(FOLDER);
    const rows = screen.getAllByTestId('cloud-folder-branch-repository');
    expect(rows.map((row) => row.getAttribute('data-coverage-root'))).toEqual(['', 'site']);
    expect(rows[1]?.textContent).toContain(`${FOLDER}/site`);
    expect(
      screen.getAllByTestId('cloud-folder-branch-synced-from').map((line) => line.textContent),
    ).toEqual(['Syncs from docs', 'Syncs from release']);
    expect(screen.queryByRole('combobox')).toBeNull();
    await userEvent.click(screen.getByTestId('cloud-folder-branch-confirm'));
    await waitFor(() =>
      expect(bridge.answers).toEqual([
        {
          requestId: 'request-1',
          selections: [
            { coverageRoot: '', branchRef: 'refs/heads/docs' },
            { coverageRoot: 'site', branchRef: 'refs/heads/release' },
          ],
        },
      ]),
    );
    expect(screen.queryByTestId('cloud-folder-branch-dialog')).toBeNull();
  });

  test('cancelling answers with no branches', async () => {
    const bridge = installBridge();
    renderWithI18n(<CloudFolderBranchRequestHost />);
    bridge.ask();
    await userEvent.click(await screen.findByTestId('cloud-folder-branch-cancel'));
    await waitFor(() =>
      expect(bridge.answers).toEqual([{ requestId: 'request-1', selections: null }]),
    );
  });

  test('a repository with no branch checked out needs an explicit choice before confirming', async () => {
    const bridge = installBridge();
    renderWithI18n(<CloudFolderBranchRequestHost />);
    bridge.ask({
      proposal: proposal({
        repositories: [repository({ head: { kind: 'detached' }, suggestedRef: null })],
        blockers: [{ kind: 'detached', coverageRoot: '' }],
      }),
    });
    const confirm = await screen.findByTestId('cloud-folder-branch-confirm');
    expect(confirm.hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('cloud-folder-branch-blockers').textContent).toContain(
      'has no branch checked out',
    );
    expect(screen.getByTestId('cloud-folder-branch-synced-from').textContent).toBe(
      'No branch is checked out. Check one out in Git, then try again.',
    );
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(bridge.answers).toEqual([]);
  });

  test('a folder with an unsupported submodule explains why and offers only Close', async () => {
    const bridge = installBridge();
    renderWithI18n(<CloudFolderBranchRequestHost />);
    bridge.ask({
      proposal: proposal({
        confirmable: false,
        blockers: [
          { kind: 'submodule', path: 'vendor/lib', containsRoot: false, state: 'initialized' },
        ],
      }),
    });
    const dialog = await screen.findByTestId('cloud-folder-branch-dialog');
    expect(dialog.textContent).toContain("This folder can't be synced yet");
    expect(screen.getByTestId('cloud-folder-branch-blockers').textContent).toContain(
      "vendor/lib is a Git submodule, which folder sync doesn't support",
    );
    expect(screen.queryByTestId('cloud-folder-branch-confirm')).toBeNull();
    expect(screen.getByTestId('cloud-folder-branch-cancel').textContent).toBe('Close');
    await userEvent.click(screen.getByTestId('cloud-folder-branch-cancel'));
    await waitFor(() =>
      expect(bridge.answers).toEqual([{ requestId: 'request-1', selections: null }]),
    );
  });

  test('a second question cancels the first, and unmounting cancels what is still open', async () => {
    const bridge = installBridge();
    const view = renderWithI18n(<CloudFolderBranchRequestHost />);
    bridge.ask({ requestId: 'request-1' });
    await screen.findByTestId('cloud-folder-branch-dialog');
    bridge.ask({ requestId: 'request-2' });
    await waitFor(() =>
      expect(bridge.answers).toEqual([{ requestId: 'request-1', selections: null }]),
    );
    view.unmount();
    await waitFor(() =>
      expect(bridge.answers).toEqual([
        { requestId: 'request-1', selections: null },
        { requestId: 'request-2', selections: null },
      ]),
    );
    expect(bridge.listenerCount()).toBe(0);
  });
});

function installCoverageBridge() {
  const status: CloudFolderSafety = {
    bindingId: 'binding-1',
    generation: 1,
    phase: 'paused',
    holds: [],
    rescanRequired: false,
  };
  const result: CloudFolderGitCoverageResult = {
    ok: true,
    status,
    coverage: {
      ...proposal(),
      coverageRevision: 'rev-1',
      policyRevision: 1,
      policyState: 'none',
      eligibility: 'held',
      associations: [],
    },
  };
  const folderGitCoverage = vi.fn(async (): Promise<CloudFolderGitCoverageResult> => result);
  const confirmFolderBranches = vi.fn(
    async (): Promise<CloudFolderConfirmBranchesResult> => ({
      ok: false,
      reason: 'selection-rejected',
      message: 'missing branch',
      status,
      problems: [{ kind: 'ref-not-found', coverageRoot: '', branchRef: 'refs/heads/docs' }],
      coverageRevision: 'rev-1',
    }),
  );
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { cloud: { folderGitCoverage, confirmFolderBranches } },
  });
  return { folderGitCoverage, confirmFolderBranches, result, status };
}

describe('rechecking branch coverage', () => {
  test('only a failed coverage load offers a recheck and focus stays on the dialog title while it loads', async () => {
    const bridge = installCoverageBridge();
    bridge.folderGitCoverage.mockResolvedValueOnce({
      ok: false,
      reason: 'busy',
      message: 'busy',
      status: bridge.status,
    });
    renderWithI18n(
      <CloudFolderBranchesDialog projectUrl={BRAIN_URL} open={true} onOpenChange={() => {}} />,
    );
    const recheck = await screen.findByRole('button', { name: 'Recheck Git repositories' });
    const next = Promise.withResolvers<CloudFolderGitCoverageResult>();
    bridge.folderGitCoverage.mockReturnValueOnce(next.promise);
    await userEvent.click(recheck);
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: 'Sync from the checked-out branches?' }),
    );
    expect(screen.queryByTestId('cloud-folder-branch-error')).toBeNull();
    await act(async () => next.resolve(bridge.result));
    await screen.findByTestId('cloud-folder-branch-synced-from');
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: 'Sync docs instead?' }),
    );
    expect(screen.queryByRole('button', { name: 'Recheck Git repositories' })).toBeNull();
    expect(bridge.folderGitCoverage).toHaveBeenCalledTimes(2);
  });

  test('a refused confirmation retains its problems and offers confirmation, without a misleading coverage retry', async () => {
    const bridge = installCoverageBridge();
    renderWithI18n(
      <CloudFolderBranchesDialog projectUrl={BRAIN_URL} open={true} onOpenChange={() => {}} />,
    );
    const confirm = await screen.findByTestId('cloud-folder-branch-confirm');
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
    await userEvent.click(confirm);
    await screen.findByTestId('cloud-folder-branch-problems');
    expect(document.activeElement).toBe(confirm);
    expect(screen.queryByRole('button', { name: 'Recheck Git repositories' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await userEvent.click(confirm);
    await waitFor(() => expect(bridge.confirmFolderBranches).toHaveBeenCalledTimes(2));
    expect(bridge.folderGitCoverage).toHaveBeenCalledTimes(1);
  });
});
