import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { type CloudConvertReadyPreview, CONVERT_STATUS_POLL_MS } from '@/lib/cloud-convert';
import { reportCloudConvertStatus, useCloudConvertRunning } from '@/lib/cloud-convert-running';
import type {
  CloudConvertAliasPreviewInput,
  CloudConvertAliasPreviewResult,
  CloudConvertPreview,
  CloudConvertStartInput,
  CloudConvertStartResult,
  CloudConvertStatus,
  CloudConvertWaiting,
  OkDesktopBridge,
} from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Button } from '../ui/base-button';
import { AddToCloudDialog } from './AddToCloudDialog';
import { pickerBridge, READY_PREVIEW } from './convert-destination.test-helper';

const BILLING_URL = 'https://cloud.example/~/workspaces/ws-acme/settings/billing';

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'okDesktop');
  setBrainOpenState(BRAIN_OPEN);
});

function movePickerBridge(workspaces: CloudConvertReadyPreview['workspaces']) {
  const { cloud } = pickerBridge(workspaces);
  return {
    cloud: {
      ...cloud,
      convertAliasPreview: vi.fn(
        async (_input: CloudConvertAliasPreviewInput): Promise<CloudConvertAliasPreviewResult> =>
          cloud.convertAliasPreview(),
      ),
      convertResume: vi.fn(async () => {}),
    },
  };
}

type PlanLimitBilling = NonNullable<CloudConvertStatus['planLimit']>['billing'];

function failedOnPlanLimit(
  billing: PlanLimitBilling = { access: 'manage', url: BILLING_URL },
): CloudConvertStatus {
  return {
    attemptId: 'attempt-1',
    stage: 'failed',
    progress: null,
    problem: 'plan-limit',
    planLimit: { limit: 'brainCount', maximum: 3, billing },
    message: 'This workspace has reached its plan limit (projects: 3).',
    projectUrl: null,
    canStop: false,
    canResume: false,
    waiting: [],
  };
}

test('a plan limit names the brain limit and opens Billing in the system browser for someone who can manage billing', async () => {
  const openExternal = vi.fn(async (_url: string) => {});
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { shell: { openExternal } },
  });
  const status = failedOnPlanLimit();
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(async () => READY_PREVIEW),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-1' })),
      convertStatus: vi.fn(async () => status),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => {}),
    },
  };
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  await waitFor(() => {
    expect(screen.getByTestId('add-to-cloud-problem').textContent).toBe(
      "This workspace has reached its plan limit of 3 brains. Upgrade the plan in the workspace's Billing settings.",
    );
  });
  expect(screen.queryByTestId('add-to-cloud-problem-detail')).toBeNull();

  const billing = screen.getByRole('link', { name: 'Open Billing' });
  expect(billing.getAttribute('href')).toBe(BILLING_URL);
  await userEvent.click(billing);
  expect(openExternal).toHaveBeenCalledWith(BILLING_URL);
});

function renderFailedOnPlanLimit(billing: PlanLimitBilling) {
  const status = failedOnPlanLimit(billing);
  const bridge = terminalBridge(async () => status);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
}

test('a plan limit tells someone who cannot manage billing to ask a workspace owner, without a Billing link', async () => {
  renderFailedOnPlanLimit({ access: 'none' });

  await waitFor(() => {
    expect(screen.getByTestId('add-to-cloud-problem').textContent).toBe(
      'This workspace has reached its plan limit of 3 brains. Ask a workspace owner to upgrade the plan.',
    );
  });
  expect(screen.queryByRole('link', { name: 'Open Billing' })).toBeNull();
});

test('a plan limit does not tell an owner to ask an owner when the billing check failed', async () => {
  renderFailedOnPlanLimit({ access: 'unknown' });

  await waitFor(() => {
    expect(screen.getByTestId('add-to-cloud-problem').textContent).toBe(
      'This workspace has reached its plan limit of 3 brains. A workspace owner can upgrade the plan from the workspace Billing settings.',
    );
  });
  expect(screen.queryByRole('link', { name: 'Open Billing' })).toBeNull();
});

const MOVED_BRAIN_URL = 'https://cloud.example/brains/22222222-2222-4222-8222-222222222222';

const CLOSING_GIVES_UP_TRY_AGAIN =
  "If you close this, you can't try again from here. To start over, delete the cloud brain in this app, then open the folder and move it again.";

test('a moved brain whose cloud window could not open keeps its address and opens it to finish setup instead of asking to sign in again', async () => {
  let status: CloudConvertStatus = {
    attemptId: 'attempt-1',
    stage: 'needs-attention',
    progress: null,
    problem: 'cloud-open-failed',
    planLimit: null,
    message: 'The cloud did not answer.',
    projectUrl: MOVED_BRAIN_URL,
    canStop: false,
    canResume: true,
    waiting: [],
  };
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(async () => READY_PREVIEW),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-1' })),
      convertStatus: vi.fn(async () => status),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => {
        status = { ...status, stage: 'connecting', problem: null, message: null, canResume: false };
      }),
    },
  };
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  await waitFor(() => {
    expect(screen.getByTestId('add-to-cloud-problem').textContent).toBe(
      "The cloud brain is ready, but its window couldn't open. Open it to finish setup.",
    );
  });
  expect(screen.getByTestId('add-to-cloud-problem-detail').textContent).toBe(
    'Details: The cloud did not answer.',
  );
  expect(screen.getByTestId('add-to-cloud-project-url').textContent).toBe(
    `Cloud brain address: ${MOVED_BRAIN_URL}`,
  );
  const address = screen.getByText(MOVED_BRAIN_URL);
  expect(address.tagName).toBe('BDI');
  expect(address.getAttribute('dir')).toBe('ltr');
  expect(screen.queryByText(/sign-in expired/)).toBeNull();
  expect(screen.queryByText('Nobody can open the cloud brain until setup finishes.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(screen.queryByText(CLOSING_GIVES_UP_TRY_AGAIN)).toBeNull();

  await userEvent.click(screen.getByRole('button', { name: 'Open cloud brain' }));
  expect(bridge.cloud.convertResume).toHaveBeenCalledTimes(1);
  await waitFor(() => {
    expect(screen.getByTestId('add-to-cloud-stage-connecting').getAttribute('data-state')).toBe(
      'current',
    );
  });
  expect(bridge.cloud.convertPreview).not.toHaveBeenCalled();
  expect(bridge.cloud.convertDismiss).not.toHaveBeenCalled();
});

test('an Open cloud brain that fails says so, keeps focus on the button and works when tried again', async () => {
  let status: CloudConvertStatus = {
    attemptId: 'attempt-1',
    stage: 'needs-attention',
    progress: null,
    problem: 'cloud-open-failed',
    planLimit: null,
    message: null,
    projectUrl: MOVED_BRAIN_URL,
    canStop: false,
    canResume: true,
    waiting: [],
  };
  const failedHandoff = Promise.withResolvers<void>();
  const handoff = Promise.withResolvers<void>();
  let calls = 0;
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(async () => READY_PREVIEW),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-1' })),
      convertStatus: vi.fn(async () => status),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => {
        calls += 1;
        if (calls === 1) return failedHandoff.promise;
        await handoff.promise;
        status = { ...status, stage: 'connecting', problem: null, canResume: false };
      }),
    },
  };
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  const open = await screen.findByRole('button', { name: 'Open cloud brain' });
  await userEvent.click(open);
  await waitFor(() => expect(open.getAttribute('aria-busy')).toBe('true'));
  expect(document.activeElement).toBe(open);
  expect(open.getAttribute('aria-disabled')).toBe('true');

  act(() => failedHandoff.reject(new Error('The window did not answer.')));
  const alert = await screen.findByTestId('add-to-cloud-resume-error');
  expect(alert.textContent).toBe("Couldn't open the cloud brain. Try again.");
  expect(open.getAttribute('aria-describedby')).toBe(alert.id);
  expect(open.getAttribute('aria-disabled')).not.toBe('true');
  expect(document.activeElement).toBe(open);

  await userEvent.click(open);
  await waitFor(() => expect(open.getAttribute('aria-disabled')).toBe('true'));
  expect(screen.queryByTestId('add-to-cloud-resume-error')).toBeNull();
  expect(bridge.cloud.convertResume).toHaveBeenCalledTimes(2);

  act(() => handoff.resolve());
  await waitFor(() => {
    expect(screen.getByTestId('add-to-cloud-stage-connecting').getAttribute('data-state')).toBe(
      'current',
    );
  });
  expect(bridge.cloud.convertDismiss).not.toHaveBeenCalled();
});

test('a moved brain whose folder could not connect offers Try again, which retries the kept handoff instead of starting a new move', async () => {
  let status: CloudConvertStatus = {
    attemptId: 'attempt-1',
    stage: 'needs-attention',
    progress: null,
    problem: 'unexpected',
    planLimit: null,
    message: 'The cloud brain is ready, but the folder could not start syncing (error).',
    projectUrl: MOVED_BRAIN_URL,
    canStop: false,
    canResume: true,
    waiting: [],
  };
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(async () => READY_PREVIEW),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-2' })),
      convertStatus: vi.fn(async () => status),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error('The main process did not answer.'))
        .mockImplementation(async () => {
          status = { ...status, stage: 'connecting', problem: null, canResume: false };
        }),
    },
  };
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  const tryAgain = await screen.findByRole('button', { name: 'Try again' });
  expect(screen.queryByRole('button', { name: 'Open cloud brain' })).toBeNull();
  expect(screen.getByText(CLOSING_GIVES_UP_TRY_AGAIN)).not.toBeNull();

  await userEvent.click(tryAgain);
  const alert = await screen.findByTestId('add-to-cloud-resume-error');
  expect(alert.textContent).toBe(
    'Something went wrong while moving this brain to the cloud. Try again.',
  );

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => {
    expect(screen.getByTestId('add-to-cloud-stage-connecting').getAttribute('data-state')).toBe(
      'current',
    );
  });
  expect(screen.queryByText(CLOSING_GIVES_UP_TRY_AGAIN)).toBeNull();
  expect(bridge.cloud.convertResume).toHaveBeenCalledTimes(2);
  expect(bridge.cloud.convertStart).not.toHaveBeenCalled();
  expect(bridge.cloud.convertPreview).not.toHaveBeenCalled();
  expect(bridge.cloud.convertDismiss).not.toHaveBeenCalled();
  expect(screen.queryByTestId('add-to-cloud-name')).toBeNull();
});

function terminalBridge(convertStatus: () => Promise<CloudConvertStatus | null>) {
  return {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(async () => READY_PREVIEW),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-2' })),
      convertStatus: vi.fn(convertStatus),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => {}),
    },
  };
}

