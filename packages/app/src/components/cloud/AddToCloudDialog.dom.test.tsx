import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type {
  CloudConvertAliasPreviewInput,
  CloudConvertAliasPreviewResult,
  CloudConvertPreview,
  CloudConvertStartInput,
  CloudConvertStartResult,
  CloudConvertStatus,
} from '@/lib/desktop-bridge-types';
import { AddToCloudDialog } from './AddToCloudDialog';

const OVERLONG_NAME = `notes/${'n'.repeat(256)}.txt`;

type ReadyPreview = Extract<CloudConvertPreview, { ok: true }>;

function readyPreview(overrides: Partial<ReadyPreview> = {}): ReadyPreview {
  return {
    ok: true,
    projectName: 'Team Notes',
    projectKind: 'folder',
    folder: '/Users/me/Team Notes',
    account: { email: 'me@example.com', origin: 'https://cloud.example' },
    workspaces: [
      {
        workspaceId: 'ws-acme',
        name: 'Acme',
        alias: 'acme',
        kind: 'team',
        canCreate: true,
        readOnly: false,
      },
      {
        workspaceId: 'ws-globex',
        name: 'Globex',
        alias: 'globex',
        kind: 'team',
        canCreate: false,
        readOnly: false,
      },
    ],
    moves: [
      { key: 'documents', count: 5 },
      { key: 'attachments', count: 2 },
      { key: 'comments', count: 3 },
      { key: 'history', count: 10 },
      { key: 'settings', count: 1 },
    ],
    staysLocal: [
      {
        kind: 'too-large-file',
        count: 1,
        examples: ['media/huge.zip'],
        folders: [{ folder: 'media', count: 1 }],
      },
      {
        kind: 'unstorable-name',
        count: 1,
        examples: [OVERLONG_NAME],
        folders: [{ folder: '', count: 1 }],
      },
      {
        kind: 'secret-file',
        count: 2,
        examples: ['.env', 'certs/server.key'],
        folders: [
          { folder: '', count: 1 },
          { folder: 'certs', count: 1 },
        ],
      },
      { kind: 'agent-conversations', count: 0, examples: [], folders: [] },
    ],
    blockers: [],
    waiting: [],
    privateCommentsFromOthers: 0,
    ...overrides,
  };
}

function runningStatus(overrides: Partial<CloudConvertStatus> = {}): CloudConvertStatus {
  return {
    attemptId: 'attempt-1',
    stage: 'preparing',
    progress: null,
    problem: null,
    planLimit: null,
    message: null,
    projectUrl: null,
    canStop: false,
    waiting: [],
    ...overrides,
  };
}

function makeBridge(
  options: {
    previews?: CloudConvertPreview[];
    status?: CloudConvertStatus | null;
    start?: CloudConvertStartResult;
    aliases?: CloudConvertAliasPreviewResult[];
  } = {},
) {
  const aliases = [...(options.aliases ?? [{ ok: true, alias: 'team-notes' }])];
  const previews = [...(options.previews ?? [readyPreview()])];
  let status = options.status ?? null;
  const cloud = {
    convertPreview: vi.fn(async (_input: { interactive: boolean }) => {
      const next = previews.length > 1 ? previews.shift() : previews[0];
      return next ?? readyPreview();
    }),
    convertAliasPreview: vi.fn(
      async (_input: CloudConvertAliasPreviewInput): Promise<CloudConvertAliasPreviewResult> => {
        const next = aliases.length > 1 ? aliases.shift() : aliases[0];
        return next ?? { ok: true, alias: 'team-notes' };
      },
    ),
    convertStart: vi.fn(
      async (_input: CloudConvertStartInput): Promise<CloudConvertStartResult> =>
        options.start ?? { ok: true, attemptId: 'attempt-1' },
    ),
    convertStatus: vi.fn(async () => status),
    convertStop: vi.fn(async () => {}),
    convertDismiss: vi.fn(async () => {}),
  };
  return {
    bridge: { cloud },
    cloud,
    setStatus(next: CloudConvertStatus | null) {
      status = next;
    },
  };
}

function renderDialog(bridge: ReturnType<typeof makeBridge>['bridge']) {
  const onOpenChange = vi.fn((_open: boolean) => {});
  const view = render(<AddToCloudDialog open onOpenChange={onOpenChange} bridge={bridge} />);
  return { ...view, onOpenChange };
}

async function waitForDestination() {
  await waitFor(() => {
    expect(screen.getByTestId('add-to-cloud-destination')).toBeTruthy();
  });
}

async function goToReview() {
  await waitForDestination();
  await waitFor(() => {
    expect(screen.getByTestId('add-to-cloud-url').textContent).not.toContain('Checking');
  });
  fireEvent.click(screen.getByTestId('add-to-cloud-review-button'));
  await waitFor(() => {
    expect(screen.getByTestId('add-to-cloud-review')).toBeTruthy();
  });
}

