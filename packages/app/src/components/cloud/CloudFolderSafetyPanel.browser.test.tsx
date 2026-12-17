import type {
  CloudFolderConfirmBranchesResult,
  CloudFolderGitCoverage,
  CloudFolderGitCoverageResult,
  CloudFolderReviewCounts,
  CloudFolderReviewStatusResult,
  CloudFolderSafety,
  CloudFolderSafetyCommandResult,
  CloudFolderSafetyHold,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { holdCopy, holdDetailLines } from '@/lib/cloud-folder-safety';
import { _resetCloudFolderState } from '@/lib/cloud-folder-state';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import { CloudFolderSafetyPanel } from './CloudFolderSafetyPanel';

const BRAIN_URL = 'https://ok.example.com/projects/22222222-2222-4222-8222-222222222222';
const NOW = new Date(2026, 10, 19, 15, 0).getTime();
const EARLIER = new Date(2026, 10, 17, 9, 5).getTime();
const LATER = new Date(2026, 10, 18, 10, 30).getTime();
const FOLDER = '/Users/ada/Documents/Field notes';

function hold(kind: string, detail: CloudFolderSafetyHold['detail'] = {}): CloudFolderSafetyHold {
  return { kind, since: 1, detail };
}

function safety(
  holds: readonly CloudFolderSafetyHold[],
  overrides: Partial<CloudFolderSafety> = {},
): CloudFolderSafety {
  return {
    bindingId: 'binding-1',
    generation: 7,
    phase: holds.length > 0 ? 'paused' : 'ready',
    holds,
    rescanRequired: false,
    ...overrides,
  };
}

function coverage(overrides: Partial<CloudFolderGitCoverage> = {}): CloudFolderGitCoverage {
  return {
    coverageRevision: 'rev-1',
    policyRevision: 0,
    policyState: 'none',
    confirmable: true,
    eligibility: 'held',
    associations: [],
    blockers: [],
    repositories: [
      {
        coverageRoot: '',
        relation: 'root',
        layout: 'main',
        worktreeRoot: FOLDER,
        head: { kind: 'branch', ref: 'refs/heads/work', resolved: true },
        suggestedRef: 'refs/heads/work',
        chosenRef: null,
        selectableRefs: ['refs/heads/main', 'refs/heads/work'],
        omittedRefs: 0,
      },
    ],
    ...overrides,
  };
}

interface Bridge {
  folderSafetyStatus: ReturnType<typeof vi.fn>;
  reconnectFolder: ReturnType<typeof vi.fn>;
  confirmFolderReplacement: ReturnType<typeof vi.fn>;
  folderGitCoverage: ReturnType<typeof vi.fn>;
  confirmFolderBranches: ReturnType<typeof vi.fn>;
}

function installBridge(current: CloudFolderSafety): Bridge {
  const ok = async (): Promise<CloudFolderSafetyCommandResult> => ({ ok: true, status: current });
  const bridge: Bridge = {
    folderSafetyStatus: vi.fn(ok),
    reconnectFolder: vi.fn(ok),
    confirmFolderReplacement: vi.fn(ok),
    folderGitCoverage: vi.fn(
      async (): Promise<CloudFolderGitCoverageResult> => ({
        ok: true,
        status: { ...current, generation: 9 },
        coverage: coverage(),
      }),
    ),
    confirmFolderBranches: vi.fn(
      async (): Promise<CloudFolderConfirmBranchesResult> => ({
        ok: true,
        status: safety([]),
        policyRevision: 1,
      }),
    ),
  };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { cloud: bridge },
  });
  return bridge;
}

function renderPanel(current: CloudFolderSafety) {
  return render(<CloudFolderSafetyPanel projectUrl={BRAIN_URL} safety={current} />);
}