test('Try again after a failure keeps the new setup when the opening status read answers late', async () => {
  const failed: CloudConvertStatus = {
    attemptId: 'attempt-1',
    stage: 'failed',
    progress: null,
    problem: 'unexpected',
    planLimit: null,
    message: 'Another import attempt is in progress.',
    projectUrl: MOVED_BRAIN_URL,
    canStop: false,
    canResume: false,
    waiting: [],
  };
  const openingRead = Promise.withResolvers<CloudConvertStatus | null>();
  const bridge = terminalBridge(() => openingRead.promise);
  renderWithI18n(
    <AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} runFound={failed} />,
  );

  await screen.findByTestId('add-to-cloud-failed');
  await waitFor(() => expect(bridge.cloud.convertStatus).toHaveBeenCalledTimes(1));
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByTestId('add-to-cloud-name');

  await act(async () => {
    openingRead.resolve(failed);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });

  expect(screen.getByTestId('add-to-cloud-name')).toBeTruthy();
  expect(screen.queryByTestId('add-to-cloud-failed')).toBeNull();
});

test('reopening after a sign-in was abandoned asks for nothing the last opening asked for', async () => {
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(
        async ({ interactive }: { interactive: boolean }): Promise<CloudConvertPreview> =>
          interactive
            ? new Promise<CloudConvertPreview>(() => {})
            : { ok: false, reason: 'sign-in-required' },
      ),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-1' })),
      convertStatus: vi.fn(async () => null),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => {}),
    },
  };
  const view = renderWithI18n(
    <AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} signInOnOpen={false} />,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
  await waitFor(() =>
    expect(bridge.cloud.convertPreview).toHaveBeenCalledWith({ interactive: true }),
  );

  view.rerender(
    <AddToCloudDialog open={false} onOpenChange={() => {}} bridge={bridge} signInOnOpen={false} />,
  );
  view.rerender(
    <AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} signInOnOpen={false} />,
  );

  await screen.findByRole('button', { name: 'Sign in' });
  expect(
    bridge.cloud.convertPreview.mock.calls.filter(([input]) => input.interactive),
  ).toHaveLength(1);
});

function signInBridge() {
  const convertPreview = vi.fn(
    async (_input: { interactive: boolean }): Promise<CloudConvertPreview> => READY_PREVIEW,
  );
  convertPreview.mockResolvedValueOnce({ ok: false, reason: 'sign-in-required' });
  return {
    convertPreview,
    bridge: {
      cloud: {
        convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
        convertPreview,
        convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-1' })),
        convertStatus: vi.fn(async () => null),
        convertStop: vi.fn(async () => {}),
        convertDismiss: vi.fn(async () => {}),
        convertResume: vi.fn(async () => {}),
      },
    },
  };
}

test('signs in right away when the preview needs it and continues with the signed-in account', async () => {
  const { bridge, convertPreview } = signInBridge();
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await screen.findByTestId('add-to-cloud-destination');
  expect(convertPreview.mock.calls).toEqual([[{ interactive: false }], [{ interactive: true }]]);
  expect(screen.queryByTestId('add-to-cloud-sign-in')).toBeNull();
  expect((screen.getByTestId('add-to-cloud-name') as HTMLInputElement).value).toBe('Team Notes');
});

test('offers sign-in instead when opened again after a sign-in, and continues once pressed', async () => {
  const { bridge, convertPreview } = signInBridge();
  renderWithI18n(
    <AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} signInOnOpen={false} />,
  );
  const signIn = await screen.findByTestId('add-to-cloud-sign-in');
  expect(screen.queryByTestId('add-to-cloud-destination')).toBeNull();
  expect(convertPreview.mock.calls).toEqual([[{ interactive: false }]]);

  await userEvent.click(signIn);
  await screen.findByTestId('add-to-cloud-destination');
  expect(convertPreview).toHaveBeenLastCalledWith({ interactive: true });
  expect((screen.getByTestId('add-to-cloud-name') as HTMLInputElement).value).toBe('Team Notes');
});

async function urlReady() {
  await waitFor(() =>
    expect(screen.getByTestId('add-to-cloud-url').textContent).toBe(
      'URL: cloud.example/acme/team-notes',
    ),
  );
}

async function openMoveReview(attachmentCount: number, readOnlyPages: string[]) {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  bridge.cloud.convertPreview.mockResolvedValue({
    ...READY_PREVIEW,
    moves: [
      { key: 'documents', count: 0 },
      { key: 'read-only-pages', count: readOnlyPages.length, examples: readOnlyPages },
      { key: 'attachments', count: attachmentCount },
      { key: 'comments', count: 0 },
      { key: 'history', count: 0 },
      { key: 'settings', count: 0 },
    ],
  });
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await urlReady();
  await userEvent.click(await screen.findByRole('button', { name: 'Review' }));
  return {
    moves: within(await screen.findByRole('region', { name: 'Moves to the cloud' })),
    convertStart: bridge.cloud.convertStart,
  };
}

test.each([
  { scenario: 'Documents is the only row', attachments: 0, readOnlyPages: [], rows: ['Documents'] },
  {
    scenario: 'optional categories are listed',
    attachments: 3,
    readOnlyPages: ['large-page.md'],
    rows: ['Documents', 'Pages too large to edit in cloud', 'Attachments'],
  },
])(
  'the move review lists what moves without anything to check or clear when $scenario',
  async ({ attachments, readOnlyPages, rows }) => {
    const { moves } = await openMoveReview(attachments, readOnlyPages);
    const items = moves.getAllByRole('listitem');
    expect(items.map((item) => item.textContent?.split(/\d/u)[0])).toEqual(rows);
    expect(moves.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Stays on this computer' })).toBeNull();
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      "Check what moves to the Acme workspace. Its folder keeps syncing, and turning off folder sync later won't make it a local brain again.",
    );
  },
);

test('an ignored-documents row opens to its files grouped by folder with whole-folder counts and how many more there are', async () => {
  const shown = [
    ...Array.from({ length: 6 }, (_, index) => `archive/note-${index}.md`),
    ...Array.from({ length: 6 }, (_, index) => `node_modules/pkg-${index}/README.md`),
  ];
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  bridge.cloud.convertPreview.mockResolvedValue({
    ...READY_PREVIEW,
    moves: [{ key: 'documents', count: 2 }],
    staysLocal: [
      {
        kind: 'ignored-document',
        count: 1250,
        examples: shown,
        folders: [
          { folder: 'archive', count: 40 },
          { folder: 'node_modules', count: 1210 },
        ],
      },
    ],
  });
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await urlReady();
  await userEvent.click(await screen.findByRole('button', { name: 'Review' }));

  const toggle = await screen.findByTestId('add-to-cloud-stays-ignored-document-toggle');
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByTestId('add-to-cloud-stays-ignored-document-files')).toBeNull();
  await userEvent.click(toggle);

  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const files = await screen.findByRole('region', {
    name: 'Ignored documents, such as those listed in .gitignore',
  });
  expect(files.textContent).toContain('archive40');
  expect(files.textContent).toContain('node_modules1,210');
  expect(files.textContent).toContain('pkg-0/README.md');
  expect(files.textContent).not.toContain('node_modules/pkg-0');
  expect(
    within(within(files).getByRole('list', { name: 'node_modules' })).getAllByRole('listitem'),
  ).toHaveLength(6);
  expect(files.textContent?.endsWith('and 1,238 more')).toBe(true);
  await userEvent.click(toggle);
  await waitFor(() =>
    expect(screen.queryByTestId('add-to-cloud-stays-ignored-document-files')).toBeNull(),
  );
});

test('the move review explains who can see a private comment when authorship is uncertain', async () => {
  const { bridge } = destinationBridge({ preview: { privateCommentsFromOthers: 1 } });
  renderDialog(bridge);
  await goToReview();

  const comments = within(screen.getByTestId('add-to-cloud-move-comments'));
  expect(comments.getByText('3')).toBeVisible();
  const note = comments.getByTestId('add-to-cloud-comments-about');
  expect(note).toBeVisible();
  expect(note.textContent).toBe(
    "OpenKnowledge couldn't confirm you wrote 1 private comment. Only you will see it in the cloud.",
  );
});

test('the move review lists comments without a note when none are private to other people', async () => {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  bridge.cloud.convertPreview.mockResolvedValue({
    ...READY_PREVIEW,
    moves: [{ key: 'comments', count: 2 }],
  });
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await userEvent.click(await screen.findByTestId('add-to-cloud-review-button'));

  const row = await screen.findByTestId('add-to-cloud-move-comments');
  expect(row.textContent).toBe('Comments2');
  expect(within(row).queryByTestId('add-to-cloud-comments-about')).toBeNull();
  expect(within(row).queryByRole('checkbox')).toBeNull();
});

const READ_ONLY_NOTE = 'This workspace is read-only until a workspace owner subscribes.';

function runOnPlatform(platform: OkDesktopBridge['platform']) {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { platform },
  });
}

test('with one workspace and no picker, the description names it and the folder keeps syncing', async () => {
  runOnPlatform('darwin');
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  await waitFor(() =>
    expect(screen.getByText(/It will appear in the/).textContent).toBe(
      'It will appear in the Acme workspace instead of under This Mac. Its folder stays where it is and syncs both ways.',
    ),
  );
  const description = screen.getByText(/It will appear in the/);
  expect(within(description).getByText('Acme')).toHaveClass('font-medium');
  expect(screen.queryByTestId('add-to-cloud-workspaces')).toBeNull();
});

test('with several workspaces the picker lists every one and the description names none', async () => {
  runOnPlatform('darwin');
  const bridge = movePickerBridge(REVIEW_PREVIEW.workspaces);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  expect(
    await screen.findByText(
      'It will appear in the workspace instead of under This Mac. Its folder stays where it is and syncs both ways.',
    ),
  ).toBeVisible();
  expect(screen.getByTestId('add-to-cloud-workspaces').textContent).toBe('Acme');
  expect(screen.queryByTestId('add-to-cloud-alias')).toBeNull();
  expect(screen.queryByTestId('add-to-cloud-account')).toBeNull();
  const globex = await workspaceChoice('ws-globex');
  expect(globex).toHaveAttribute('aria-disabled', 'true');
  expect(noteOf(globex)).toBe(
    "You can't create brains in this workspace. Ask one of its admins for access.",
  );
});

test('the URL comes from the cloud and follows the brain name', async () => {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  bridge.cloud.convertAliasPreview.mockImplementation(async (input: { name: string }) => ({
    ok: true as const,
    alias: input.name === 'Roadmap' ? 'roadmap-2' : 'team-notes',
  }));
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  await urlReady();
  expect(bridge.cloud.convertAliasPreview).toHaveBeenLastCalledWith({
    workspaceId: 'ws-acme',
    name: 'Team Notes',
  });
  const name = screen.getByRole('textbox', { name: 'Brain name' });
  await userEvent.clear(name);
  await userEvent.type(name, 'Roadmap');
  await waitFor(() =>
    expect(screen.getByTestId('add-to-cloud-url').textContent).toBe(
      'URL: cloud.example/acme/roadmap-2',
    ),
  );
});