beforeEach(() => {
  cleanup();
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('AddToCloudDialog destination', () => {
  test('requires a project name', async () => {
    const { bridge } = makeBridge();
    renderDialog(bridge);
    await waitForDestination();
    const name = screen.getByTestId('add-to-cloud-name');
    fireEvent.change(name, { target: { value: '   ' } });
    expect(screen.getByTestId('add-to-cloud-name-error').textContent).toBe('Enter a brain name.');
    fireEvent.click(screen.getByTestId('add-to-cloud-review-button'));
    expect(screen.queryByTestId('add-to-cloud-review')).toBeNull();
  });

  test('blocks Review when the account cannot create projects anywhere', async () => {
    const { bridge } = makeBridge({
      previews: [
        readyPreview({
          workspaces: [
            {
              workspaceId: 'ws-globex',
              name: 'Globex',
              alias: 'globex',
              kind: 'team',
              canCreate: false,
              readOnly: false,
            },
          ],
        }),
      ],
    });
    renderDialog(bridge);
    await waitForDestination();
    expect(screen.getByTestId('add-to-cloud-no-creatable')).toBeTruthy();
    expect(screen.getByTestId('add-to-cloud-review-button').hasAttribute('disabled')).toBe(true);
  });
});

describe('AddToCloudDialog review', () => {
  test('a Git folder can sync on its checked-out branches without a confirmation tick, and they reach convertStart', async () => {
    const { bridge, cloud } = makeBridge({
      previews: [
        readyPreview({
          branches: {
            confirmable: true,
            blockers: [],
            repositories: [
              {
                coverageRoot: '',
                relation: 'root',
                layout: 'main',
                worktreeRoot: '/Users/me/Team Notes',
                head: { kind: 'branch', ref: 'refs/heads/notes', resolved: true },
                suggestedRef: 'refs/heads/notes',
                chosenRef: null,
                selectableRefs: ['refs/heads/notes'],
                omittedRefs: 0,
              },
            ],
          },
        }),
      ],
    });
    renderDialog(bridge);
    await goToReview();

    const section = screen.getByTestId('add-to-cloud-branches');
    const row = within(section).getByTestId('add-to-cloud-branch-repository');
    expect(row.textContent).toBe('This folder/Users/me/Team Notesnotes');
    expect(within(row).getByTestId('add-to-cloud-branch-name').textContent).toBe('notes');
    expect(within(row).getByTestId('add-to-cloud-branch-path').textContent).toBe(
      '/Users/me/Team Notes',
    );
    expect(within(section).queryByRole('combobox')).toBeNull();
    expect(within(section).queryByRole('checkbox')).toBeNull();
    const start = screen.getByTestId('add-to-cloud-start');
    expect(start.hasAttribute('disabled')).toBe(false);
    fireEvent.click(start);
    await waitFor(() => expect(cloud.convertStart).toHaveBeenCalledTimes(1));
    expect(cloud.convertStart).toHaveBeenCalledWith({
      workspaceId: 'ws-acme',
      name: 'Team Notes',
      alias: 'team-notes',
      audience: 'team',
      include: { history: true, comments: true, attachments: true, settings: true },
      branches: [{ coverageRoot: '', branchRef: 'refs/heads/notes' }],
    });
  });

  test('a folder with an unsupported submodule cannot start and explains why', async () => {
    const { bridge, cloud } = makeBridge({
      previews: [
        readyPreview({
          branches: {
            confirmable: false,
            repositories: [],
            blockers: [
              { kind: 'submodule', path: 'vendor/lib', containsRoot: false, state: 'initialized' },
            ],
          },
        }),
      ],
    });
    renderDialog(bridge);
    await goToReview();
    expect(screen.getByTestId('add-to-cloud-branch-blockers').textContent).toContain('vendor/lib');
    expect(screen.queryByTestId('add-to-cloud-branches-blocked')).toBeNull();
    const start = screen.getByTestId('add-to-cloud-start');
    expect(start.hasAttribute('disabled')).toBe(true);
    fireEvent.click(start);
    expect(cloud.convertStart).not.toHaveBeenCalled();
  });

  test('a plain folder has no branch step and starts without branches', async () => {
    const { bridge, cloud } = makeBridge({
      previews: [readyPreview({ branches: { confirmable: true, repositories: [], blockers: [] } })],
    });
    renderDialog(bridge);
    await goToReview();
    expect(screen.queryByTestId('add-to-cloud-branches')).toBeNull();
    fireEvent.click(screen.getByTestId('add-to-cloud-start'));
    await waitFor(() => expect(cloud.convertStart).toHaveBeenCalledTimes(1));
    expect(cloud.convertStart.mock.calls[0]?.[0]).not.toHaveProperty('branches');
  });

  test('a refused start shows an inline error and stays on review', async () => {
    const { bridge } = makeBridge({ start: { ok: false, reason: 'busy' } });
    renderDialog(bridge);
    await goToReview();
    fireEvent.click(screen.getByTestId('add-to-cloud-start'));
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-start-error').textContent).toContain(
        'busy with another setup',
      );
    });
    expect(screen.getByTestId('add-to-cloud-review')).toBeTruthy();
  });
});