afterEach(() => {
  cleanup();
  _resetCloudFolderState();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

const HOLD_CASES: readonly {
  readonly kind: string;
  readonly detail: CloudFolderSafetyHold['detail'];
  readonly title: string;
  readonly action: string | null;
  readonly mentions?: string;
  readonly label?: string;
}[] = [
  {
    kind: 'branch-selection-required',
    detail: {},
    title: 'Sync the checked-out branch instead to resume',
    action: 'choose-branches',
    label: 'Sync from the checked-out branches',
  },
  {
    kind: 'branch-mismatch',
    detail: {
      associations: JSON.stringify([
        {
          coverageRoot: 'sub/repo',
          state: 'branch-mismatch',
          expectedRef: 'refs/heads/main',
          actualRef: 'refs/heads/feature',
          cause: null,
          path: null,
        },
      ]),
    },
    title: 'A repository is on a different branch',
    action: 'choose-branches',
    mentions: 'sub/repo is on feature, expected main',
    label: 'Sync feature instead',
  },
  {
    kind: 'git-unverified',
    detail: { cause: 'operation-in-progress', path: '/repo/.git/index.lock' },
    title: "Git repositories couldn't be checked",
    action: null,
    mentions: '/repo/.git/index.lock',
  },
  {
    kind: 'submodule-unsupported',
    detail: { coverageRoot: 'vendor/lib' },
    title: "Git submodules aren't supported",
    action: null,
    mentions: 'vendor/lib',
  },
  {
    kind: 'binding-disabled',
    detail: { cause: 'turned-off' },
    title: 'Syncing was stopped for this folder',
    action: null,
  },
  {
    kind: 'protocol-upgrade-required',
    detail: {},
    title: 'Update OpenKnowledge to keep syncing',
    action: null,
  },
  {
    kind: 'access-unavailable',
    detail: {},
    title: 'Access to this brain is unavailable',
    action: null,
  },
  {
    kind: 'state-repair-needed',
    detail: { cause: 'unreadable' },
    title: 'Sync state needs repair',
    action: null,
  },
  {
    kind: 'outcome-checking',
    detail: {},
    title: 'Checking whether earlier changes were applied',
    action: null,
  },
];

test('deferred local recovery names the unreadable path and says it will check again', () => {
  const current = safety([
    hold('batch-interrupted', {
      cause: 'local-recovery',
      reviewId: 'review-1',
      path: 'notes/plan.md',
    }),
  ]);
  installBridge(current);
  renderPanel(current);
  expect(screen.getByTestId('cloud-folder-hold').textContent).toContain(
    "notes/plan.md couldn't be read on this device. Restore access. Folder sync will check again.",
  );
  expect(within(screen.getByTestId('cloud-folder-hold')).queryAllByRole('button')).toHaveLength(0);
});

test('a nonlocal recovery pause does not blame file access or offer a fresh-review action', () => {
  const current = safety([
    hold('batch-interrupted', { cause: 'recovery-pending', path: 'notes/plan.md' }),
  ]);
  installBridge(current);
  renderPanel(current);
  const item = screen.getByTestId('cloud-folder-hold');
  expect(item.textContent).toContain(
    'Recovery for notes/plan.md is waiting. Folder sync will check again. If this continues, check your Cloud sign-in and file access, then contact support.',
  );
  expect(item.textContent).not.toContain('Restore access');
  expect(within(item).queryAllByRole('button')).toHaveLength(0);
});

test('a local recovery with an empty path has a translated subject and no fresh-review action', () => {
  const copy = holdCopy(hold('batch-interrupted', { cause: 'local-recovery', path: '' }));
  expect(copy.explanation).toBe(
    "A reviewed file couldn't be read on this device. Restore access. Folder sync will check again.",
  );
  expect(copy.action).toBeNull();
});

describe('each hold explains itself and offers its own action', () => {
  test.each(HOLD_CASES)('$kind', ({ kind, detail, title, action, mentions, label }) => {
    installBridge(safety([hold(kind, detail)]));
    renderPanel(safety([hold(kind, detail)]));
    const item = screen.getByTestId('cloud-folder-hold');
    expect(item.getAttribute('data-hold-kind')).toBe(kind);
    expect(item.textContent).toContain(title);
    expect(item.textContent?.length ?? 0).toBeGreaterThan(title.length + 20);
    if (mentions !== undefined) expect(item.textContent).toContain(mentions);
    const buttons = within(item).queryAllByRole('button');
    if (action === null) expect(buttons).toHaveLength(0);
    else expect(within(item).getByTestId(`cloud-folder-hold-action-${action}`)).toBeTruthy();
    if (label !== undefined) expect(within(item).getByRole('button', { name: label })).toBeTruthy();
  });

  test('a review hold leaves a slot for the review action and offers no other button', () => {
    installBridge(safety([hold('bulk-review-required')]));
    render(
      <CloudFolderSafetyPanel
        projectUrl={BRAIN_URL}
        safety={safety([hold('bulk-review-required')])}
        reviewAction={(shown) => <span data-testid="review-entry">{shown.kind}</span>}
      />,
    );
    const item = screen.getByTestId('cloud-folder-hold');
    expect(item.textContent).toContain('Changes are waiting for review');
    expect(within(item).getByTestId('cloud-folder-hold-review-slot').textContent).toBe(
      'bulk-review-required',
    );
    expect(within(item).queryAllByRole('button')).toHaveLength(0);
  });
});

describe('several holds at once', () => {
  test.each([0, 1])(
    'an update pauses registration without a separate fix or retry promise (pending=%i)',
    (pending) => {
      const current = safety([
        hold('outcome-checking', { cause: 'batch-registration', registrations: 1, pending }),
        hold('protocol-upgrade-required', { cause: 'client-outdated' }),
      ]);
      installBridge(current);
      renderPanel(current);

      const panel = screen.getByRole('alert');
      expect(within(panel).getByText('Update OpenKnowledge to keep syncing')).toBeVisible();
      expect(panel.textContent).not.toMatch(/retries automatically|each reason needs its own fix/i);
      if (pending > 0) {
        expect(
          within(panel).getByText('Checking whether earlier changes were applied'),
        ).toBeVisible();
      }
    },
  );

  test.each([
    ['branch-mismatch', 'Sync from the checked-out branches'],
    ['bulk-review-required', 'Review changes'],
  ])(
    'a %s beside a change waiting on an update keeps its own action and says sync stays paused until every reason is resolved',
    (independent, action) => {
      const current = safety([
        hold('outcome-checking', { cause: 'batch-registration', registrations: 1, pending: 1 }),
        hold('protocol-upgrade-required', { cause: 'client-outdated' }),
        hold(independent),
      ]);
      installBridge(current);
      renderPanel(current);

      const panel = screen.getByRole('alert');
      expect(within(panel).getByText('Update OpenKnowledge to keep syncing')).toBeVisible();
      expect(
        within(panel).getByText('Checking whether earlier changes were applied'),
      ).toBeVisible();
      expect(
        within(panel)
          .getAllByTestId('cloud-folder-hold')
          .map((item) => item.getAttribute('data-hold-kind')),
      ).toContain(independent);
      expect(within(panel).getByRole('button', { name: action })).toBeEnabled();
      expect(
        within(panel).getByText('Sync stays paused until every reason here is resolved.'),
      ).toBeVisible();
      expect(panel.textContent).not.toMatch(/each reason needs its own fix|resumes on its own/i);
    },
  );

  test.each([
    ['a different branch', hold('branch-mismatch'), 'switch the brain to the checked-out branch'],
    [
      'no branch checked out',
      hold('branch-mismatch', {
        source: 'git-coverage',
        reason: 'detached',
        associations: JSON.stringify([
          {
            coverageRoot: '',
            state: 'detached',
            expectedRef: 'refs/heads/trunk',
            actualRef: null,
            cause: null,
            path: null,
          },
        ]),
      }),
      'Check out a branch in Git',
    ],
  ])(
    'a repository on %s beside a change waiting on an update keeps its remedy without promising sync resumes on its own',
    (_case, branch, remedy) => {
      const current = safety([
        hold('outcome-checking', { cause: 'batch-registration', registrations: 1, pending: 1 }),
        hold('protocol-upgrade-required', { cause: 'client-outdated' }),
        branch,
      ]);
      installBridge(current);
      const view = renderPanel(current);

      const row = within(screen.getByRole('alert'))
        .getAllByTestId('cloud-folder-hold')
        .find((item) => item.getAttribute('data-hold-kind') === 'branch-mismatch');
      expect(row?.textContent).toContain(remedy);
      expect(screen.getByRole('alert').textContent).not.toMatch(/resumes on its own/i);

      view.unmount();
      installBridge(safety([branch]));
      renderPanel(safety([branch]));
      expect(screen.getByRole('alert').textContent).toMatch(/resumes on its own/i);
    },
  );

  test('a repository on a different branch under an update with no waiting change keeps its remedy without promising sync resumes on its own', () => {
    const current = safety([
      hold('protocol-upgrade-required', { cause: 'client-outdated' }),
      hold('branch-mismatch'),
    ]);
    installBridge(current);
    renderPanel(current);

    const panel = screen.getByRole('alert');
    expect(within(panel).getByText('Update OpenKnowledge to keep syncing')).toBeVisible();
    expect(panel.textContent).toContain('switch the brain to the checked-out branch');
    expect(panel.textContent).not.toMatch(/resumes on its own/i);
  });

  test('a Git check still in progress beside a change waiting on an update names the wait in every row without promising sync resumes on its own', () => {
    const git = hold('git-unverified', {
      cause: 'operation-in-progress',
      associations: JSON.stringify([
        { state: 'unverified', cause: 'operation-in-progress', coverageRoot: 'busy-repo' },
        { state: 'unverified', cause: 'git-settling', coverageRoot: 'settling-repo' },
      ]),
    });
    const current = safety([
      hold('outcome-checking', { cause: 'batch-registration', registrations: 1, pending: 1 }),
      hold('protocol-upgrade-required', { cause: 'client-outdated' }),
      git,
    ]);
    installBridge(current);
    const view = renderPanel(current);

    const panel = screen.getByRole('alert');
    expect(within(panel).getByText('Update OpenKnowledge to keep syncing')).toBeVisible();
    expect(panel.textContent).toContain('busy-repo: A Git operation is still in progress');
    expect(panel.textContent).toContain('settling-repo: Git is changing in this folder');
    expect(panel.textContent).not.toMatch(/resumes on its own/i);

    view.unmount();
    installBridge(safety([git]));
    renderPanel(safety([git]));
    expect(screen.getAllByText(/resumes on its own/i)).toHaveLength(2);
  });

  test.each([
    [
      'changed-during-scan',
      'moving-repo: Files in this folder changed while Git was being checked.',
    ],
    ['aborted', 'moving-repo: The Git check stopped before it finished.'],
  ])(
    'a Git check ending in %s beside a change waiting on an update still says why the check did not finish',
    (cause, explanation) => {
      const git = hold('git-unverified', { cause, coverageRoot: 'moving-repo' });
      const current = safety([
        hold('outcome-checking', { cause: 'batch-registration', registrations: 1, pending: 1 }),
        hold('protocol-upgrade-required', { cause: 'client-outdated' }),
        git,
      ]);
      installBridge(current);
      const view = renderPanel(current);

      const panel = screen.getByRole('alert');
      expect(within(panel).getByText('Update OpenKnowledge to keep syncing')).toBeVisible();
      expect(panel.textContent).toContain(explanation);
      expect(panel.textContent).not.toMatch(/resumes on its own/i);

      view.unmount();
      installBridge(safety([git]));
      renderPanel(safety([git]));
      expect(screen.getByRole('alert').textContent).toContain(
        `${explanation} Sync resumes on its own once the check succeeds.`,
      );
    },
  );

  test('every hold is listed in importance order with its own action and none implies it clears the rest', () => {
    const holds = [
      hold('bulk-review-required'),
      hold('branch-mismatch'),
      hold('protocol-upgrade-required'),
    ];
    installBridge(safety(holds));
    renderPanel(safety(holds));
    const items = screen.getAllByTestId('cloud-folder-hold');
    expect(items.map((item) => item.getAttribute('data-hold-kind'))).toEqual([
      'protocol-upgrade-required',
      'branch-mismatch',
      'bulk-review-required',
    ]);
    expect(screen.getByRole('button', { name: 'Sync from the checked-out branches' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Review changes' })).toBeTruthy();
    expect(screen.getByTestId('cloud-folder-safety-each').textContent).toContain(
      "Resolving one doesn't clear the others",
    );
  });

  test('a single hold does not add the several-reasons note', () => {
    installBridge(safety([hold('branch-mismatch')]));
    renderPanel(safety([hold('branch-mismatch')]));
    expect(screen.getAllByTestId('cloud-folder-hold')).toHaveLength(1);
    expect(screen.queryByTestId('cloud-folder-safety-each')).toBeNull();
  });
});

describe('holds another surface explains', () => {
  const missing = hold('root-missing', { cause: 'absent' });
  const replaced = hold('root-replaced', { cause: 'identity-changed' });
  const registering = hold('access-unavailable', { cause: 'folder-sync-unregistered' });

  test('a folder that is not found, or is still registering, shows nothing', () => {
    const shown = safety([missing, replaced, registering]);
    installBridge(shown);
    renderPanel(shown);
    expect(screen.queryByTestId('cloud-folder-safety')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test.each([
    [
      'registration first, as the sync process reports it',
      ['folder-sync-unregistered', 'folder-sync-forbidden'],
    ],
    ['refusal first', ['folder-sync-forbidden', 'folder-sync-unregistered']],
  ] as const)(
    'a registering folder the cloud refused shows the access problem (%s)',
    (_order, order) => {
      const causes = order.map((cause, index) => ({ since: index + 1, detail: { cause } }));
      const shown = safety([
        { kind: 'access-unavailable', since: 1, detail: { cause: order[0] }, causes },
      ]);
      installBridge(shown);
      renderPanel(shown);
      expect(
        screen.getAllByTestId('cloud-folder-hold').map((item) => item.dataset.holdKind),
      ).toEqual(['access-unavailable']);
      expect(screen.getByText('Access to this brain is unavailable')).toBeVisible();
    },
  );

  test('alongside a repair, a registering folder does not add a second reason', () => {
    const shown = safety([
      hold('state-repair-needed', { cause: 'replacement-conflict' }),
      registering,
    ]);
    installBridge(shown);
    renderPanel(shown);
    expect(screen.getAllByTestId('cloud-folder-hold').map((item) => item.dataset.holdKind)).toEqual(
      ['state-repair-needed'],
    );
    expect(screen.queryByText('Access to this brain is unavailable')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-safety-each')).toBeNull();
  });
});

describe('phase without holds', () => {
  test.each(['settling', 'checking', 'applying', 'pausing', 'paused'] as const)(
    '%s work without a hold or outcomes shows nothing',
    (phase) => {
      const shown = safety([], { phase });
      installBridge(shown);
      renderPanel(shown);
      expect(screen.queryByTestId('cloud-folder-safety')).toBeNull();
    },
  );

  test.each(['settling', 'checking', 'applying', 'pausing'] as const)(
    '%s work without a hold shows nothing, even with outcomes to report',
    (phase) => {
      const shown = safety([], {
        phase,
        pendingOutcomeCount: 1,
        outcomes: { applied: 3, refused: 1, checking: 1, notAttempted: 0, interrupted: false },
      });
      installBridge(shown);
      renderPanel(shown);
      expect(screen.queryByTestId('cloud-folder-safety')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    },
  );

  test('a ready folder with no holds shows no safety panel', () => {
    const ready = safety([]);
    installBridge(ready);
    renderPanel(ready);
    expect(screen.queryByTestId('cloud-folder-safety')).toBeNull();
  });
});

describe('actions carry the binding id and generation', () => {
  test('actions are disabled while no binding id is known', () => {
    const shown = safety([hold('branch-selection-required')], { bindingId: null });
    installBridge(shown);
    renderPanel(shown);
    expect(
      screen.getByRole('button', { name: 'Sync from the checked-out branches' }),
    ).toBeDisabled();
  });

  test('Sync instead confirms the checked-out branch with the generation and revision it was shown', async () => {
    const shown = safety([hold('branch-selection-required')]);
    const bridge = installBridge(shown);
    renderPanel(shown);
    fireEvent.click(screen.getByTestId('cloud-folder-hold-action-choose-branches'));
    const line = await screen.findByTestId('cloud-folder-branch-synced-from');
    expect(line.textContent).toBe('Syncs from work');
    fireEvent.click(screen.getByTestId('cloud-folder-branch-confirm'));
    await waitFor(() =>
      expect(bridge.confirmFolderBranches).toHaveBeenCalledWith({
        projectUrl: BRAIN_URL,
        bindingId: 'binding-1',
        generation: 9,
        coverageRevision: 'rev-1',
        selections: [{ coverageRoot: '', branchRef: 'refs/heads/work' }],
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-branch-dialog')).toBeNull());
  });

  test('a failed branch check stops its spinner and Retry loads coverage again', async () => {
    const shown = safety([hold('branch-selection-required')]);
    const bridge = installBridge(shown);
    bridge.folderGitCoverage.mockResolvedValueOnce({
      ok: false,
      reason: 'busy',
      message: 'unavailable',
      status: shown,
    });
    renderPanel(shown);
    fireEvent.click(screen.getByTestId('cloud-folder-hold-action-choose-branches'));
    await screen.findByTestId('cloud-folder-branch-error');
    expect(screen.queryByText('Checking the Git repositories in this folder')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Recheck Git repositories' }));
    await screen.findByTestId('cloud-folder-branch-synced-from');
    expect(bridge.folderGitCoverage).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('cloud-folder-branch-error')).toBeNull();
  });

  test('branch confirmation problems are announced while keeping native list semantics', async () => {
    const shown = safety([hold('branch-selection-required')]);
    const bridge = installBridge(shown);
    bridge.confirmFolderBranches.mockResolvedValueOnce({
      ok: false,
      reason: 'selection-rejected',
      message: 'missing branch',
      status: shown,
      problems: [{ kind: 'ref-not-found', coverageRoot: '', branchRef: 'refs/heads/work' }],
      coverageRevision: 'rev-1',
    });
    renderPanel(shown);
    fireEvent.click(screen.getByTestId('cloud-folder-hold-action-choose-branches'));
    await page.getByTestId('cloud-folder-branch-confirm').click();
    const alert = await screen.findByTestId('cloud-folder-branch-problems');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(within(alert).getByRole('list')).toBeTruthy();
    expect(within(alert).getAllByRole('listitem')).toHaveLength(1);
  });

  test('a branch confirmation refused because coverage changed re-fetches and shows what changed', async () => {
    const shown = safety([hold('branch-selection-required')]);
    const bridge = installBridge(shown);
    bridge.confirmFolderBranches.mockResolvedValueOnce({
      ok: false,
      reason: 'coverage-changed',
      message: 'the Git repositories in this folder changed',
      status: shown,
      problems: [],
      coverageRevision: 'rev-2',
    } satisfies CloudFolderConfirmBranchesResult);
    bridge.folderGitCoverage
      .mockResolvedValueOnce({ ok: true, status: shown, coverage: coverage() })
      .mockResolvedValueOnce({
        ok: true,
        status: { ...shown, generation: 10 },
        coverage: coverage({
          coverageRevision: 'rev-2',
          repositories: [
            ...coverage().repositories,
            {
              coverageRoot: 'tools',
              relation: 'child',
              layout: 'main',
              worktreeRoot: `${FOLDER}/tools`,
              head: { kind: 'branch', ref: 'refs/heads/dev', resolved: true },
              suggestedRef: 'refs/heads/dev',
              chosenRef: null,
              selectableRefs: ['refs/heads/dev'],
              omittedRefs: 0,
            },
          ],
        }),
      });
    renderPanel(shown);
    fireEvent.click(screen.getByTestId('cloud-folder-hold-action-choose-branches'));
    await page.getByTestId('cloud-folder-branch-confirm').click();
    const notice = await screen.findByTestId('cloud-folder-branch-notice');
    expect(notice.textContent).toContain('changed since they were shown');
    expect(screen.getByTestId('cloud-folder-branch-changes').textContent).toContain('+ tools');
    expect(bridge.folderGitCoverage).toHaveBeenCalledTimes(2);
    expect(screen.getAllByTestId('cloud-folder-branch-repository')).toHaveLength(2);
    fireEvent.click(screen.getByTestId('cloud-folder-branch-confirm'));
    await waitFor(() => expect(bridge.confirmFolderBranches).toHaveBeenCalledTimes(2));
    expect(bridge.confirmFolderBranches).toHaveBeenLastCalledWith(
      expect.objectContaining({ generation: 10, coverageRevision: 'rev-2' }),
    );
  });

  test('the branch list offers no choice, only the checked-out branch each repository syncs from', async () => {
    const shown = safety([hold('branch-selection-required')]);
    installBridge(shown);
    renderPanel(shown);
    fireEvent.click(screen.getByTestId('cloud-folder-hold-action-choose-branches'));
    await screen.findByTestId('cloud-folder-branch-synced-from');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-branch-off-current')).toBeNull();
  });
});

describe('Git check remedies', () => {
  test('a persistent association is not hidden by a transient first cause', () => {
    const copy = holdCopy(
      hold('git-unverified', {
        cause: 'operation-in-progress',
        associations: JSON.stringify([
          { state: 'unverified', cause: 'operation-in-progress' },
          { state: 'unverified', cause: 'git-unavailable' },
        ]),
      }),
    );
    expect(copy.explanation).toContain('Install Git');
    expect(copy.explanation).not.toContain('resumes on its own');
    expect(
      holdCopy(hold('git-unverified', { cause: 'operation-in-progress' })).explanation,
    ).toContain('resumes on its own');
  });

  test.each([
    ['git-unavailable', 'Install Git'],
    ['limit-exceeded', '25,000 folders and 256 repositories'],
    ['unsafe-ownership', 'mark it safe in Git'],
    ['watch-limit', '512 watched directories and 512 polled paths'],
    ['watch-failed', 'restart the app'],
    ['metadata-malformed', 'repair the repository'],
    ['directory-unreadable', 'Check folder permissions'],
    ['unknown-failure', 'Check Git and folder permissions'],
  ])('%s gives a remedy rather than promising automatic recovery', (cause, remedy) => {
    const copy = holdCopy(hold('git-unverified', { cause }));
    expect(copy.explanation).toContain(remedy);
    expect(copy.explanation).not.toContain('resumes on its own');
    const transient = holdCopy(
      hold('git-unverified', { cause: 'operation-in-progress', path: '/repo/.git/index.lock' }),
    );
    expect(transient.explanation).toContain('resumes on its own');
    expect(transient.explanation).toContain('/repo/.git/index.lock');
  });
});

describe('independent hold causes', () => {
  test('a scan failure names its scan, bounded error and automatic recovery without claiming damaged custody', () => {
    const error = `EACCES\n${'x'.repeat(400)}`;
    const current = hold('state-repair-needed', {
      cause: 'classification-failed',
      scan: 'folder-observation',
      error,
    });
    renderPanel(safety([current]));
    expect(screen.getByText("This folder couldn't be scanned", { selector: 'span' })).toBeTruthy();
    expect(screen.getByText(/resumes once the scan succeeds/)).toBeTruthy();
    expect(screen.getByText('Scan: folder-observation')).toBeTruthy();
    expect(screen.queryByText(/saved sync state couldn't be read/)).toBeNull();
    expect(holdDetailLines(current)[1]).toHaveLength(247);
    expect(holdDetailLines(current)[1]).not.toContain('\n');
  });
  test('both causes and their own ages remain visible under one hold row', () => {
    const current = {
      ...hold('state-repair-needed', { cause: 'git-policy-unreadable' }),
      causes: [
        { since: EARLIER, detail: { cause: 'git-policy-unreadable' } },
        {
          since: LATER,
          detail: { cause: 'classification-failed', scan: 'folder-observation', error: 'EACCES' },
        },
      ],
    };
    renderPanel(safety([current]));
    expect(screen.getAllByTestId('cloud-folder-hold')).toHaveLength(1);
    expect(screen.getByText('Cause: git-policy-unreadable')).toBeTruthy();
    expect(screen.getByText('Scan: folder-observation')).toBeTruthy();
    const lines = holdDetailLines(current, NOW).join(' ');
    expect(lines).toContain('Nov 17');
    expect(lines).toContain('Nov 18');
  });
  test('a persistent Git cause leads and each repository keeps its matching remedy and ignore guide', () => {
    const current = hold('git-unverified', {
      cause: 'operation-in-progress',
      associations: JSON.stringify([
        {
          state: 'unverified',
          cause: 'operation-in-progress',
          coverageRoot: 'busy-repo',
          path: '/busy/.git/rebase-merge',
        },
        { state: 'unverified', cause: 'limit-exceeded', coverageRoot: 'large-repo', path: null },
      ]),
    });
    renderPanel(safety([current]));
    expect(holdCopy(current).explanation).toMatch(/^large-repo: This folder is too large/);
    expect(holdDetailLines(current).join(' ')).not.toContain('large-repo:');
    expect(holdCopy(current).explanation).toContain('.gitignore');
    expect(holdCopy(current).explanation).not.toContain('Turn back on');
    expect(holdDetailLines(current)[0]).toContain(
      'busy-repo: A Git operation is still in progress',
    );
    expect(
      screen.getByRole('link', { name: 'Ignore rules for folder sync' }).getAttribute('href'),
    ).toContain('#ignore-rules-and-limits');
  });
});

test('each Git repository guidance appears exactly once even when the detail text repeats', () => {
  const current = hold('git-unverified', {
    associations: JSON.stringify([
      { state: 'unverified', cause: 'limit-exceeded', coverageRoot: 'large-repo' },
      { state: 'unverified', cause: 'operation-in-progress', coverageRoot: 'busy-repo' },
    ]),
  });
  renderPanel(safety([current]));
  expect(screen.getAllByText(holdCopy(current).explanation)).toHaveLength(1);
  expect(screen.getAllByText(/busy-repo: A Git operation/)).toHaveLength(1);
});

test.each([
  ['missing', 'missing or damaged'],
  ['corrupt-hold-detail', 'missing or damaged'],
  ['corrupt-root-identity', 'missing or damaged'],
  ['unknown-hold', 'newer version'],
  ['identity-mismatch', 'different brain address'],
  ['binding-revoked', 'revoked'],
  ['replacement-conflict', 'change folder or stop syncing this one'],
  ['binding-not-current', 'just refused'],
])('repair cause %s has a specific explanation and a next step', (cause, expected) => {
  const copy = holdCopy(hold('state-repair-needed', { cause }));
  expect(copy.explanation).toContain(expected);
  expect(copy.explanation).not.toContain('Check the reported cause');
});

test('independent scan causes can show identical diagnostic lines without colliding React keys', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const detail = { cause: 'classification-failed', scan: 'folder-observation', error: 'EACCES' };
    const current = {
      ...hold('state-repair-needed', detail),
      causes: [
        { since: 1000, detail: { ...detail, source: 'local' } },
        { since: 2000, detail: { ...detail, source: 'remote' } },
      ],
    };
    renderPanel(safety([current]));
    expect(screen.getAllByText('Scan: folder-observation')).toHaveLength(2);
    expect(screen.getAllByText('Error: EACCES')).toHaveLength(2);
    expect(error).not.toHaveBeenCalled();
  } finally {
    error.mockRestore();
  }
});

test.each(['cloud-refresh', 'folder-observation', 'settled-plan'])(
  'scan guidance for %s does not assume a permissions fault',
  (scan) => {
    const current = hold('state-repair-needed', {
      cause: 'classification-failed',
      scan,
      error: 'unavailable',
    });
    expect(holdCopy(current).explanation).toContain('resumes once the scan succeeds');
    expect(holdCopy(current).explanation).not.toContain('permissions');
    expect(holdDetailLines(current)).toEqual([`Scan: ${scan}`, 'Error: unavailable']);
  },
);

test('the ignore guide is offered for a secondary Git cause', () => {
  const current = {
    ...hold('git-unverified', { cause: 'operation-in-progress' }),
    causes: [
      { since: 1, detail: { cause: 'operation-in-progress' } },
      { since: 2, detail: { cause: 'watch-limit' } },
    ],
  };
  expect(holdCopy(current).helpUrl).toBe(
    'https://openknowledge.com/docs/app/folder-sync#ignore-rules-and-limits',
  );
});

test('a newer-version repair leads the panel while the older custody repair remains explained', () => {
  const current = {
    ...hold('state-repair-needed', { cause: 'unreadable' }),
    causes: [
      { since: EARLIER, detail: { cause: 'unreadable' } },
      { since: LATER, detail: { cause: 'unsupported-version' } },
    ],
  };
  renderPanel(safety([current]));
  expect(screen.getByText('Update OpenKnowledge to keep syncing')).toBeTruthy();
  expect(screen.getByText(/Check disk space and folder permissions/)).toBeTruthy();
  const lines = holdDetailLines(current, NOW);
  expect(lines[0]).toContain('Nov 18');
  expect(lines[1]).toBe('Cause: unsupported-version');
  expect(lines.join(' ')).toContain('Nov 17');
});

test.each(['cloud-refresh', 'folder-observation', 'settled-plan'])(
  'the %s diagnostic links to the scan-stage guide',
  (scan) => {
    renderPanel(
      safety([
        hold('state-repair-needed', { cause: 'classification-failed', scan, error: 'unavailable' }),
      ]),
    );
    expect(
      screen.getByRole('link', { name: "This folder couldn't be scanned" }).getAttribute('href'),
    ).toBe('https://openknowledge.com/docs/app/folder-sync#this-folder-couldnt-be-scanned');
  },
);

test('a mixed update and scan pause names the linked scan guide rather than the lead update', () => {
  const detail = { cause: 'unsupported-version' };
  renderPanel(
    safety([
      {
        ...hold('state-repair-needed', detail),
        causes: [
          { since: 1000, detail },
          {
            since: 2000,
            detail: { cause: 'classification-failed', scan: 'cloud-refresh', error: 'unavailable' },
          },
        ],
      },
    ]),
  );
  expect(screen.getByText('Update OpenKnowledge to keep syncing')).toBeTruthy();
  expect(
    screen.getByRole('link', { name: "This folder couldn't be scanned" }).getAttribute('href'),
  ).toBe('https://openknowledge.com/docs/app/folder-sync#this-folder-couldnt-be-scanned');
});

test.each([
  { pending: 0, registration: true },
  { pending: 2, registration: false },
  { pending: undefined, registration: false },
])('registration checking copy is truthful with pending=$pending', ({ pending, registration }) => {
  const detail =
    pending === undefined
      ? { cause: 'batch-registration' }
      : { cause: 'batch-registration', pending, registrations: 1 };
  const shown = safety([hold('outcome-checking', detail)]);
  installBridge(shown);
  renderPanel(shown);
  if (registration) {
    expect(screen.queryByTestId('cloud-folder-hold')).toBeNull();
    const copy = holdCopy(hold('outcome-checking', detail));
    expect(copy.title).toBe('Waiting for the cloud to register changes');
    expect(copy.explanation).toContain("Its changes haven't been sent or applied");
    expect(copy.explanation).toContain('retries automatically');
  } else {
    const item = screen.getByTestId('cloud-folder-hold');
    expect(item.textContent).toContain('A change was sent to the cloud');
    expect(item.textContent).not.toContain("haven't been sent or applied");
  }
});

test('registration copy does not hide a separate sent-outcome cause', () => {
  const registration = { cause: 'batch-registration', pending: 0, registrations: 1 };
  const shown = safety([
    {
      ...hold('outcome-checking', registration),
      causes: [
        { since: 1000, detail: registration },
        { since: 1001, detail: { pending: 2 } },
      ],
    },
  ]);
  installBridge(shown);
  renderPanel(shown);
  const item = screen.getByTestId('cloud-folder-hold');
  expect(item.textContent).toContain('A change was sent to the cloud');
  expect(item.textContent).not.toContain("haven't been sent or applied");
});

const REVISION = 'c'.repeat(64);

const COUNTS: CloudFolderReviewCounts = {
  affected: 14,
  deleted: 12,
  byClass: { additions: 1, edits: 1, renames: 0, deletions: 12 },
  byLane: {
    document: { additions: 1, edits: 1, renames: 0, deletions: 12 },
    asset: { additions: 0, edits: 0, renames: 0, deletions: 0 },
  },
  relatedEdits: 0,
  outsideBinding: 0,
  operations: 14,
  stagedChoices: 0,
  localEffects: { restores: 0, replacements: 0, renames: 0, deletions: 0 },
};

function installReviewBridge() {
  const status: CloudFolderReviewStatusResult = {
    ok: true,
    status: safety([hold('bulk-review-required')]),
    review: {
      reviewId: 'review-1',
      revision: REVISION,
      sequence: 1,
      createdAtMs: 1,
      detectorVersion: 1,
      counts: COUNTS,
      zeroChange: false,
      dependenciesPending: false,
      keptPausedAtMs: null,
      stale: false,
    },
    freshness: { checked: true, stale: false, reasons: [] },
    settling: null,
    history: [],
  };
  const bridge = {
    folderReviewStatus: vi.fn(async () => status),
    folderReviewPage: vi.fn(async () => ({
      ok: true,
      status: status.status,
      review: status.review,
      page: {
        reviewId: 'review-1',
        revision: REVISION,
        sequence: 1,
        counts: COUNTS,
        totals: { operations: 0, stagedChoices: 0, localEffects: 0 },
        start: 0,
        entries: [],
        next: null,
        complete: true,
      },
    })),
  };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { cloud: bridge },
  });
  return bridge;
}

describe('the review entry on a held folder', () => {
  test.each(['bulk-review-required', 'batch-interrupted'])(
    'a %s hold offers Review changes, which opens the review for this binding',
    async (kind) => {
      const bridge = installReviewBridge();
      renderPanel(safety([hold(kind)]));
      await userEvent.click(screen.getByRole('button', { name: 'Review changes' }));
      await vi.dynamicImportSettled();
      expect(await screen.findByTestId('cloud-folder-review-dialog')).toBeTruthy();
      await waitFor(() =>
        expect(bridge.folderReviewStatus).toHaveBeenCalledWith({
          projectUrl: BRAIN_URL,
          bindingId: 'binding-1',
          generation: 7,
        }),
      );
    },
  );

  test('the hold summarises the review counts without the link updates a rename makes, and says when the review is out of date', () => {
    installReviewBridge();
    const review = {
      reviewId: 'review-1',
      revision: REVISION,
      sequence: 1,
      counts: { ...COUNTS, byClass: { ...COUNTS.byClass, edits: 3 }, relatedEdits: 2 },
      stale: true,
      zeroChange: false,
    };
    renderPanel(safety([hold('bulk-review-required')], { review }));
    const line = screen.getByTestId('cloud-folder-hold-review-summary');
    expect(line.textContent).toContain('12 deleted · 1 edited · 1 added');
    expect(line.textContent).toContain('out of date');
  });
});