test('Review waits while the URL is unchecked or failed, and Try again recovers', async () => {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  const first = Promise.withResolvers<{ ok: false; reason: 'failed' }>();
  bridge.cloud.convertAliasPreview
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({ ok: true as const, alias: 'team-notes' });
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  const review = await screen.findByRole('button', { name: 'Review' });
  await waitFor(() => expect(bridge.cloud.convertAliasPreview).toHaveBeenCalledTimes(1));
  await userEvent.click(review);
  expect(review).toHaveAttribute('aria-busy', 'true');
  await act(async () => first.resolve({ ok: false, reason: 'failed' }));
  await waitFor(() =>
    expect(screen.getByTestId('add-to-cloud-url').textContent).toContain("Couldn't check the URL."),
  );
  expect(screen.queryByTestId('add-to-cloud-review')).toBeNull();

  await userEvent.click(within(screen.getByTestId('add-to-cloud-url')).getByText('Try again'));
  await urlReady();
  await userEvent.click(review);
  await screen.findByTestId('add-to-cloud-review');
  expect(screen.getByRole('button', { name: 'Move to cloud' })).toBeEnabled();
});

test('a URL check that asks to sign in again stops checking once the brain is checked again, and Try again recovers', async () => {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  bridge.cloud.convertAliasPreview
    .mockResolvedValueOnce({ ok: false as const, reason: 'sign-in-required' as const })
    .mockResolvedValue({ ok: true as const, alias: 'team-notes' });
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  await waitFor(() => expect(bridge.cloud.convertPreview).toHaveBeenCalledTimes(2));
  expect(bridge.cloud.convertPreview).toHaveBeenLastCalledWith({ interactive: false });
  await waitFor(() =>
    expect(screen.getByTestId('add-to-cloud-url').textContent).toContain("Couldn't check the URL."),
  );

  await userEvent.click(within(screen.getByTestId('add-to-cloud-url')).getByText('Try again'));
  await urlReady();
  await userEvent.click(screen.getByRole('button', { name: 'Review' }));
  await screen.findByTestId('add-to-cloud-review');
});

async function workspaceChoice(workspaceId: string): Promise<HTMLElement> {
  const trigger = await screen.findByTestId('add-to-cloud-workspaces');
  if (trigger.getAttribute('aria-expanded') !== 'true') await userEvent.click(trigger);
  return screen.findByTestId(`add-to-cloud-workspace-${workspaceId}`);
}

test('a team workspace asks who has access and a personal one does not', async () => {
  const bridge = movePickerBridge([
    {
      workspaceId: 'ws-acme',
      name: 'Acme',
      alias: 'acme',
      kind: 'team',
      canCreate: true,
      readOnly: false,
    },
    {
      workspaceId: 'ws-me',
      name: 'Personal',
      alias: 'me',
      kind: 'personal',
      canCreate: true,
      readOnly: false,
    },
  ]);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  expect((await screen.findByRole('combobox', { name: 'Who has access' })).textContent).toBe(
    'Everyone in Acme',
  );
  await userEvent.click(await workspaceChoice('ws-me'));
  await waitFor(() =>
    expect(screen.queryByRole('combobox', { name: 'Who has access' })).toBeNull(),
  );
  await waitFor(() =>
    expect(screen.getByTestId('add-to-cloud-url').textContent).toBe(
      'URL: cloud.example/me/team-notes',
    ),
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Review' }));
  await screen.findByTestId('add-to-cloud-review');
  expect(screen.queryByText('Access and agents')).toBeNull();
  await userEvent.click(await screen.findByRole('button', { name: 'Move to cloud' }));
  await waitFor(() => expect(bridge.cloud.convertStart).toHaveBeenCalledTimes(1));
  expect(bridge.cloud.convertStart).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceId: 'ws-me', audience: 'restricted' }),
  );
});