describe('AddToCloudDialog progress', () => {
  test('reopening during a conversion polls status, renders stages, and stops after confirmation', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { bridge, cloud, setStatus } = makeBridge({ status: runningStatus() });
    const { onOpenChange } = renderDialog(bridge);

    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-stage-preparing').getAttribute('data-state')).toBe(
        'current',
      );
    });
    expect(cloud.convertPreview).not.toHaveBeenCalled();
    expect(screen.getByTestId('add-to-cloud-stage-connecting').getAttribute('data-state')).toBe(
      'pending',
    );
    expect(screen.queryByTestId('add-to-cloud-stop')).toBeNull();
    expect(screen.getByTestId('add-to-cloud-announcer').textContent).toBe('Preparing');

    setStatus(
      runningStatus({ stage: 'uploading', progress: { done: 3, total: 10 }, canStop: true }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-stage-uploading').getAttribute('data-state')).toBe(
        'current',
      );
    });
    expect(screen.getByTestId('add-to-cloud-stage-preparing').getAttribute('data-state')).toBe(
      'done',
    );
    expect(screen.getByTestId('add-to-cloud-stage-creating').getAttribute('data-state')).toBe(
      'done',
    );
    expect(screen.getByTestId('add-to-cloud-progress-counts').textContent).toContain('3 of 10');
    expect(screen.getByTestId('add-to-cloud-announcer').textContent).toBe('Uploading');

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByTestId('add-to-cloud-stop'));
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-stop-confirm').textContent).toContain(
        'removed from cloud before anyone can open it',
      );
    });
    expect(cloud.convertStop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('add-to-cloud-stop-confirm-button'));
    await waitFor(() => expect(cloud.convertStop).toHaveBeenCalledTimes(1));

    setStatus(runningStatus({ stage: 'stopped', canStop: false }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-stopped')).toBeTruthy();
    });
    expect(cloud.convertDismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('add-to-cloud-close'));
    expect(cloud.convertDismiss).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('a failed attempt names the problem; Try again returns to Destination without dismissing', async () => {
    const { bridge, cloud } = makeBridge({
      status: runningStatus({ stage: 'failed', problem: 'create-conflict' }),
    });
    const { onOpenChange } = renderDialog(bridge);
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-problem').textContent).toContain(
        'Another brain took this URL first',
      );
    });

    fireEvent.click(screen.getByTestId('add-to-cloud-retry'));
    await waitForDestination();
    expect(cloud.convertPreview).toHaveBeenCalledWith({ interactive: false });
    expect(cloud.convertDismiss).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('add-to-cloud-cancel'));
    expect(cloud.convertDismiss).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('an unexpected failure shows its details and mentions the closed cloud project only when one exists', async () => {
    const { bridge } = makeBridge({
      status: runningStatus({
        stage: 'failed',
        problem: 'unexpected',
        message: 'Local files have unresolved changes (unplaced paths: notes/a.md)',
        projectUrl: 'https://openknowledge.ai/p/acme/notes',
      }),
    });
    renderDialog(bridge);
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-problem-detail').textContent).toContain(
        'unplaced paths: notes/a.md',
      );
    });
    expect(screen.getByTestId('add-to-cloud-failed').textContent).toContain(
      'Nobody can open the cloud brain',
    );
  });

  test('a cloud outage names the cloud service and shows the failing request', async () => {
    const { bridge } = makeBridge({
      status: runningStatus({
        stage: 'failed',
        problem: 'cloud-unavailable',
        message: 'Checking your cloud account failed with HTTP 503 (request req-1)',
      }),
    });
    renderDialog(bridge);
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-problem').textContent).toContain('cloud service');
    });
    expect(screen.getByTestId('add-to-cloud-problem-detail').textContent).toContain(
      'HTTP 503 (request req-1)',
    );
  });

  test('a failure before any cloud project exists names no details and no closed project', async () => {
    const { bridge } = makeBridge({
      status: runningStatus({ stage: 'failed', problem: 'create-conflict', message: 'taken' }),
    });
    renderDialog(bridge);
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-failed')).toBeTruthy();
    });
    expect(screen.queryByTestId('add-to-cloud-problem-detail')).toBeNull();
    expect(screen.getByTestId('add-to-cloud-failed').textContent).not.toContain(
      'Nobody can open the cloud brain',
    );
  });

  test('a plan limit this build does not know is named as a limit of the plan', async () => {
    const { bridge } = makeBridge({
      status: runningStatus({
        stage: 'failed',
        problem: 'plan-limit',
        planLimit: { limit: 'storage', maximum: 100, billing: { access: 'none' } },
      }),
    });
    renderDialog(bridge);
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-problem').textContent).toBe(
        'This workspace has reached a limit of its plan. Ask a workspace owner to upgrade the plan.',
      );
    });
  });

  test('the ready state tells the user the app switches on its own', async () => {
    const { bridge, cloud } = makeBridge({ status: runningStatus({ stage: 'ready' }) });
    renderDialog(bridge);
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-ready').textContent).toContain(
        'switches to the cloud brain automatically',
      );
    });
    fireEvent.click(screen.getByTestId('add-to-cloud-close'));
    expect(cloud.convertDismiss).not.toHaveBeenCalled();
  });
});