test('a pending address is reused only with the original access', async () => {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  bridge.cloud.convertPreview.mockResolvedValue({
    ...READY_PREVIEW,
    pendingCreations: [
      { workspaceId: 'ws-acme', name: 'Team Notes', alias: 'team-notes-7', audience: 'team' },
    ],
  });
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await waitFor(() =>
    expect(screen.getByTestId('add-to-cloud-url').textContent).toBe(
      'URL: cloud.example/acme/team-notes-7',
    ),
  );
  expect(bridge.cloud.convertAliasPreview).not.toHaveBeenCalled();

  await userEvent.click(await screen.findByRole('combobox', { name: 'Who has access' }));
  await userEvent.click(await screen.findByRole('option', { name: 'Only people added' }));
  await urlReady();
  await userEvent.click(screen.getByRole('button', { name: 'Review' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Move to cloud' }));
  await waitFor(() =>
    expect(bridge.cloud.convertStart).toHaveBeenCalledWith(
      expect.objectContaining({ alias: 'team-notes', audience: 'restricted' }),
    ),
  );
});

test('the review sends the chosen access without naming whose edits are whose', async () => {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  bridge.cloud.convertPreview.mockResolvedValue({
    ...READY_PREVIEW,
    moves: [{ key: 'history', count: 3 }],
  });
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  await userEvent.click(await screen.findByRole('combobox', { name: 'Who has access' }));
  await userEvent.click(await screen.findByRole('option', { name: 'Only people added' }));
  await urlReady();
  await userEvent.click(screen.getByRole('button', { name: 'Review' }));

  expect(await screen.findByTestId('add-to-cloud-move-history')).toBeVisible();
  expect(screen.getByTestId('add-to-cloud-review').textContent).not.toMatch(
    /me@example\.com|Imported contributor/u,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Move to cloud' }));
  await waitFor(() => expect(bridge.cloud.convertStart).toHaveBeenCalledTimes(1));
  expect(bridge.cloud.convertStart).toHaveBeenCalledWith(
    expect.objectContaining({
      workspaceId: 'ws-acme',
      alias: 'team-notes',
      audience: 'restricted',
    }),
  );
});

test('a read-only workspace in the picker says it is read-only instead of sending people to its admins', async () => {
  const bridge = movePickerBridge([
    {
      workspaceId: 'ws-acme',
      name: 'Acme',
      alias: 'acme',
      kind: 'team',
      canCreate: false,
      readOnly: true,
    },
  ]);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  const choice = await workspaceChoice('ws-acme');
  const noteId = choice.getAttribute('aria-describedby');
  expect(noteId).not.toBeNull();
  expect(document.getElementById(noteId ?? '')?.textContent).toBe(READ_ONLY_NOTE);
  expect(screen.queryByText(/Ask one of its admins/)).toBeNull();
  expect(screen.queryByTestId('add-to-cloud-no-creatable')).toBeNull();
});

test.for(['alone', 'with a workspace closed by role'])(
  'an unfamiliar workspace %s calls for an update to check brain creation',
  async (scenario) => {
    runOnPlatform('darwin');
    const bridge = movePickerBridge([
      {
        workspaceId: 'ws-acme',
        name: 'Acme',
        alias: 'acme',
        kind: null,
        canCreate: false,
        readOnly: false,
      },
      ...(scenario === 'alone'
        ? []
        : REVIEW_PREVIEW.workspaces.filter((workspace) => !workspace.canCreate)),
    ]);
    renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

    const review = await screen.findByRole('button', { name: 'Review' });
    const guidance = 'Update OpenKnowledge to see where you can create a brain.';
    expect(await screen.findByText(guidance)).toBeVisible();
    expect(review).toBeDisabled();
    expect(review).toHaveAccessibleDescription(guidance);
    expect(screen.getByTestId('add-to-cloud-workspaces')).toHaveAccessibleDescription(guidance);
    const choice = await workspaceChoice('ws-acme');
    expect(noteOf(choice)).toBe(guidance);
    expect(screen.queryByText(/Ask a workspace admin/)).toBeNull();
    if (scenario !== 'alone')
      expect(noteOf(screen.getByTestId('add-to-cloud-workspace-ws-globex'))).toContain(
        'Ask one of its admins',
      );
  },
);

test('a workspace closed by role still sends people to its admins beside a read-only one', async () => {
  const bridge = movePickerBridge([
    {
      workspaceId: 'ws-acme',
      name: 'Acme',
      alias: 'acme',
      kind: 'team',
      canCreate: false,
      readOnly: true,
    },
    {
      workspaceId: 'ws-globex',
      name: 'Globex',
      alias: 'globex',
      kind: 'team',
      canCreate: false,
      readOnly: false,
    },
  ]);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  const choice = await workspaceChoice('ws-globex');
  expect(document.getElementById(choice.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
    "You can't create brains in this workspace. Ask one of its admins for access.",
  );
  expect(screen.getByTestId('add-to-cloud-no-creatable').textContent).toBe(
    "You can't create brains in any of your workspaces. Ask a workspace admin for access.",
  );
});

const AT_LIMIT = {
  workspaceId: 'ws-acme',
  name: 'Acme',
  alias: 'acme',
  kind: 'team',
  canCreate: false,
  readOnly: false,
} as const;

function noteOf(choice: HTMLElement) {
  return document.getElementById(choice.getAttribute('aria-describedby') ?? '')?.textContent;
}

test("a workspace at its plan's brain limit says so and gives an owner the upgrade remedy, not the admins", async () => {
  const bridge = movePickerBridge([
    {
      ...AT_LIMIT,
      brainLimit: {
        billing: {
          access: 'manage',
          url: 'https://cloud.example/~/workspaces/ws-acme/settings/billing',
        },
      },
    },
  ]);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  const choice = await workspaceChoice('ws-acme');
  expect(choice.matches(':disabled, [aria-disabled="true"], [data-disabled]')).toBe(true);
  expect(noteOf(choice)).toBe(
    "This workspace has reached its plan's brain limit. Upgrade the plan in the workspace's Billing settings.",
  );
  expect(screen.getByTestId('add-to-cloud-no-creatable').textContent).toBe(
    "Every workspace you can create brains in has reached its plan's brain limit.",
  );
  expect(screen.queryByText(/admin/)).toBeNull();
});

test('a member at the brain limit is told to ask a workspace owner to upgrade', async () => {
  const bridge = movePickerBridge([{ ...AT_LIMIT, brainLimit: { billing: { access: 'none' } } }]);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  const choice = await workspaceChoice('ws-acme');
  expect(noteOf(choice)).toBe(
    "This workspace has reached its plan's brain limit. Ask a workspace owner to upgrade the plan.",
  );
  expect(screen.queryByText(/admin/)).toBeNull();
});

test('a workspace at the brain limit beside one closed by role leaves each to its own note', async () => {
  const bridge = movePickerBridge([
    { ...AT_LIMIT, brainLimit: { billing: { access: 'none' } } },
    {
      workspaceId: 'ws-globex',
      name: 'Globex',
      alias: 'globex',
      kind: 'team',
      canCreate: false,
      readOnly: false,
    },
  ]);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  expect(noteOf(await workspaceChoice('ws-acme'))).toBe(
    "This workspace has reached its plan's brain limit. Ask a workspace owner to upgrade the plan.",
  );
  expect(noteOf(screen.getByTestId('add-to-cloud-workspace-ws-globex'))).toBe(
    "You can't create brains in this workspace. Ask one of its admins for access.",
  );
  expect(screen.queryByTestId('add-to-cloud-no-creatable')).toBeNull();
});

const CHECKING: BrainOpenState = { phase: 'checking', done: 1, total: 4 };
const FAILED_OPEN: BrainOpenState = {
  phase: 'failed',
  failures: [{ file: 'welcome.md', mismatch: 'stored-copy' }],
  failureCount: 1,
};
const STILL_OPENING = 'This brain is still opening. You can move it to the cloud once it finishes.';
const FAILED_TO_OPEN = "This brain couldn't finish opening, so it can't move to the cloud.";
const UNAVAILABLE = "Couldn't check this brain right now. Try again.";

function heldByOpenBridge() {
  const convertPreview = vi.fn(
    async (): Promise<CloudConvertPreview> => ({ ok: false, reason: 'held-by-open' }),
  );
  return {
    convertPreview,
    bridge: {
      cloud: { ...terminalBridge(async () => null).cloud, convertPreview },
    },
  };
}

test('a preview held by a first open that is still checking says the brain is still opening, then asks again once it opens', async () => {
  setBrainOpenState(CHECKING);
  const { bridge, convertPreview } = heldByOpenBridge();
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  expect(await screen.findByText(STILL_OPENING)).toBeTruthy();
  expect(screen.queryByTestId('add-to-cloud-preview-retry')).toBeNull();

  convertPreview.mockResolvedValue(READY_PREVIEW);
  act(() => setBrainOpenState(BRAIN_OPEN));
  await waitFor(() => {
    expect(screen.queryByTestId('add-to-cloud-preview-state')).toBeNull();
  });
  expect(convertPreview).toHaveBeenCalledTimes(2);
});

test('a held-by-open answer that arrives after the brain opens gives way to a fresh preview', async () => {
  setBrainOpenState(CHECKING);
  const { bridge, convertPreview } = heldByOpenBridge();
  const held = Promise.withResolvers<CloudConvertPreview>();
  convertPreview.mockImplementationOnce(() => held.promise);
  convertPreview.mockResolvedValue(READY_PREVIEW);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await waitFor(() => {
    expect(convertPreview).toHaveBeenCalledTimes(1);
  });

  act(() => setBrainOpenState(BRAIN_OPEN));
  await act(async () => held.resolve({ ok: false, reason: 'held-by-open' }));
  await waitFor(() => {
    expect(screen.queryByTestId('add-to-cloud-preview-state')).toBeNull();
  });
  expect(screen.queryByText(UNAVAILABLE)).toBeNull();
});

test('a sign-in that is still running when the brain opens is not started again', async () => {
  setBrainOpenState(CHECKING);
  const { bridge, convertPreview } = heldByOpenBridge();
  const signIn = Promise.withResolvers<CloudConvertPreview>();
  convertPreview.mockResolvedValueOnce({ ok: false, reason: 'sign-in-required' });
  convertPreview.mockImplementationOnce(() => signIn.promise);
  renderWithI18n(
    <AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} signInOnOpen={false} />,
  );
  await userEvent.click(await screen.findByTestId('add-to-cloud-sign-in'));
  await waitFor(() => {
    expect(convertPreview).toHaveBeenCalledTimes(2);
  });

  act(() => setBrainOpenState(BRAIN_OPEN));
  await act(async () => signIn.resolve(READY_PREVIEW));
  await waitFor(() => {
    expect(screen.queryByTestId('add-to-cloud-preview-state')).toBeNull();
  });
  expect(convertPreview.mock.calls).toEqual([[{ interactive: false }], [{ interactive: true }]]);
});

test('a sign-in refused because the account was deleted says so and still offers sign-in for after it is reactivated', async () => {
  setBrainOpenState(BRAIN_OPEN);
  const { bridge, convertPreview } = heldByOpenBridge();
  convertPreview.mockResolvedValueOnce({ ok: false, reason: 'sign-in-required' });
  convertPreview.mockResolvedValueOnce({
    ok: false,
    reason: 'account-deactivated',
    message: 'Server wording that is not translated.',
  });
  renderWithI18n(
    <AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} signInOnOpen={false} />,
  );
  await userEvent.click(await screen.findByTestId('add-to-cloud-sign-in'));
  expect(
    await screen.findByText(
      'This account was deleted. Reactivate it from OpenKnowledge in a browser, then sign in again.',
    ),
  ).toBeTruthy();
  expect(screen.queryByText("Sign-in didn't finish. Try again.")).toBeNull();
  expect(screen.queryByText('Server wording that is not translated.')).toBeNull();
  expect(screen.getByTestId('add-to-cloud-sign-in')).toBeTruthy();
});

test('a preview held by a first open says the brain could not finish opening once its check fails, not that it is still opening', async () => {
  setBrainOpenState(CHECKING);
  const { bridge, convertPreview } = heldByOpenBridge();
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  expect(await screen.findByText(STILL_OPENING)).toBeTruthy();

  act(() => setBrainOpenState(FAILED_OPEN));
  expect(await screen.findByText(FAILED_TO_OPEN)).toBeTruthy();
  expect(screen.queryByText(STILL_OPENING)).toBeNull();
  expect(screen.queryByTestId('add-to-cloud-preview-retry')).toBeNull();
  expect(convertPreview).toHaveBeenCalledTimes(1);
});

test('a preview held by a first open while the window reads the brain as open keeps the could-not-check text and its retry, and trying again shows the preview', async () => {
  const { bridge, convertPreview } = heldByOpenBridge();
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  expect(await screen.findByText(UNAVAILABLE)).toBeTruthy();
  expect(screen.queryByText(STILL_OPENING)).toBeNull();
  const retry = screen.getByTestId('add-to-cloud-preview-retry');

  convertPreview.mockResolvedValue(READY_PREVIEW);
  await userEvent.click(retry);
  await waitFor(() => {
    expect(screen.queryByTestId('add-to-cloud-preview-state')).toBeNull();
  });
});

const OVERLONG_NAME = `notes/${'n'.repeat(256)}.txt`;

const REVIEW_PREVIEW: CloudConvertReadyPreview = {
  ...(READY_PREVIEW as CloudConvertReadyPreview),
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
      limitBytes: 100 * 1024 * 1024,
      count: 3,
      examples: ['media/huge.zip'],
      folders: [{ folder: 'media', count: 3 }],
    },
    {
      kind: 'unstorable-name',
      count: 1,
      examples: [OVERLONG_NAME],
      folders: [{ folder: '', count: 1 }],
    },
    {
      kind: 'secret-file',
      count: 7,
      examples: ['.env', 'certs/server.key'],
      folders: [
        { folder: '', count: 6 },
        { folder: 'certs', count: 1 },
      ],
    },
    { kind: 'agent-conversations', count: 0, examples: [], folders: [] },
  ],
  waiting: [],
  privateCommentsFromOthers: 3,
  maxFileBytes: 100 * 1024 * 1024,
};

function movingStatus(overrides: Partial<CloudConvertStatus> = {}): CloudConvertStatus {
  return {
    attemptId: 'attempt-1',
    stage: 'preparing',
    progress: null,
    problem: null,
    planLimit: null,
    message: null,
    projectUrl: null,
    canStop: false,
    canResume: false,
    waiting: [],
    ...overrides,
  };
}

test('the move names its destination workspace and sends every category to convertStart', async () => {
  runOnPlatform('darwin');
  let status: CloudConvertStatus | null = null;
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(async () => REVIEW_PREVIEW),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-1' })),
      convertStatus: vi.fn(async () => status),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => {}),
    },
  };
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

  expect(
    await screen.findByText(
      'It will appear in the workspace instead of under This Mac. Its folder stays where it is and syncs both ways.',
    ),
  ).toBeVisible();
  await urlReady();
  await userEvent.click(screen.getByTestId('add-to-cloud-review-button'));
  await screen.findByTestId('add-to-cloud-review');

  expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
    "Check what moves to the Acme workspace. Its folder keeps syncing, and turning off folder sync later won't make it a local brain again.",
  );
  expect(screen.queryByTestId('add-to-cloud-move-summary')).toBeNull();
  expect(screen.getByTestId('add-to-cloud-move-history')).toBeVisible();
  const comments = within(screen.getByTestId('add-to-cloud-move-comments'));
  expect(comments.getByText('3')).toBeVisible();
  const note = comments.getByTestId('add-to-cloud-comments-about');
  expect(note).toBeVisible();
  expect(note.textContent).toBe(
    "OpenKnowledge couldn't confirm you wrote 3 private comments. Only you will see them in the cloud.",
  );
  expect(screen.getByTestId('add-to-cloud-stays-too-large-file').textContent).toBe(
    'Files larger than 100 MiB3',
  );
  expect(screen.getByTestId('add-to-cloud-stays-secret-file').textContent).toBe(
    'Secret files, such as .env files and private keys7',
  );
  expect(screen.queryByTestId('add-to-cloud-stays-secret-file-files')).toBeNull();
  expect(screen.getByTestId('add-to-cloud-stays-local').textContent).not.toMatch(
    /diagrams|code|plain text|certs\/server\.key/,
  );
  await userEvent.click(screen.getByTestId('add-to-cloud-stays-too-large-file-toggle'));
  expect((await screen.findByTestId('add-to-cloud-stays-too-large-file-files')).textContent).toBe(
    'media/huge.zipand 2 more',
  );
  await userEvent.click(screen.getByTestId('add-to-cloud-stays-unstorable-name-toggle'));
  expect((await screen.findByTestId('add-to-cloud-stays-unstorable-name-files')).textContent).toBe(
    OVERLONG_NAME,
  );
  await userEvent.click(screen.getByTestId('add-to-cloud-stays-secret-file-toggle'));
  expect((await screen.findByTestId('add-to-cloud-stays-secret-file-files')).textContent).toBe(
    '.envcerts/server.keyand 5 more',
  );

  status = movingStatus();
  await userEvent.click(screen.getByRole('button', { name: 'Move to cloud' }));
  await waitFor(() => expect(bridge.cloud.convertStart).toHaveBeenCalledTimes(1));
  expect(bridge.cloud.convertStart).toHaveBeenCalledWith({
    workspaceId: 'ws-acme',
    name: 'Team Notes',
    alias: 'team-notes',
    audience: 'team',
    include: { history: true, comments: true, attachments: true, settings: true },
    maxFileBytes: 100 * 1024 * 1024,
  });
  await screen.findByTestId('add-to-cloud-progress');
});

test('a repository with no branch checked out says so, and Sync starts without choosing a branch', async () => {
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(
        async (): Promise<CloudConvertPreview> => ({
          ...REVIEW_PREVIEW,
          branches: {
            confirmable: true,
            blockers: [{ kind: 'detached', coverageRoot: '' }],
            repositories: [
              {
                coverageRoot: '',
                relation: 'root',
                layout: 'main',
                worktreeRoot: '/Users/me/Team Notes',
                head: { kind: 'detached' },
                suggestedRef: null,
                chosenRef: null,
                selectableRefs: [],
                omittedRefs: 0,
              },
            ],
          },
        }),
      ),
      convertStart: vi.fn(async (_input: CloudConvertStartInput) => ({
        ok: true as const,
        attemptId: 'attempt-1',
      })),
      convertStatus: vi.fn(async (): Promise<CloudConvertStatus | null> => null),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => {}),
    },
  };
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await urlReady();
  await userEvent.click(screen.getByTestId('add-to-cloud-review-button'));
  await screen.findByTestId('add-to-cloud-review');

  expect(screen.getByTestId('add-to-cloud-branch-name').textContent).toBe('No branch checked out');
  const start = screen.getByTestId('add-to-cloud-start');
  expect(start.hasAttribute('disabled')).toBe(false);
  await userEvent.click(start);
  await waitFor(() => expect(bridge.cloud.convertStart).toHaveBeenCalledTimes(1));
  expect(bridge.cloud.convertStart.mock.calls[0]?.[0]).not.toHaveProperty('branches');
});

test.each([
  ['darwin', 'This Mac'],
  ['win32', 'This PC'],
  ['linux', 'This computer'],
] as const)(
  'on %s a brain kept only in the app is told it becomes a cloud brain and leaves %s, with no mention of folder sync',
  async (platform, group) => {
    runOnPlatform(platform);
    const bridge = movePickerBridge(READY_PREVIEW.workspaces);
    bridge.cloud.convertPreview.mockImplementation(async () => ({
      ...READY_PREVIEW,
      projectKind: 'app-only',
      folder: null,
    }));
    renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);

    await waitFor(() =>
      expect(screen.getByText(/It will appear in the/).textContent).toBe(
        `It will appear in the Acme workspace instead of under ${group}.`,
      ),
    );
    const description = screen.getByText(/It will appear in the/);
    expect(within(description).getByText('Acme')).toHaveClass('font-medium');
    await userEvent.click(screen.getByTestId('add-to-cloud-review-button'));
    await screen.findByTestId('add-to-cloud-review');
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      `Check what moves to the Acme workspace. It will no longer appear under ${group}.`,
    );
  },
);

test('Hide closes the dialog without stopping or dismissing the move', async () => {
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(async () => READY_PREVIEW),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-1' })),
      convertStatus: vi.fn(async () => movingStatus({ stage: 'checking', canStop: true })),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => {}),
    },
  };
  const onOpenChange = vi.fn((_open: boolean) => {});
  renderWithI18n(<AddToCloudDialog open onOpenChange={onOpenChange} bridge={bridge} />);

  const hide = await screen.findByTestId('add-to-cloud-hide');
  expect(screen.getByTestId('add-to-cloud-stop')).toBeTruthy();
  await waitFor(() =>
    expect(document.activeElement?.textContent).toBe('Moving this brain to the cloud'),
  );
  await userEvent.click(hide);
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(bridge.cloud.convertStop).not.toHaveBeenCalled();
  expect(bridge.cloud.convertDismiss).not.toHaveBeenCalled();
});

test('reopening during a move follows its stages, and stops it only after a confirmation', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let status = movingStatus();
  const bridge = terminalBridge(async () => status);
  const onOpenChange = vi.fn((_open: boolean) => {});
  renderWithI18n(<AddToCloudDialog open onOpenChange={onOpenChange} bridge={bridge} />);
  const stageState = (stage: string) =>
    screen.getByTestId(`add-to-cloud-stage-${stage}`).getAttribute('data-state');

  await screen.findByTestId('add-to-cloud-stage-preparing');
  expect(stageState('preparing')).toBe('current');
  expect(stageState('connecting')).toBe('pending');
  expect(bridge.cloud.convertPreview).not.toHaveBeenCalled();
  expect(screen.queryByTestId('add-to-cloud-stop')).toBeNull();
  expect(screen.getByTestId('add-to-cloud-announcer').textContent).toBe('Preparing');

  status = movingStatus({ stage: 'uploading', progress: { done: 3, total: 10 }, canStop: true });
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
  await waitFor(() => expect(stageState('uploading')).toBe('current'));
  expect(stageState('preparing')).toBe('done');
  expect(stageState('creating')).toBe('done');
  expect(screen.getByTestId('add-to-cloud-progress-counts').textContent).toContain('3 of 10');
  expect(screen.getByTestId('add-to-cloud-announcer').textContent).toBe('Uploading');
  await userEvent.keyboard('{Escape}');
  expect(onOpenChange).not.toHaveBeenCalledWith(false);

  await userEvent.click(screen.getByTestId('add-to-cloud-stop'));
  expect((await screen.findByTestId('add-to-cloud-stop-confirm')).textContent).toContain(
    'removed from cloud before anyone can open it',
  );
  expect(bridge.cloud.convertStop).not.toHaveBeenCalled();
  await userEvent.click(screen.getByTestId('add-to-cloud-stop-confirm-button'));
  await waitFor(() => expect(bridge.cloud.convertStop).toHaveBeenCalledTimes(1));

  status = movingStatus({ stage: 'stopped' });
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
  await screen.findByTestId('add-to-cloud-stopped');
  expect(bridge.cloud.convertDismiss).not.toHaveBeenCalled();
  await userEvent.click(screen.getByTestId('add-to-cloud-close'));
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(bridge.cloud.convertDismiss).toHaveBeenCalledTimes(1);
});

const REOPEN_REFUSED =
  "Couldn't reopen this brain on this computer. Close any other app or tool using it, then close this dialog again.";

function sealedWithTheFolderHeld() {
  const bridge = terminalBridge(async () =>
    movingStatus({
      stage: 'needs-attention',
      problem: 'local-busy',
      projectUrl: MOVED_BRAIN_URL,
    }),
  );
  const onOpenChange = vi.fn((_open: boolean) => {});
  renderWithI18n(<AddToCloudDialog open onOpenChange={onOpenChange} bridge={bridge} />);
  return { bridge, onOpenChange };
}

test('a Close that cannot give the brain back stays open, says so, and closes once it can', async () => {
  const { bridge, onOpenChange } = sealedWithTheFolderHeld();
  const refused = Promise.withResolvers<void>();
  const freed = Promise.withResolvers<void>();
  bridge.cloud.convertDismiss
    .mockImplementationOnce(() => refused.promise)
    .mockImplementationOnce(() => freed.promise);

  const close = await screen.findByTestId('add-to-cloud-close');
  await userEvent.click(close);
  await waitFor(() => expect(close.getAttribute('aria-busy')).toBe('true'));
  expect(screen.getByTestId('add-to-cloud-retry')).toBeDisabled();
  expect(bridge.cloud.convertDismiss).toHaveBeenCalledTimes(1);

  act(() => refused.reject(new Error('already held by another daemon')));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe(REOPEN_REFUSED);
  expect(close).toHaveAccessibleDescription(REOPEN_REFUSED);
  expect(document.activeElement).toBe(close);
  expect(onOpenChange).not.toHaveBeenCalled();

  await userEvent.click(close);
  await waitFor(() => expect(screen.queryByTestId('add-to-cloud-close-error')).toBeNull());
  expect(onOpenChange).not.toHaveBeenCalled();
  act(() => freed.resolve());
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
});

test('Escape after a refused Close tries once more, then leaves even if the brain is still held', async () => {
  const { bridge, onOpenChange } = sealedWithTheFolderHeld();
  bridge.cloud.convertDismiss.mockRejectedValue(new Error('already held by another daemon'));

  await userEvent.click(await screen.findByTestId('add-to-cloud-close'));
  await screen.findByTestId('add-to-cloud-close-error');
  expect(onOpenChange).not.toHaveBeenCalled();

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(bridge.cloud.convertDismiss).toHaveBeenCalledTimes(2);
});

test.each(['refusal', 'success'] as const)(
  'Escape while Close is still working leaves at once, and a late %s leaves the next opening alone',
  async (answer) => {
    let status: CloudConvertStatus | null = movingStatus({
      stage: 'failed',
      problem: 'network',
      projectUrl: MOVED_BRAIN_URL,
    });
    const bridge = terminalBridge(async () => status);
    const slow = Promise.withResolvers<void>();
    bridge.cloud.convertDismiss.mockImplementationOnce(() => {
      status = null;
      return slow.promise;
    });
    const onOpenChange = vi.fn((_open: boolean) => {});
    const dialog = (open: boolean) => (
      <AddToCloudDialog open={open} onOpenChange={onOpenChange} bridge={bridge} />
    );
    const view = renderWithI18n(dialog(true));
    const close = await screen.findByTestId('add-to-cloud-close');
    await userEvent.click(close);
    await waitFor(() => expect(close.getAttribute('aria-busy')).toBe('true'));

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(bridge.cloud.convertDismiss).toHaveBeenCalledTimes(1);

    onOpenChange.mockClear();
    view.rerender(dialog(false));
    view.rerender(dialog(true));
    await urlReady();
    await act(async () => {
      if (answer === 'success') slow.resolve();
      else slow.reject(new Error('already held by another daemon'));
      await slow.promise.catch(() => {});
    });
    expect(screen.queryByTestId('add-to-cloud-close-error')).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
  },
);

test('a new move starts without the message from an earlier refused Cancel', async () => {
  let status = movingStatus({ stage: 'failed', problem: 'local-busy' });
  const bridge = terminalBridge(async () => status);
  bridge.cloud.convertDismiss.mockRejectedValue(new Error('already held by another daemon'));
  bridge.cloud.convertStart.mockImplementation(async () => {
    status = movingStatus({ attemptId: 'attempt-2', stage: 'uploading', canStop: true });
    return { ok: true as const, attemptId: 'attempt-2' };
  });
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await userEvent.click(await screen.findByTestId('add-to-cloud-retry'));
  await urlReady();
  await userEvent.click(screen.getByTestId('add-to-cloud-cancel'));
  await screen.findByTestId('add-to-cloud-close-error');

  await userEvent.click(screen.getByTestId('add-to-cloud-review-button'));
  await userEvent.click(await screen.findByTestId('add-to-cloud-start'));
  await screen.findByTestId('add-to-cloud-stage-uploading');
  expect(screen.queryByTestId('add-to-cloud-close-error')).toBeNull();
});

test('closing a failed move leaves the next Move to cloud able to start', async () => {
  let status: CloudConvertStatus | null = movingStatus({
    stage: 'failed',
    problem: 'create-conflict',
  });
  const bridge = terminalBridge(async () => status);
  bridge.cloud.convertDismiss.mockImplementation(async () => {
    status = null;
  });
  const onOpenChange = vi.fn((_open: boolean) => {});
  const dialog = (open: boolean) => (
    <AddToCloudDialog open={open} onOpenChange={onOpenChange} bridge={bridge} />
  );
  const view = renderWithI18n(dialog(true));
  await userEvent.click(await screen.findByTestId('add-to-cloud-close'));
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(bridge.cloud.convertDismiss).toHaveBeenCalledTimes(1);

  view.rerender(dialog(false));
  view.rerender(dialog(true));
  await urlReady();
  await userEvent.click(screen.getByTestId('add-to-cloud-review-button'));
  const start = await screen.findByTestId('add-to-cloud-start');
  expect(start).toBeEnabled();
  await userEvent.click(start);
  await waitFor(() => expect(bridge.cloud.convertStart).toHaveBeenCalledTimes(1));
});

function MoveRunning() {
  return <span data-testid="move-running">{useCloudConvertRunning() ? 'running' : 'ended'}</span>;
}

function HideableMove({ bridge }: { bridge: Parameters<typeof AddToCloudDialog>[0]['bridge'] }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <AddToCloudDialog open={open} onOpenChange={setOpen} bridge={bridge} />
      <MoveRunning />
    </>
  );
}

test('a hidden move keeps telling the window it runs, until it ends', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
    reportCloudConvertStatus(null);
  });
  let status = movingStatus({ stage: 'uploading', canStop: true });
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(async () => READY_PREVIEW),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-1' })),
      convertStatus: vi.fn(async () => status),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => {}),
    },
  };
  renderWithI18n(<HideableMove bridge={bridge} />);
  await userEvent.click(await screen.findByTestId('add-to-cloud-hide'));
  await waitFor(() => expect(screen.queryByTestId('add-to-cloud-hide')).toBeNull());
  expect(screen.getByTestId('move-running').textContent).toBe('running');

  status = movingStatus({ stage: 'failed', problem: 'network' });
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));

  await waitFor(() => expect(screen.getByTestId('move-running').textContent).toBe('ended'));
});

test.each([
  {
    otherApp: {
      kind: 'command-line-tool',
      command: 'open-knowledge',
      brainUrl: 'https://cloud.example/brains/terminal-notes',
      stopCommand:
        'open-knowledge folder-sync off --brain https://cloud.example/brains/terminal-notes',
    },
    title:
      'The open-knowledge command-line tool on this computer has files in this folder linked to a cloud brain',
    nextStep: 'Stop syncing the folder listed here with this command, then check again.',
  },
  {
    otherApp: {
      kind: 'app',
      name: 'OpenKnowledge Dev',
      brainUrl: 'https://cloud.example/brains/dev-notes',
      stopCommand:
        'open-knowledge-dev folder-sync off --brain https://cloud.example/brains/dev-notes',
    },
    title: 'OpenKnowledge Dev on this computer has files in this folder linked to a cloud brain',
    nextStep:
      'Stop syncing the folder listed here in OpenKnowledge Dev, or with this command, then check again.',
  },
] as const)(
  'a folder $otherApp.kind has linked names it, the folder, the brain it is linked to and a command to copy that stops it, and the move cannot start',
  async ({ otherApp, title, nextStep }) => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const bridge = movePickerBridge(READY_PREVIEW.workspaces);
    bridge.cloud.convertPreview.mockImplementation(async () => ({
      ...READY_PREVIEW,
      blockers: [{ reason: 'folder-synced-by-other-app', items: ['/Users/jane/Notes'], otherApp }],
    }));
    renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
    await userEvent.click(await screen.findByTestId('add-to-cloud-review-button'));

    const blocker = await screen.findByTestId('add-to-cloud-blocker-folder-synced-by-other-app');
    expect(blocker.textContent).toContain(title);
    expect(blocker.textContent).toContain('/Users/jane/Notes');
    expect(blocker.textContent).toContain(nextStep);
    expect(blocker.textContent).toContain(`Linked to ${otherApp.brainUrl}`);
    expect(within(blocker).getByTestId('add-to-cloud-linked-brain').textContent).toBe(
      otherApp.brainUrl,
    );
    expect(within(blocker).getByTestId('add-to-cloud-stop-command').textContent).toBe(
      otherApp.stopCommand,
    );
    expect(screen.getByTestId('add-to-cloud-start').hasAttribute('disabled')).toBe(true);

    await userEvent.click(within(blocker).getByRole('button', { name: 'Copy command' }));
    await waitFor(() => expect(written).toHaveBeenCalledWith(otherApp.stopCommand));
  },
);

const CAMPAIGN_ROWS = Array.from(
  { length: 127 },
  (_, index) => `ABM Campaign Tracker/Row ${String(index).padStart(3, '0')}.md`,
);

const WAITING_HEADING = 'Pages waiting for their files';
const CHANGED_FILES = 'Files that changed while OpenKnowledge was writing them';
const SYMLINKS = "Symbolic links at a page's file or folder";
const NOT_UTF8 = "Files that aren't valid UTF-8";
const HARD_LINKS = 'Files with a second hard link';
const STILL_NEEDS_ATTENTION_HEADING = 'Files that still need attention';
const WAITING_INTRO =
  "These don't stop the move, and the move leaves their files as they are. When the move finishes, this dialog lists the files that still need attention.";
const NOTHING_ELSE =
  "The app switches to the cloud brain automatically. There's nothing else to do.";
const BLOCKERS_HEADING = 'Needs attention before this brain can move';

function listedPaths(list: HTMLElement): (string | null)[] {
  return within(list)
    .getAllByRole('listitem')
    .map((item) => item.textContent);
}

function causeRow(section: HTMLElement, cause: string): HTMLElement {
  const row = within(section).getByRole('list', { name: cause }).closest('li');
  if (row === null) throw new Error(`no row for ${cause}`);
  return row;
}

async function openWaitingReview(waiting: CloudConvertWaiting) {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  bridge.cloud.convertPreview.mockImplementationOnce(async () => ({ ...READY_PREVIEW, waiting }));
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await userEvent.click(await screen.findByTestId('add-to-cloud-review-button'));
  const section = await screen.findByRole('region', { name: WAITING_HEADING });
  return { bridge, section };
}

test('pages waiting for their files are listed by cause with their counts, and Move to cloud starts the move with them', async () => {
  const { bridge, section } = await openWaitingReview([
    { cause: 'file-changed', paths: CAMPAIGN_ROWS },
    { cause: 'not-utf8', paths: ['notes/latin1.md', 'notes/old.md'] },
    { cause: 'symlink', paths: ['notes/linked.md'] },
  ]);

  expect(section.textContent).toContain(WAITING_INTRO);
  expect(within(causeRow(section, CHANGED_FILES)).getByText('127')).toBeVisible();
  expect(within(causeRow(section, NOT_UTF8)).getByText('2')).toBeVisible();
  expect(listedPaths(within(section).getByRole('list', { name: NOT_UTF8 }))).toEqual([
    'notes/latin1.md',
    'notes/old.md',
  ]);
  expect(within(causeRow(section, SYMLINKS)).getByText('1')).toBeVisible();
  expect(listedPaths(within(section).getByRole('list', { name: SYMLINKS }))).toEqual([
    'notes/linked.md',
  ]);
  const start = screen.getByRole('button', { name: 'Move to cloud' });
  expect(start).toBeEnabled();
  expect(start).toHaveAccessibleDescription(WAITING_INTRO);

  await userEvent.click(start);

  await waitFor(() => expect(bridge.cloud.convertStart).toHaveBeenCalledTimes(1));
  expect(bridge.cloud.convertStart).toHaveBeenCalledWith({
    workspaceId: 'ws-acme',
    name: 'Team Notes',
    alias: 'team-notes',
    audience: 'team',
    include: { history: true, comments: true, attachments: true, settings: true },
    maxFileBytes: 20 * 1024 * 1024,
  });
  await screen.findByTestId('add-to-cloud-starting');
});

test('a waiting cause with more files than it shows first reveals every one of them in place', async () => {
  const { section } = await openWaitingReview([{ cause: 'file-changed', paths: CAMPAIGN_ROWS }]);

  const showMore = within(section).getByRole('button', {
    name: `Show 122 more files ${CHANGED_FILES}`,
  });
  const files = within(section).getByRole('list', { name: CHANGED_FILES });
  expect(within(files).getAllByRole('listitem')).toHaveLength(5);

  await userEvent.click(showMore);

  expect(listedPaths(files)).toEqual(CAMPAIGN_ROWS);
  expect(document.activeElement?.textContent).toBe(CAMPAIGN_ROWS[5]);
  expect(within(section).queryByRole('button', { name: /^Show \d+ more/u })).toBeNull();
});

test('a waiting cause that would hide only one file shows it instead of a control', async () => {
  const paths = Array.from({ length: 6 }, (_, index) => `notes/page-${index}.md`);
  const { section } = await openWaitingReview([{ cause: 'file-changed', paths }]);

  expect(listedPaths(within(section).getByRole('list', { name: CHANGED_FILES }))).toEqual(paths);
  expect(within(section).queryByRole('button', { name: /^Show \d+ more/u })).toBeNull();
});

test('names with a bidi override show escaped in the waiting pages and in what stays local', async () => {
  const rlo = String.fromCodePoint(0x202e);
  const shown = `${String.fromCharCode(92)}u202e`;
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  bridge.cloud.convertPreview.mockImplementation(async () => ({
    ...READY_PREVIEW,
    waiting: [{ cause: 'symlink', paths: [`notes/plan${rlo}dm.md`] }],
    staysLocal: [
      {
        kind: 'unstorable-name',
        count: 1,
        examples: [`keys/id${rlo}x`],
        folders: [],
      },
    ],
  }));
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await userEvent.click(await screen.findByTestId('add-to-cloud-review-button'));

  const review = await screen.findByTestId('add-to-cloud-review');
  expect(screen.getByRole('region', { name: WAITING_HEADING }).textContent).toContain(
    `notes/plan${shown}dm.md`,
  );
  await userEvent.click(screen.getByTestId('add-to-cloud-stays-unstorable-name-toggle'));
  expect((await screen.findByTestId('add-to-cloud-stays-unstorable-name-files')).textContent).toBe(
    `keys/id${shown}x`,
  );
  expect(review.textContent).not.toContain(rlo);
});

test('a blocker disables Move to cloud even while pages wait, and Check again clears it and puts keyboard focus on Move to cloud', async () => {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  const waiting: CloudConvertWaiting = [{ cause: 'file-changed', paths: ['notes/a.md'] }];
  const recheck = Promise.withResolvers<CloudConvertReadyPreview>();
  bridge.cloud.convertPreview
    .mockImplementationOnce(async () => ({
      ...READY_PREVIEW,
      blockers: [{ reason: 'name-collision', items: ['notes/Plan.md', 'notes/plan.md'] }],
      waiting,
    }))
    .mockImplementationOnce(() => recheck.promise);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await userEvent.click(await screen.findByTestId('add-to-cloud-review-button'));

  const blockers = await screen.findByRole('region', { name: BLOCKERS_HEADING });
  expect(screen.getByRole('region', { name: WAITING_HEADING })).toBeVisible();
  const start = screen.getByRole('button', { name: 'Move to cloud' });
  expect(start).toBeDisabled();
  expect(start).toHaveAccessibleDescription(BLOCKERS_HEADING);

  await userEvent.click(within(blockers).getByRole('button', { name: 'Check again' }));

  await waitFor(() =>
    expect(within(blockers).getByRole('button', { name: 'Checking' })).toHaveFocus(),
  );
  recheck.resolve({ ...READY_PREVIEW, waiting });

  await waitFor(() => expect(screen.queryByRole('region', { name: BLOCKERS_HEADING })).toBeNull());
  expect(bridge.cloud.convertPreview).toHaveBeenCalledTimes(2);
  const enabledStart = screen.getByRole('button', { name: 'Move to cloud' });
  expect(enabledStart).toBeEnabled();
  expect(enabledStart).toHaveAccessibleDescription(WAITING_INTRO);
  await waitFor(() => expect(enabledStart).toHaveFocus());
  expect(bridge.cloud.convertStart).not.toHaveBeenCalled();
});

test('a Check again that clears the blockers but still cannot start puts keyboard focus on the dialog title', async () => {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  const recheck = Promise.withResolvers<CloudConvertReadyPreview>();
  bridge.cloud.convertPreview
    .mockImplementationOnce(async () => ({
      ...READY_PREVIEW,
      blockers: [{ reason: 'name-collision', items: ['notes/Plan.md', 'notes/plan.md'] }],
    }))
    .mockImplementationOnce(() => recheck.promise);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await userEvent.click(await screen.findByTestId('add-to-cloud-review-button'));

  const blockers = await screen.findByRole('region', { name: BLOCKERS_HEADING });
  await userEvent.click(within(blockers).getByRole('button', { name: 'Check again' }));
  await waitFor(() =>
    expect(within(blockers).getByRole('button', { name: 'Checking' })).toHaveFocus(),
  );

  recheck.resolve({
    ...READY_PREVIEW,
    workspaces: [
      {
        workspaceId: 'ws-acme',
        name: 'Acme',
        alias: 'acme',
        kind: 'team',
        canCreate: false,
        readOnly: true,
      },
    ],
  });

  await waitFor(() => expect(screen.queryByRole('region', { name: BLOCKERS_HEADING })).toBeNull());
  expect(screen.getByRole('button', { name: 'Move to cloud' })).toBeDisabled();
  await waitFor(() =>
    expect(screen.getByRole('heading', { name: 'Review what moves to the cloud' })).toHaveFocus(),
  );
  expect(bridge.cloud.convertStart).not.toHaveBeenCalled();
});

const GIT_OPERATION_MARKER = '/Users/me/Team Notes/.git/MERGE_HEAD';
const GIT_OPERATION_IN_PROGRESS = `A Git operation is still in progress (${GIT_OPERATION_MARKER} exists). Sync waits until it finishes.`;
const TEAM_NOTES_REPOSITORY = {
  coverageRoot: '',
  relation: 'root',
  layout: 'main',
  worktreeRoot: '/Users/me/Team Notes',
  head: { kind: 'branch', ref: 'refs/heads/main', resolved: true },
  suggestedRef: 'refs/heads/main',
  chosenRef: null,
  selectableRefs: ['refs/heads/main'],
  omittedRefs: 0,
} as const;

function precedes(earlier: Node, later: Node): boolean {
  return (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

test('a Git operation in progress is named before the waiting pages and describes the disabled Move to cloud, and Check again enables it once the operation finishes', async () => {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  const waiting: CloudConvertWaiting = [{ cause: 'file-changed', paths: ['notes/a.md'] }];
  const recheck = Promise.withResolvers<CloudConvertReadyPreview>();
  bridge.cloud.convertPreview
    .mockImplementationOnce(async () => ({
      ...READY_PREVIEW,
      waiting,
      branches: {
        confirmable: false,
        repositories: [TEAM_NOTES_REPOSITORY],
        blockers: [
          {
            kind: 'unverified',
            cause: 'operation-in-progress',
            coverageRoot: '',
            path: GIT_OPERATION_MARKER,
          },
        ],
      },
    }))
    .mockImplementationOnce(() => recheck.promise);
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await userEvent.click(await screen.findByTestId('add-to-cloud-review-button'));

  const waitingSection = await screen.findByRole('region', { name: WAITING_HEADING });
  const start = screen.getByRole('button', { name: 'Move to cloud' });
  expect(start).toBeDisabled();
  expect(start).toHaveAccessibleDescription(`${BLOCKERS_HEADING} ${GIT_OPERATION_IN_PROGRESS}`);
  const [problem, ...repeated] = screen.getAllByText(GIT_OPERATION_IN_PROGRESS);
  expect(repeated).toEqual([]);
  if (problem === undefined) throw new Error('the Git problem is not shown');
  expect(precedes(problem, waitingSection)).toBe(true);
  const checkAgain = screen.getByRole('button', { name: 'Check again' });
  expect(precedes(checkAgain, waitingSection)).toBe(true);

  await userEvent.click(checkAgain);

  await waitFor(() => expect(screen.getByRole('button', { name: 'Checking' })).toHaveFocus());
  recheck.resolve({
    ...READY_PREVIEW,
    waiting,
    branches: { confirmable: true, repositories: [TEAM_NOTES_REPOSITORY], blockers: [] },
  });

  await waitFor(() => expect(screen.queryByText(GIT_OPERATION_IN_PROGRESS)).toBeNull());
  expect(bridge.cloud.convertPreview).toHaveBeenCalledTimes(2);
  const enabledStart = screen.getByRole('button', { name: 'Move to cloud' });
  expect(enabledStart).toBeEnabled();
  expect(enabledStart).toHaveAccessibleDescription(WAITING_INTRO);
  await waitFor(() => expect(enabledStart).toHaveFocus());
  expect(bridge.cloud.convertStart).not.toHaveBeenCalled();
});

function finishedMove(waiting: CloudConvertWaiting): CloudConvertStatus {
  return {
    attemptId: 'attempt-1',
    stage: 'ready',
    progress: null,
    problem: null,
    planLimit: null,
    message: null,
    projectUrl: MOVED_BRAIN_URL,
    canStop: false,
    canResume: false,
    waiting,
  };
}

function renderFinishedMove(waiting: CloudConvertWaiting) {
  const ready = finishedMove(waiting);
  renderWithI18n(
    <AddToCloudDialog
      open
      onOpenChange={() => {}}
      bridge={terminalBridge(async () => ready)}
      runFound={ready}
    />,
  );
}

test('a finished move with one waiting file says the move completed and that the file still needs attention, announces that to screen readers, and lists it by cause', async () => {
  renderFinishedMove([{ cause: 'hard-link', paths: ['notes/short.md'] }]);

  const panel = await screen.findByTestId('add-to-cloud-ready');
  expect(panel.textContent).toContain('This brain is now in the cloud');
  expect(panel.textContent).toContain(
    "1 file still needs attention. The move didn't change it, and it doesn't sync until it's resolved or fixed. The app switches to the cloud brain automatically.",
  );
  expect(panel.textContent).not.toContain(NOTHING_ELSE);
  expect(screen.getByTestId('add-to-cloud-announcer').textContent).toBe(
    'Ready. 1 file still needs attention.',
  );
  const section = screen.getByRole('region', { name: STILL_NEEDS_ATTENTION_HEADING });
  expect(listedPaths(within(section).getByRole('list', { name: HARD_LINKS }))).toEqual([
    'notes/short.md',
  ]);
  expect(section.textContent).not.toContain(WAITING_INTRO);
});

test('a finished move with several waiting files states and announces how many still need attention, and lists them by cause', async () => {
  renderFinishedMove([
    { cause: 'file-changed', paths: CAMPAIGN_ROWS },
    { cause: 'not-utf8', paths: ['notes/latin1.md'] },
    { cause: 'symlink', paths: ['notes/linked.md'] },
  ]);

  const panel = await screen.findByTestId('add-to-cloud-ready');
  expect(panel.textContent).toContain(
    "129 files still need attention. The move didn't change them, and they don't sync until they're resolved or fixed. The app switches to the cloud brain automatically.",
  );
  expect(screen.getByTestId('add-to-cloud-announcer').textContent).toBe(
    'Ready. 129 files still need attention.',
  );
  const section = screen.getByRole('region', { name: STILL_NEEDS_ATTENTION_HEADING });
  expect(within(causeRow(section, CHANGED_FILES)).getByText('127')).toBeVisible();
  expect(listedPaths(within(section).getByRole('list', { name: NOT_UTF8 }))).toEqual([
    'notes/latin1.md',
  ]);
  expect(listedPaths(within(section).getByRole('list', { name: SYMLINKS }))).toEqual([
    'notes/linked.md',
  ]);
});

test('a finished move with nothing waiting says there is nothing else to do, announces only that it is ready, and lists nothing', async () => {
  renderFinishedMove([]);

  expect((await screen.findByTestId('add-to-cloud-ready')).textContent).toContain(NOTHING_ELSE);
  expect(screen.getByTestId('add-to-cloud-announcer').textContent).toBe('Ready');
  expect(screen.queryByRole('region', { name: STILL_NEEDS_ATTENTION_HEADING })).toBeNull();
});

test('pages too large to edit in cloud move as read-only files, and pages with too much history keep it on this computer', async () => {
  const bridge = movePickerBridge(READY_PREVIEW.workspaces);
  bridge.cloud.convertPreview.mockImplementation(async () => ({
    ...READY_PREVIEW,
    moves: [
      { key: 'documents', count: 5 },
      { key: 'read-only-pages', count: 2, examples: ['notes/big.md', 'archive/huge.md'] },
      { key: 'attachments', count: 2 },
    ],
    staysLocal: [
      {
        kind: 'oversized-history',
        count: 1,
        examples: ['journal.md'],
        folders: [{ folder: '', count: 1 }],
      },
    ],
  }));
  renderWithI18n(<AddToCloudDialog open onOpenChange={() => {}} bridge={bridge} />);
  await userEvent.click(await screen.findByTestId('add-to-cloud-review-button'));
  await screen.findByTestId('add-to-cloud-review');

  expect(screen.queryByTestId('add-to-cloud-blockers')).toBeNull();
  expect(screen.getByTestId('add-to-cloud-start').hasAttribute('disabled')).toBe(false);
  const pages = screen.getByTestId('add-to-cloud-move-read-only-pages');
  expect(pages.textContent).toContain('Pages too large to edit in cloud');
  expect(pages.textContent).toContain('2');
  expect(pages.textContent).toContain('They move as read-only files.');
  expect(pages.textContent).toContain('notes/big.md');
  expect(pages.textContent).toContain('archive/huge.md');
  expect(screen.getByTestId('add-to-cloud-stays-oversized-history').textContent).toBe(
    'Edit history too large for the cloud1',
  );
  expect(screen.queryByTestId('add-to-cloud-stays-oversized-history-files')).toBeNull();
});

function holdClosingDialogs(): () => void {
  const style = document.createElement('style');
  style.textContent = `
    @keyframes held-dialog-exit { to { opacity: 0; } }
    [data-slot="dialog-content"][data-closed] { animation: held-dialog-exit 1s paused; }
  `;
  document.head.append(style);
  onTestFinished(() => style.remove());
  return () => style.remove();
}

function AddToCloudBesideItsButton({
  bridge,
}: {
  bridge: Parameters<typeof AddToCloudDialog>[0]['bridge'];
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const openOnShortcut = (event: KeyboardEvent) => {
      if (event.key === 'u' && event.ctrlKey) setOpen(true);
    };
    document.addEventListener('keydown', openOnShortcut);
    return () => document.removeEventListener('keydown', openOnShortcut);
  }, []);
  return (
    <>
      <Button>Sync to cloud</Button>
      <AddToCloudDialog open={open} onOpenChange={setOpen} bridge={bridge} />
    </>
  );
}

test('Add to Cloud reopened while it is still closing gives focus back to where the keyboard was', async () => {
  renderWithI18n(<AddToCloudBesideItsButton bridge={movePickerBridge(READY_PREVIEW.workspaces)} />);
  const opener = screen.getByRole('button', { name: 'Sync to cloud' });
  opener.focus();
  await userEvent.keyboard('{Control>}u{/Control}');
  const dialog = await screen.findByTestId('add-to-cloud-dialog');
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  const releaseExit = holdClosingDialogs();

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(dialog).toHaveAttribute('data-closed'));
  await userEvent.keyboard('{Control>}u{/Control}');
  await waitFor(() => expect(dialog).toHaveAttribute('data-open'));
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  releaseExit();
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByTestId('add-to-cloud-dialog')).toBeNull());

  await waitFor(() => expect(document.activeElement).toBe(opener));
});

function destinationBridge({
  preview,
  start = { ok: true, attemptId: 'attempt-1' },
}: {
  preview?: Partial<CloudConvertReadyPreview>;
  start?: CloudConvertStartResult;
} = {}) {
  const bridge = {
    cloud: {
      ...movePickerBridge(REVIEW_PREVIEW.workspaces).cloud,
      convertPreview: vi.fn(async () => ({ ...REVIEW_PREVIEW, ...preview })),
      convertStart: vi.fn(async (_input: CloudConvertStartInput) => start),
    },
  };
  return { bridge, cloud: bridge.cloud };
}

function progressBridge(status: CloudConvertStatus) {
  const bridge = terminalBridge(async () => status);
  return { bridge, cloud: bridge.cloud };
}

function renderDialog(bridge: Parameters<typeof AddToCloudDialog>[0]['bridge']) {
  const onOpenChange = vi.fn();
  renderWithI18n(<AddToCloudDialog open onOpenChange={onOpenChange} bridge={bridge} />);
  return { onOpenChange };
}

async function waitForDestination() {
  await screen.findByTestId('add-to-cloud-destination');
}

async function goToReview() {
  await urlReady();
  await userEvent.click(screen.getByRole('button', { name: 'Review' }));
  await screen.findByTestId('add-to-cloud-review');
}

describe('AddToCloudDialog destination', () => {
  test('requires a project name', async () => {
    const { bridge } = destinationBridge();
    renderDialog(bridge);
    await waitForDestination();
    await userEvent.fill(screen.getByRole('textbox', { name: 'Brain name' }), '   ');
    expect(screen.getByTestId('add-to-cloud-name-error').textContent).toBe('Enter a brain name.');
    await userEvent.click(screen.getByTestId('add-to-cloud-review-button'));
    expect(screen.queryByTestId('add-to-cloud-review')).toBeNull();
  });

  test('blocks Review when the account cannot create projects anywhere', async () => {
    const { bridge } = destinationBridge({
      preview: {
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
      },
    });
    renderDialog(bridge);
    await waitForDestination();
    expect(screen.getByTestId('add-to-cloud-no-creatable')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Review' })).toBeDisabled();
  });
});

describe('AddToCloudDialog review', () => {
  test('a Git folder can sync on its checked-out branches without a confirmation tick, and they reach convertStart', async () => {
    const { bridge, cloud } = destinationBridge({
      preview: {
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
      },
    });
    renderDialog(bridge);
    await goToReview();

    const section = screen.getByTestId('add-to-cloud-branches');
    const row = within(section).getByTestId('add-to-cloud-branch-repository');
    expect(within(row).getByText('This folder')).toBeVisible();
    expect(row.textContent).toBe('This folder/Users/me/Team Notesnotes');
    expect(within(row).getByTestId('add-to-cloud-branch-name').textContent).toBe('notes');
    expect(within(row).getByTestId('add-to-cloud-branch-path').textContent).toBe(
      '/Users/me/Team Notes',
    );
    expect(within(section).queryByRole('combobox')).toBeNull();
    expect(within(section).queryByRole('checkbox')).toBeNull();
    const start = screen.getByTestId('add-to-cloud-start');
    expect(start).toBeEnabled();
    await userEvent.click(start);
    await waitFor(() => expect(cloud.convertStart).toHaveBeenCalledTimes(1));
    expect(cloud.convertStart).toHaveBeenCalledWith({
      workspaceId: 'ws-acme',
      name: 'Team Notes',
      alias: 'team-notes',
      audience: 'team',
      include: { history: true, comments: true, attachments: true, settings: true },
      branches: [{ coverageRoot: '', branchRef: 'refs/heads/notes' }],
      maxFileBytes: 100 * 1024 * 1024,
    });
  });

  test('a folder with an unsupported submodule cannot start and explains why', async () => {
    const { bridge, cloud } = destinationBridge({
      preview: {
        branches: {
          confirmable: false,
          repositories: [],
          blockers: [
            { kind: 'submodule', path: 'vendor/lib', containsRoot: false, state: 'initialized' },
          ],
        },
      },
    });
    renderDialog(bridge);
    await goToReview();
    expect(screen.getByTestId('add-to-cloud-branch-blockers').textContent).toContain('vendor/lib');
    expect(screen.queryByTestId('add-to-cloud-branches-blocked')).toBeNull();
    const start = screen.getByTestId('add-to-cloud-start');
    expect(start).toBeDisabled();
    start.click();
    expect(cloud.convertStart).not.toHaveBeenCalled();
  });

  test('a plain folder has no branch step and starts without branches', async () => {
    const { bridge, cloud } = destinationBridge({
      preview: { branches: { confirmable: true, repositories: [], blockers: [] } },
    });
    renderDialog(bridge);
    await goToReview();
    expect(screen.queryByTestId('add-to-cloud-branches')).toBeNull();
    await userEvent.click(screen.getByTestId('add-to-cloud-start'));
    await waitFor(() => expect(cloud.convertStart).toHaveBeenCalledTimes(1));
    expect(cloud.convertStart.mock.calls[0]?.[0]).not.toHaveProperty('branches');
  });

  test('a refused start shows an inline error and stays on review', async () => {
    const { bridge } = destinationBridge({ start: { ok: false, reason: 'busy' } });
    renderDialog(bridge);
    await goToReview();
    await userEvent.click(screen.getByTestId('add-to-cloud-start'));
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-start-error').textContent).toContain(
        'busy with another setup',
      );
    });
    expect(screen.getByTestId('add-to-cloud-review')).toBeTruthy();
  });
});

describe('AddToCloudDialog progress', () => {
  test('a failed attempt names the problem; Try again returns to Destination without dismissing', async () => {
    const { bridge, cloud } = progressBridge(
      movingStatus({ stage: 'failed', problem: 'create-conflict' }),
    );
    const { onOpenChange } = renderDialog(bridge);
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-problem').textContent).toContain(
        'Another brain took this URL first',
      );
    });

    await userEvent.click(screen.getByTestId('add-to-cloud-retry'));
    await waitForDestination();
    expect(cloud.convertPreview).toHaveBeenCalledWith({ interactive: false });
    expect(cloud.convertDismiss).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('add-to-cloud-cancel'));
    expect(cloud.convertDismiss).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  test('an unexpected failure shows its details and mentions the closed cloud project only when one exists', async () => {
    const { bridge } = progressBridge(
      movingStatus({
        stage: 'failed',
        problem: 'unexpected',
        message: 'Local files have unresolved changes (unplaced paths: notes/a.md)',
        projectUrl: 'https://openknowledge.ai/p/acme/notes',
      }),
    );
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
    const { bridge } = progressBridge(
      movingStatus({
        stage: 'failed',
        problem: 'cloud-unavailable',
        message: 'Checking your cloud account failed with HTTP 503 (request req-1)',
      }),
    );
    renderDialog(bridge);
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-problem').textContent).toContain('cloud service');
    });
    expect(screen.getByTestId('add-to-cloud-problem-detail').textContent).toContain(
      'HTTP 503 (request req-1)',
    );
  });

  test('a failure before any cloud project exists names no details and no closed project', async () => {
    const { bridge } = progressBridge(
      movingStatus({ stage: 'failed', problem: 'create-conflict', message: 'taken' }),
    );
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
    const { bridge } = progressBridge(
      movingStatus({
        stage: 'failed',
        problem: 'plan-limit',
        planLimit: { limit: 'storage', maximum: 100, billing: { access: 'none' } },
      }),
    );
    renderDialog(bridge);
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-problem').textContent).toBe(
        'This workspace has reached a limit of its plan. Ask a workspace owner to upgrade the plan.',
      );
    });
  });

  test('the ready state tells the user the app switches on its own', async () => {
    const { bridge, cloud } = progressBridge(movingStatus({ stage: 'ready' }));
    renderDialog(bridge);
    await waitFor(() => {
      expect(screen.getByTestId('add-to-cloud-ready').textContent).toContain(
        'switches to the cloud brain automatically',
      );
    });
    await userEvent.click(screen.getByTestId('add-to-cloud-close'));
    expect(cloud.convertDismiss).not.toHaveBeenCalled();
  });
});
