import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { installShellClients } from '@/cloud-web/shell-data';
import { Button } from '@/components/ui/base-button';
import type { CatalogWorkspace } from '@/lib/cloud-brain-catalog';
import { pageCloudServer } from '@/lib/data/clients/web-clients';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { CREATION_STATUS_DELAY_MS } from './creation-attempt';
import { resetWatchedCreationsForTests } from './creation-watch';
import { WebCreateBrainDialog } from './WebCreateBrainDialog';
import { stopCreationFollowersForTests } from './web-launcher-data';

beforeEach(() => installShellClients());

afterEach(() => {
  cleanup();
  stopCreationFollowersForTests();
  resetWatchedCreationsForTests();
});

const workspace = (
  workspaceId: string,
  name: string,
  isOwner: boolean,
  lastOpenedAt: string | null,
): CatalogWorkspace => ({
  workspaceId,
  name,
  alias: workspaceId,
  kind: 'team',
  canCreateBrains: true,
  atBrainLimit: false,
  canInviteMembers: true,
  canManageMembers: true,
  canManageBilling: isOwner,
  canDelete: isOwner,
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: null,
  lastOpenedAt,
});

async function createBrainError(status: number, code: string, data?: unknown): Promise<unknown> {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(status, code, code, data),
  })
    .brains.create({ workspaceId: 'o1', name: 'Roadmap', alias: 'roadmap', idempotencyKey: 'k' })
    .then(
      () => {
        throw new Error('expected the call to fail');
      },
      (error: unknown) => error,
    );
}

const NO_PERMISSION = "You don't have permission to create brains in this workspace.";

function unavailable(button: HTMLElement) {
  return button.matches(':disabled, [aria-disabled="true"]');
}

const BRAIN_LIMIT = { limit: 'brainCount', maximum: 3, reasons: ['plan_limit'] };

const previewAlias = {
  preview: async ({ name }: { name: string }) => ({ alias: name.toLowerCase() }),
};

async function urlShown(container: HTMLElement, path: string) {
  const publicHost = new URL(pageCloudServer()).host;
  await waitFor(() =>
    expect(within(container).getByTestId('web-create-url').textContent).toBe(
      `URL: ${publicHost}${path}`,
    ),
  );
}

async function submitRefused(
  refusal: unknown,
  { canManageBilling }: { canManageBilling: boolean },
) {
  const api = {
    workspaces: { brainAliases: previewAlias },
    brains: {
      create: async () => {
        throw refusal;
      },
    },
  } as unknown as PublicApiClient;
  renderWithI18n(
    <WebCreateBrainDialog
      open
      onOpenChange={() => {}}
      api={api}
      workspaces={[workspace('o1', 'Acme', canManageBilling, null)]}
      onCreated={() => {}}
      onSignedOut={() => {}}
      finalFocus={{ current: null }}
    />,
  );
  const dialog = await screen.findByTestId('web-create-project-dialog');
  await userEvent.fill(within(dialog).getByTestId('web-create-name'), 'Roadmap');
  await urlShown(dialog, '/o1/roadmap');
  await userEvent.click(within(dialog).getByTestId('web-create-submit'));
  return within(dialog).findByTestId('web-create-error');
}

describe('creating a brain at the plan limit', () => {
  async function openAtBrainLimit({ canManageBilling }: { canManageBilling: boolean }) {
    const create = vi.fn();
    const api = {
      workspaces: { brainAliases: previewAlias },
      brains: { create },
    } as unknown as PublicApiClient;
    renderWithI18n(
      <WebCreateBrainDialog
        open
        onOpenChange={() => {}}
        api={api}
        workspaces={[
          {
            ...workspace('o1', 'Acme', canManageBilling, null),
            canCreateBrains: false,
            atBrainLimit: true,
          },
        ]}
        onCreated={() => {}}
        onSignedOut={() => {}}
        finalFocus={{ current: null }}
      />,
    );
    const dialog = await screen.findByTestId('web-create-project-dialog');
    return { dialog, create };
  }

  test("says on opening that the workspace is at its plan's brain limit, and creates nothing", async () => {
    const { dialog, create } = await openAtBrainLimit({ canManageBilling: true });
    const notice = within(dialog).getByTestId('web-create-brain-limit');
    expect(notice.textContent).toBe(
      "This workspace has reached its plan's brain limit. Upgrade the plan to create more. Open Billing",
    );
    expect(within(notice).getByRole('link', { name: 'Open Billing' }).getAttribute('href')).toBe(
      '/o1/~/settings/billing',
    );

    await userEvent.fill(within(dialog).getByTestId('web-create-name'), 'Roadmap');
    const submit = within(dialog).getByTestId('web-create-submit');
    expect(unavailable(submit)).toBe(true);
    await userEvent.keyboard('{Enter}');
    expect(within(dialog).queryByText(NO_PERMISSION)).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  test('tells someone who cannot manage billing at the brain limit to ask a workspace owner', async () => {
    const { dialog } = await openAtBrainLimit({ canManageBilling: false });
    const notice = within(dialog).getByTestId('web-create-brain-limit');
    expect(notice.textContent).toBe(
      "This workspace has reached its plan's brain limit. Ask a workspace owner to upgrade the plan.",
    );
    expect(within(notice).queryByRole('link')).toBeNull();
  });

  test('names the plan brain limit and links a billing manager to the Billing tab', async () => {
    const error = await submitRefused(await createBrainError(409, 'PLAN_LIMIT', BRAIN_LIMIT), {
      canManageBilling: true,
    });
    expect(error.textContent).toBe(
      'This workspace has reached its plan limit of 3 brains. Upgrade the plan to create more. Open Billing',
    );
    expect(within(error).getByRole('link', { name: 'Open Billing' }).getAttribute('href')).toBe(
      '/o1/~/settings/billing',
    );
  });

  test('tells someone who cannot manage billing to ask a workspace owner, without a Billing link', async () => {
    const error = await submitRefused(await createBrainError(409, 'PLAN_LIMIT', BRAIN_LIMIT), {
      canManageBilling: false,
    });
    expect(error.textContent).toBe(
      'This workspace has reached its plan limit of 3 brains. Ask a workspace owner to upgrade the plan.',
    );
    expect(within(error).queryByRole('link')).toBeNull();
  });

  test('tells a billing manager the workspace is read-only and links the Billing tab', async () => {
    const error = await submitRefused(
      await createBrainError(409, 'WORKSPACE_READ_ONLY', { reasons: ['workspace_read_only'] }),
      { canManageBilling: true },
    );
    expect(error.textContent).toBe(
      'This workspace is read-only until it has a subscription. Add a card in Billing to create brains. Open Billing',
    );
    expect(within(error).getByRole('link', { name: 'Open Billing' }).getAttribute('href')).toBe(
      '/o1/~/settings/billing',
    );
  });

  test('tells someone who cannot manage billing that a workspace owner must subscribe, without a Billing link', async () => {
    const error = await submitRefused(await createBrainError(409, 'WORKSPACE_READ_ONLY'), {
      canManageBilling: false,
    });
    expect(error.textContent).toBe(
      'This workspace is read-only until a workspace owner subscribes.',
    );
    expect(within(error).queryByRole('link')).toBeNull();
  });

  test('names a plan limit this build does not know as a limit of the plan', async () => {
    const refusal = await createBrainError(409, 'PLAN_LIMIT', { limit: 'storage', maximum: 100 });
    const error = await submitRefused(refusal, { canManageBilling: true });
    expect(error.textContent).toBe(
      'This workspace has reached a limit of its plan. Upgrade the plan to create more. Open Billing',
    );
  });

  test('asks to check the earlier brain if its creation key conflicts', async () => {
    const error = await submitRefused(await createBrainError(409, 'IDEMPOTENCY_KEY_REUSED'), {
      canManageBilling: true,
    });
    expect(error.textContent).toBe(
      "Couldn't confirm the change. Check the brain's details before trying again.",
    );
  });

  test('asks to check the new URL when the shown one was taken, without a Billing link', async () => {
    const error = await submitRefused(await createBrainError(409, 'ALIAS_TAKEN'), {
      canManageBilling: true,
    });
    expect(error.textContent).toBe(
      'Another brain just took that URL. Check the new URL and create the brain again.',
    );
    expect(within(error).queryByRole('link')).toBeNull();
  });
});

describe('while a brain is being created', () => {
  test('keeps the button busy but enabled, offers Close, says setup continues, and keeps the form filled when the server ends the creation', async () => {
    let settled: 'pending' | 'failed' = 'pending';
    renderWithI18n(
      <WebCreateBrainDialog
        open
        onOpenChange={() => {}}
        api={
          {
            workspaces: { brainAliases: previewAlias },
            brains: {
              create: async ({ alias }: { alias: string }) => ({ id: 'p', brainId: 'p', alias }),
              get: async () => ({ kind: 'cloud', status: settled }),
            },
          } as unknown as PublicApiClient
        }
        workspaces={[workspace('o1', 'Acme', true, null)]}
        onCreated={() => {}}
        onSignedOut={() => {}}
        finalFocus={{ current: null }}
      />,
    );
    const dialogElement = await screen.findByTestId('web-create-project-dialog');
    const dialog = within(dialogElement);
    await userEvent.fill(dialog.getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await urlShown(dialogElement, '/o1/roadmap');
    await userEvent.click(dialog.getByRole('button', { name: 'Create brain' }));

    const submit = dialog.getByTestId('web-create-submit');
    await expect.element(submit).toHaveAttribute('aria-busy', 'true');
    await expect.element(submit).toBeEnabled();
    expect(dialog.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(dialog.getAllByRole('button', { name: 'Close' })).toHaveLength(2);
    await expect
      .element(dialog.getByTestId('web-create-status'), { timeout: 5000 })
      .toHaveTextContent(
        "Setting up Roadmap. You can close this window; Roadmap is already in your workspace, marked as setting up until it's ready.",
      );

    settled = 'failed';
    const error = await dialog.findByTestId('web-create-error', {}, { timeout: 5000 });
    expect(error.textContent).toBe("We couldn't create Roadmap. Try again.");
    expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveProperty('value', 'Roadmap');
    expect(dialog.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(submit.getAttribute('aria-busy')).toBe('false');
  });

  test('says the window can be closed only once the server has taken the creation', async () => {
    const answerCreate = Promise.withResolvers<{ id: string; brainId: string; alias: string }>();
    renderWithI18n(
      <WebCreateBrainDialog
        open
        onOpenChange={() => {}}
        api={
          {
            workspaces: { brainAliases: previewAlias },
            brains: {
              create: (_input: unknown, { signal }: { signal: AbortSignal }) =>
                new Promise((resolve, reject) => {
                  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                  void answerCreate.promise.then(resolve);
                }),
              get: async () => ({ kind: 'cloud', status: 'pending' }),
            },
          } as unknown as PublicApiClient
        }
        workspaces={[workspace('o1', 'Acme', true, null)]}
        onCreated={() => {}}
        onSignedOut={() => {}}
        finalFocus={{ current: null }}
      />,
    );
    const dialogElement = await screen.findByTestId('web-create-project-dialog');
    const dialog = within(dialogElement);
    await userEvent.fill(dialog.getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await urlShown(dialogElement, '/o1/roadmap');
    await userEvent.click(dialog.getByRole('button', { name: 'Create brain' }));
    await act(() => new Promise((resolve) => setTimeout(resolve, CREATION_STATUS_DELAY_MS)));

    expect(dialog.getByTestId('web-create-status').textContent).toBe('');

    answerCreate.resolve({ id: 'p', brainId: 'p', alias: 'roadmap' });
    await expect
      .element(dialog.getByTestId('web-create-status'))
      .toHaveTextContent(
        "Setting up Roadmap. You can close this window; Roadmap is already in your workspace, marked as setting up until it's ready.",
      );
  });
});

describe('a busy answer while a brain is being created', () => {
  test('keeps saying setup continues, reads the status again later and finishes the creation', async () => {
    const finalRead = Promise.withResolvers<Response>();
    const statusAnswers: (() => Response | Promise<Response>)[] = [
      () =>
        Response.json({
          kind: 'cloud',
          id: 'prj_roadmap',
          brainId: 'prj_roadmap',
          status: 'pending',
        }),
      () => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Workspace storage is busy; retry shortly'),
      () => finalRead.promise,
    ];
    let statusReads = 0;
    const statusClient = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'except-outputs',
      fetch: async (input, init) => {
        const url = new URL(new Request(input, init).url);
        if (url.pathname !== '/v1/brains/prj_roadmap')
          return Response.json({ message: 'not routed' }, { status: 404 });
        const answer = statusAnswers[statusReads];
        statusReads += 1;
        if (answer === undefined) throw new Error('status read beyond the answers');
        return answer();
      },
    });
    const onCreated = vi.fn();
    renderWithI18n(
      <WebCreateBrainDialog
        open
        onOpenChange={() => {}}
        api={
          {
            workspaces: { brainAliases: previewAlias },
            brains: {
              create: async ({ alias }: { alias: string }) => ({
                id: 'prj_roadmap',
                brainId: 'prj_roadmap',
                alias,
              }),
              get: statusClient.brains.get,
            },
          } as unknown as PublicApiClient
        }
        workspaces={[workspace('o1', 'Acme', true, null)]}
        onCreated={onCreated}
        onSignedOut={() => {}}
        finalFocus={{ current: null }}
      />,
    );
    const dialogElement = await screen.findByTestId('web-create-project-dialog');
    const dialog = within(dialogElement);
    await userEvent.fill(dialog.getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await urlShown(dialogElement, '/o1/roadmap');
    await userEvent.click(dialog.getByRole('button', { name: 'Create brain' }));

    await expect.poll(() => statusReads, { timeout: 10_000 }).toBe(3);
    await expect
      .element(dialog.getByTestId('web-create-status'))
      .toHaveTextContent(
        "Setting up Roadmap. You can close this window; Roadmap is already in your workspace, marked as setting up until it's ready.",
      );
    expect(dialog.queryByTestId('web-create-error')).toBeNull();

    finalRead.resolve(
      Response.json({
        kind: 'cloud',
        id: 'prj_roadmap',
        brainId: 'prj_roadmap',
        status: 'ready',
      }),
    );
    await waitFor(() =>
      expect(onCreated).toHaveBeenCalledWith(
        expect.objectContaining({ alias: 'roadmap', name: 'Roadmap' }),
      ),
    );
  });
});

describe('pressing Create again while a brain is being created', () => {
  test('sends no second creation', async () => {
    const creates: unknown[] = [];
    renderWithI18n(
      <WebCreateBrainDialog
        open
        onOpenChange={() => {}}
        api={
          {
            workspaces: { brainAliases: previewAlias },
            brains: {
              create: (input: unknown) => {
                creates.push(input);
                return new Promise(() => {});
              },
            },
          } as unknown as PublicApiClient
        }
        workspaces={[workspace('o1', 'Acme', true, null)]}
        onCreated={() => {}}
        onSignedOut={() => {}}
        finalFocus={{ current: null }}
      />,
    );
    const dialogElement = await screen.findByTestId('web-create-project-dialog');
    const dialog = within(dialogElement);
    await userEvent.fill(dialog.getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await urlShown(dialogElement, '/o1/roadmap');
    await userEvent.click(dialog.getByRole('button', { name: 'Create brain' }));
    const creating = await dialog.findByRole('button', { name: 'Creating' });

    await userEvent.click(creating);
    await userEvent.keyboard('{Enter}');

    expect(creates).toHaveLength(1);
  });
});

describe('brain access at creation', () => {
  function renderCreation(workspaces: CatalogWorkspace[]) {
    const create = vi.fn(async ({ alias }: { alias: string }) => ({
      id: 'p',
      brainId: 'p',
      alias,
    }));
    renderWithI18n(
      <WebCreateBrainDialog
        open
        onOpenChange={() => {}}
        api={
          {
            workspaces: { brainAliases: previewAlias },
            brains: { create, get: async () => ({ kind: 'cloud', status: 'ready' }) },
          } as unknown as PublicApiClient
        }
        workspaces={workspaces}
        preferredWorkspaceId={workspaces[0]?.workspaceId}
        onCreated={() => {}}
        onSignedOut={() => {}}
        finalFocus={{ current: null }}
      />,
    );
    return create;
  }

  async function submitCreation(workspaceAlias: string) {
    await userEvent.fill(screen.getByLabelText('Brain name'), 'Roadmap');
    await urlShown(screen.getByRole('dialog'), `/${workspaceAlias}/roadmap`);
    await userEvent.click(screen.getByRole('button', { name: 'Create brain', exact: true }));
  }

  test('creates with Team access by default on Enter in the project name', async () => {
    const create = renderCreation([workspace('o1', 'Acme', true, null)]);
    await userEvent.fill(screen.getByLabelText('Brain name'), 'Roadmap');
    await urlShown(screen.getByRole('dialog'), '/o1/roadmap');
    await userEvent.keyboard('{Enter}');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'o1', audience: 'team' }),
      expect.anything(),
    );
  });

  test('sends the chosen Restricted access to projects.create', async () => {
    const create = renderCreation([workspace('o1', 'Acme', true, null)]);
    await userEvent.click(screen.getByRole('combobox', { name: 'Who has access' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Only people added' }));
    await submitCreation('o1');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'o1', audience: 'restricted' }),
      expect.anything(),
    );
  });

  test('hides access for Personal and restores it with the selected team workspace name', async () => {
    const create = renderCreation([
      workspace('o1', 'Acme', true, null),
      { ...workspace('personal', 'Personal', true, null), kind: 'personal' },
      workspace('o2', 'Design', true, null),
    ]);
    await userEvent.click(screen.getByRole('combobox', { name: 'Who has access' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Only people added' }));
    await userEvent.click(screen.getByRole('combobox', { name: 'Workspace' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Personal', exact: true }));
    expect(screen.queryByRole('combobox', { name: 'Who has access' })).toBeNull();
    await submitCreation('personal');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'personal', audience: 'restricted' }),
      expect.anything(),
    );
    await userEvent.click(screen.getByRole('combobox', { name: 'Workspace' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Design', exact: true }));
    await userEvent.click(screen.getByRole('combobox', { name: 'Who has access' }));
    await screen.findByRole('option', { name: 'Everyone in Design' });
  });

  test('creates a restricted brain without offering access in a workspace of a kind this version does not know', async () => {
    const create = renderCreation([{ ...workspace('lab', 'Lab', true, null), kind: 'enterprise' }]);
    expect(screen.queryByRole('combobox', { name: 'Who has access' })).toBeNull();
    await submitCreation('lab');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'lab', audience: 'restricted' }),
      expect.anything(),
    );
  });

  test('creates a private project when Personal is the initial workspace', async () => {
    const create = renderCreation([
      { ...workspace('personal', 'Sarah', true, null), kind: 'personal' },
    ]);
    expect(screen.queryByRole('combobox', { name: 'Who has access' })).toBeNull();
    await submitCreation('personal');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'personal', audience: 'restricted' }),
      expect.anything(),
    );
  });
});

interface CreateRequest {
  readonly workspaceId: string;
  readonly name: unknown;
  readonly alias: unknown;
}

interface PreviewHold {
  readonly reached: Promise<void>;
  release(): void;
}

function untilReleased(gate: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    void gate.then(resolve);
  });
}

function cloudApi() {
  const creates: CreateRequest[] = [];
  const taken = new Set<string>();
  const claimedFirst = new Set<string>();
  const unansweredFirst = new Set<string>();
  const previewAnswers: (() => Response)[] = [];
  const createAnswers: (() => Response | Promise<Response>)[] = [];
  let previewHold: { readonly reach: () => void; readonly gate: Promise<void> } | null = null;
  const holdPreview = (): PreviewHold => {
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    previewHold = { reach: reached.resolve, gate: gate.promise };
    return { reached: reached.promise, release: gate.resolve };
  };
  const free = (base: string) => {
    for (let suffix = 1; ; suffix += 1) {
      const alias = suffix === 1 ? base : `${base}-${suffix}`;
      if (!taken.has(alias)) return alias;
    }
  };
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example',
    validation: 'except-outputs',
    fetch: async (input, init = {}) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const preview = /^\/v1\/workspaces\/[^/]+\/brain-aliases\/preview$/.exec(url.pathname);
      if (request.method === 'GET' && preview !== null) {
        const hold = previewHold;
        previewHold = null;
        if (hold !== null) {
          hold.reach();
          await untilReleased(hold.gate, request.signal);
        }
        const answer = previewAnswers.shift();
        if (answer !== undefined) return answer();
        return Response.json({ alias: free(String(url.searchParams.get('name')).toLowerCase()) });
      }
      const create = /^\/v1\/workspaces\/(?<workspaceId>[^/]+)\/brains$/.exec(url.pathname);
      if (request.method === 'POST' && create?.groups !== undefined) {
        const body: { name?: unknown; alias?: unknown } = await request.json();
        creates.push({
          workspaceId: create.groups.workspaceId,
          name: body.name,
          alias: body.alias,
        });
        const answer = createAnswers.shift();
        if (answer !== undefined) return answer();
        if (typeof body.alias === 'string' && unansweredFirst.delete(body.alias)) {
          taken.add(body.alias);
          throw new TypeError('Failed to fetch');
        }
        if (typeof body.alias === 'string' && claimedFirst.delete(body.alias)) {
          taken.add(body.alias);
          return publicApiError(409, 'ALIAS_TAKEN', 'Alias conflicts with an existing project');
        }
        return Response.json(
          {
            kind: 'cloud',
            id: 'prj_new',
            brainId: 'prj_new',
            alias: body.alias,
            status: 'pending',
          },
          { status: 201 },
        );
      }
      if (url.pathname === '/v1/brains/prj_new') {
        return Response.json({
          kind: 'cloud',
          id: 'prj_new',
          brainId: 'prj_new',
          status: 'ready',
        });
      }
      return Response.json({ message: 'not routed' }, { status: 404 });
    },
  });
  return {
    api,
    creates,
    taken,
    claimedFirst,
    unansweredFirst,
    previewAnswers,
    createAnswers,
    holdPreview,
  };
}

interface Created {
  readonly workspace: CatalogWorkspace;
  readonly alias: string;
  readonly name: string;
}

function createdAt(path: string) {
  const [, workspace, alias] = path.split('/');
  return expect.objectContaining({
    workspace: expect.objectContaining({ alias: workspace }),
    alias,
  });
}

function OpenedFromButton({
  api,
  workspaces,
  onCreated,
  onPermissionRefused,
}: {
  api: PublicApiClient;
  workspaces: readonly CatalogWorkspace[];
  onCreated: (created: Created) => void;
  onPermissionRefused: () => void;
}) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button ref={opener} onClick={() => setOpen(true)}>
        Open the dialog
      </Button>
      <WebCreateBrainDialog
        open={open}
        onOpenChange={setOpen}
        api={api}
        workspaces={workspaces}
        onCreated={onCreated}
        onPermissionRefused={onPermissionRefused}
        onSignedOut={() => {}}
        finalFocus={opener}
      />
    </>
  );
}

async function openFromButton(workspaces: readonly CatalogWorkspace[]) {
  const cloud = cloudApi();
  const onCreated = vi.fn<(created: Created) => void>();
  const onPermissionRefused = vi.fn<() => void>();
  const opened = (shown: readonly CatalogWorkspace[]) => (
    <OpenedFromButton
      api={cloud.api}
      workspaces={shown}
      onCreated={onCreated}
      onPermissionRefused={onPermissionRefused}
    />
  );
  const view = renderWithI18n(opened(workspaces));
  const opener = screen.getByRole('button', { name: 'Open the dialog' });
  await userEvent.click(opener);
  const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
  const showWorkspaces = (shown: readonly CatalogWorkspace[]) => view.rerender(opened(shown));
  return { ...cloud, opener, dialog, onCreated, onPermissionRefused, showWorkspaces };
}

describe('the Create new brain dialog opened from a button', () => {
  test('is named Create new brain, has no description, and starts on the brain name', async () => {
    const { dialog } = await openFromButton([workspace('a', 'Acme', true, null)]);

    expect(screen.getByRole('dialog', { name: 'Create new brain', description: '' })).toBe(dialog);
    await expect.element(within(dialog).getByRole('textbox', { name: 'Brain name' })).toHaveFocus();
  });

  test('keeps Tab and Shift+Tab among its own controls', async () => {
    const { dialog } = await openFromButton([
      workspace('a', 'Acme', true, null),
      workspace('b', 'Research', false, null),
    ]);
    const inside = within(dialog);
    const name = inside.getByRole('textbox', { name: 'Brain name' });
    await expect.element(name).toHaveFocus();

    const expectedForward = [
      inside.getByRole('textbox', { name: /^Description/ }),
      inside.getByRole('combobox', { name: 'Who has access' }),
      inside.getByRole('button', { name: 'Cancel' }),
      inside.getByRole('button', { name: 'Close' }),
      inside.getByRole('combobox', { name: 'Workspace' }),
      name,
    ];
    const forward: (Element | null)[] = [];
    for (let step = 0; step < expectedForward.length; step += 1) {
      await userEvent.tab();
      await expect.element(expectedForward[step]).toHaveFocus();
      forward.push(document.activeElement);
    }
    await userEvent.tab({ shift: true });
    await expect.element(expectedForward[4]).toHaveFocus();

    expect(forward).toEqual(expectedForward);
    expect(document.activeElement).toBe(expectedForward[4]);
  });

  test.each([
    { how: 'Escape', close: () => userEvent.keyboard('{Escape}') },
    {
      how: 'Cancel',
      close: () => userEvent.click(screen.getByRole('button', { name: 'Cancel' })),
    },
  ])('closes on $how and returns focus to the button that opened it', async ({ close }) => {
    const { opener, dialog } = await openFromButton([workspace('a', 'Acme', true, null)]);
    await expect.element(within(dialog).getByRole('textbox', { name: 'Brain name' })).toHaveFocus();

    await close();

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await expect.element(opener).toHaveFocus();
  });

  test('starts on the workspace used most recently, offers each workspace, and creates the brain in the one chosen', async () => {
    const { dialog, creates, onCreated } = await openFromButton([
      workspace('acme', 'Acme', false, new Date(10).toISOString()),
      workspace('research', 'Research', true, new Date(20).toISOString()),
    ]);
    const select = within(dialog).getByRole('combobox', { name: 'Workspace' });
    expect(select.textContent).toBe('Research');

    await userEvent.click(select);
    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['Acme', 'Research']);
    await userEvent.click(screen.getByRole('option', { name: 'Acme' }));
    await waitFor(() => expect(select.textContent).toBe('Acme'));
    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await urlShown(dialog, '/acme/roadmap');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAt('/acme/roadmap/')));
    expect(creates).toEqual([{ workspaceId: 'acme', name: 'Roadmap', alias: 'roadmap' }]);
  });

  test('shows the URL the server picks for the name and creates the brain there', async () => {
    const { dialog, creates, onCreated, taken } = await openFromButton([
      workspace('acme', 'Acme', true, null),
    ]);
    taken.add('roadmap');
    const create = within(dialog).getByRole('button', { name: 'Create brain' });
    expect(within(dialog).getByTestId('web-create-url').textContent).not.toContain('roadmap');

    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await urlShown(dialog, '/acme/roadmap-2');
    await userEvent.click(create);

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAt('/acme/roadmap-2/')));
    expect(creates).toEqual([{ workspaceId: 'acme', name: 'Roadmap', alias: 'roadmap-2' }]);
  });

  test('shows the next URL instead of creating the brain elsewhere when another brain takes the shown one first', async () => {
    const { dialog, creates, onCreated, claimedFirst } = await openFromButton([
      workspace('acme', 'Acme', true, null),
    ]);
    claimedFirst.add('roadmap');
    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await urlShown(dialog, '/acme/roadmap');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    expect((await within(dialog).findByTestId('web-create-error')).textContent).toBe(
      'Another brain just took that URL. Check the new URL and create the brain again.',
    );
    await urlShown(dialog, '/acme/roadmap-2');
    expect(onCreated).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAt('/acme/roadmap-2/')));
    expect(creates.map(({ alias }) => alias)).toEqual(['roadmap', 'roadmap-2']);
  });

  test('explains how to enable browser storage before sending a create', async ({
    onTestFinished,
  }) => {
    bindPageAccount('usr_a');
    onTestFinished(resetPageAccountForTests);
    const { dialog, creates } = await openFromButton([workspace('acme', 'Acme', true, null)]);
    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Atlas');
    await urlShown(dialog, '/acme/atlas');
    const blocked = vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    onTestFinished(() => blocked.mockRestore());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Browser storage is unavailable. Allow this site to store data or free up space, then try again.',
    );
    expect(creates).toEqual([]);
  });

  test('links Billing only from the brain limit notice when the workspace reaches its limit after an unrelated failure', async () => {
    const acme = workspace('acme', 'Acme', true, null);
    const { dialog, unansweredFirst, showWorkspaces } = await openFromButton([acme]);
    unansweredFirst.add('atlas');
    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Atlas');
    await urlShown(dialog, '/acme/atlas');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));
    const error = await within(dialog).findByTestId('web-create-error');
    expect(error.textContent).toBe("We couldn't create Atlas. Try again.");

    showWorkspaces([{ ...acme, canCreateBrains: false, atBrainLimit: true }]);

    const notice = await within(dialog).findByTestId('web-create-brain-limit');
    expect(within(notice).getByRole('link', { name: 'Open Billing' })).toBeTruthy();
    expect(within(dialog).getByTestId('web-create-error')).toBe(error);
    expect(within(error).queryByRole('link')).toBeNull();
    expect(within(dialog).getAllByRole('link', { name: 'Open Billing' })).toHaveLength(1);
  });

  test('keeps the URL of a creation that got no answer, so trying again finishes that creation', async () => {
    const { dialog, creates, onCreated, unansweredFirst, onPermissionRefused } =
      await openFromButton([workspace('acme', 'Acme', true, null)]);
    unansweredFirst.add('atlas');
    const name = within(dialog).getByRole('textbox', { name: 'Brain name' });
    await userEvent.fill(name, 'Atlas');
    await urlShown(dialog, '/acme/atlas');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));
    expect((await within(dialog).findByTestId('web-create-error')).textContent).toBe(
      "We couldn't create Atlas. Try again.",
    );

    await userEvent.fill(name, 'Atlases');
    await urlShown(dialog, '/acme/atlases');
    await userEvent.fill(name, 'Atlas');
    await urlShown(dialog, '/acme/atlas');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAt('/acme/atlas/')));
    expect(creates.map(({ alias }) => alias)).toEqual(['atlas', 'atlas']);
    expect(onPermissionRefused).not.toHaveBeenCalled();
  });

  test('creates the brain at the checked URL when Enter was pressed while the URL was being checked', async () => {
    const { dialog, creates, onCreated, holdPreview } = await openFromButton([
      workspace('acme', 'Acme', true, null),
    ]);
    const preview = holdPreview();
    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await preview.reached;
    expect(within(dialog).getByTestId('web-create-url').textContent).toContain('Checking the URL');

    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url-announcement').textContent).toBe(
        'Checking the URL',
      ),
    );
    expect(creates).toEqual([]);

    preview.release();

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAt('/acme/roadmap/')));
    expect(creates).toEqual([{ workspaceId: 'acme', name: 'Roadmap', alias: 'roadmap' }]);
  });

  test('creates nothing for an Enter pressed before a failed URL check, and creates once when pressed after the retry', async () => {
    const { dialog, creates, onCreated, holdPreview, previewAnswers } = await openFromButton([
      workspace('acme', 'Acme', true, null),
    ]);
    const preview = holdPreview();
    previewAnswers.push(() => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable'));
    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await preview.reached;
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url-announcement').textContent).toBe(
        'Checking the URL',
      ),
    );

    preview.release();
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Try again' }));
    await urlShown(dialog, '/acme/roadmap');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAt('/acme/roadmap/')));
    expect(creates).toEqual([{ workspaceId: 'acme', name: 'Roadmap', alias: 'roadmap' }]);
  });

  test('drops an Enter pressed while the URL was being checked once the name changes', async () => {
    const { dialog, creates, onCreated, holdPreview } = await openFromButton([
      workspace('acme', 'Acme', true, null),
    ]);
    const name = within(dialog).getByRole('textbox', { name: 'Brain name' });
    const first = holdPreview();
    await userEvent.fill(name, 'Roadmap');
    await first.reached;
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url-announcement').textContent).toBe(
        'Checking the URL',
      ),
    );

    const second = holdPreview();
    await userEvent.type(name, 's');
    await second.reached;

    expect(within(dialog).getByTestId('web-create-url').textContent).toContain('Checking the URL');
    expect(within(dialog).getByTestId('web-create-url-announcement').textContent).toBe('');
    second.release();
    await urlShown(dialog, '/acme/roadmaps');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAt('/acme/roadmaps/')));
    expect(creates).toEqual([{ workspaceId: 'acme', name: 'Roadmaps', alias: 'roadmaps' }]);
  });

  test('drops an Enter pressed while the URL was being checked once the description changes', async () => {
    const { dialog, creates, onCreated, holdPreview } = await openFromButton([
      workspace('acme', 'Acme', true, null),
    ]);
    const first = holdPreview();
    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await first.reached;
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url-announcement').textContent).toBe(
        'Checking the URL',
      ),
    );

    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /^Description/ }),
      'Plans for the quarter',
    );
    first.release();
    await urlShown(dialog, '/acme/roadmap');
    const later = holdPreview();
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Brain name' }), 's');
    await later.reached;
    expect(creates).toEqual([]);

    later.release();
    await urlShown(dialog, '/acme/roadmaps');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAt('/acme/roadmaps/')));
    expect(creates).toEqual([{ workspaceId: 'acme', name: 'Roadmaps', alias: 'roadmaps' }]);
  });

  test('creates the brain when Enter is pressed in the Description box', async () => {
    const { dialog, onCreated } = await openFromButton([workspace('acme', 'Acme', true, null)]);
    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await urlShown(dialog, '/acme/roadmap');
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /^Description/ }),
      'Plans for the quarter{Enter}',
    );
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAt('/acme/roadmap/')));
  });

  test('says the person may not create brains when the URL check is refused, with no retry, reads the workspace permissions again, and offers Create once a later check succeeds', async () => {
    const { dialog, previewAnswers, creates, onPermissionRefused } = await openFromButton([
      workspace('acme', 'Acme', true, null),
    ]);
    previewAnswers.push(() => publicApiError(403, 'FORBIDDEN', 'Forbidden'));
    const name = within(dialog).getByRole('textbox', { name: 'Brain name' });
    await userEvent.fill(name, 'Roadmap');

    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toBe(NO_PERMISSION),
    );
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(
      within(dialog).getByRole('button', { name: 'Create brain' }).hasAttribute('disabled'),
    ).toBe(true);
    expect(onPermissionRefused).toHaveBeenCalledTimes(1);

    await userEvent.keyboard('{Enter}');

    expect(creates).toEqual([]);

    await userEvent.type(name, 's');
    await urlShown(dialog, '/acme/roadmaps');
    expect(unavailable(within(dialog).getByRole('button', { name: 'Create brain' }))).toBe(false);
  });

  test('keeps Create unavailable while the URL could not be checked, checks again on Try again and keeps focus on the brain name', async () => {
    const { dialog, previewAnswers, onPermissionRefused } = await openFromButton([
      workspace('acme', 'Acme', true, null),
    ]);
    previewAnswers.push(() => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable'));
    const name = within(dialog).getByRole('textbox', { name: 'Brain name' });
    await userEvent.fill(name, 'Roadmap');
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    expect(
      within(dialog).getByRole('button', { name: 'Create brain' }).hasAttribute('disabled'),
    ).toBe(true);

    await userEvent.click(retry);

    await expect.element(name).toHaveFocus();
    await urlShown(dialog, '/acme/roadmap');
    expect(onPermissionRefused).not.toHaveBeenCalled();
  });

  test('drops the taken-URL message once the name changes', async () => {
    const { dialog, claimedFirst } = await openFromButton([workspace('acme', 'Acme', true, null)]);
    claimedFirst.add('roadmap');
    const name = within(dialog).getByRole('textbox', { name: 'Brain name' });
    await userEvent.fill(name, 'Roadmap');
    await urlShown(dialog, '/acme/roadmap');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));
    expect(await within(dialog).findByTestId('web-create-error')).toBeTruthy();

    await userEvent.fill(name, 'Planning');
    await urlShown(dialog, '/acme/planning');
    expect(within(dialog).queryByTestId('web-create-error')).toBeNull();
  });

  test('asks for a shorter name instead of checking the URL of a name over 120 characters', async () => {
    const { dialog } = await openFromButton([workspace('acme', 'Acme', true, null)]);
    const create = within(dialog).getByRole('button', { name: 'Create brain' });
    await userEvent.fill(
      within(dialog).getByRole('textbox', { name: 'Brain name' }),
      'a'.repeat(121),
    );

    expect((await within(dialog).findByTestId('web-create-name-error')).textContent).toBe(
      'Keep the name to 120 characters or fewer.',
    );
    await expect
      .element(within(dialog).getByRole('textbox', { name: 'Brain name' }))
      .toHaveAccessibleDescription('Keep the name to 120 characters or fewer.');
    expect(within(dialog).getByTestId('web-create-url-announcement').textContent).toBe('');
    expect(within(dialog).queryByTestId('web-create-url')).toBeNull();
    expect(create.hasAttribute('disabled')).toBe(true);
  });
});

describe('a workspace that refuses brain creation', () => {
  test('Enter keeps Brain name focused while creating and lets you edit it immediately after refusal', async () => {
    const { dialog, createAnswers } = await openFromButton([
      workspace('acme', 'Acme', false, null),
    ]);
    const reply = Promise.withResolvers<Response>();
    createAnswers.push(() => reply.promise);
    const form = within(dialog);
    const name = form.getByRole('textbox', { name: 'Brain name' });
    await userEvent.fill(name, 'Journal');
    await urlShown(dialog, '/acme/journal');
    await expect.element(name).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await form.findByRole('button', { name: 'Creating' });
    expect.soft(dialog.querySelector(':focus')).toBe(name);
    await userEvent.keyboard('x');
    expect(name).toHaveValue('Journal');
    await userEvent.click(name, { force: true });
    expect.soft(dialog.querySelector(':focus')).toBe(name);

    reply.resolve(publicApiError(403, 'FORBIDDEN', 'Forbidden'));
    await expect.element(form.getByTestId('web-create-url')).toHaveTextContent(NO_PERMISSION);
    expect.soft(dialog.querySelector(':focus')).toBe(name);
    await userEvent.keyboard('{End}s');
    expect(name).toHaveValue('Journals');
  });

  async function refusedAfterCheck(workspaces: readonly CatalogWorkspace[], path: string) {
    const opened = await openFromButton(workspaces);
    opened.createAnswers.push(() => publicApiError(403, 'FORBIDDEN', 'Forbidden'));
    const name = within(opened.dialog).getByRole('textbox', { name: 'Brain name' });
    await userEvent.fill(name, 'Roadmap');
    await urlShown(opened.dialog, path);
    const create = within(opened.dialog).getByRole('button', { name: 'Create brain' });
    await userEvent.click(create);
    await waitFor(() =>
      expect(within(opened.dialog).getByTestId('web-create-url').textContent).toBe(NO_PERMISSION),
    );
    return { ...opened, name, create };
  }

  test('stops offering Create once the server refuses a creation whose URL was checked, keeping the name', async () => {
    const { dialog, name, create, creates, onPermissionRefused } = await refusedAfterCheck(
      [workspace('acme', 'Acme', false, null)],
      '/acme/roadmap',
    );

    expect(unavailable(create)).toBe(true);
    await expect.element(create).toHaveFocus();
    await expect.element(create).toHaveAccessibleDescription(NO_PERMISSION);
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    await expect.element(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.keyboard('{Tab}');
    await expect.element(create).toHaveFocus();
    expect(name).toHaveProperty('value', 'Roadmap');
    expect(within(dialog).getByTestId('web-create-url-announcement').textContent).toBe(
      NO_PERMISSION,
    );
    expect(onPermissionRefused).toHaveBeenCalledTimes(1);

    await userEvent.click(create, { force: true });
    await userEvent.click(name);
    await userEvent.keyboard('{Enter}');

    expect(within(dialog).queryByRole('button', { name: 'Creating' })).toBeNull();
    expect(creates).toEqual([{ workspaceId: 'acme', name: 'Roadmap', alias: 'roadmap' }]);
  });

  test('offers Create again only once the workspace permissions, read again, allow it', async () => {
    const acme = workspace('acme', 'Acme', false, null);
    const { dialog, create, creates, onCreated, showWorkspaces } = await refusedAfterCheck(
      [acme],
      '/acme/roadmap',
    );

    showWorkspaces([{ ...acme, canCreateBrains: false }]);
    expect(within(dialog).getByTestId('web-create-url').textContent).toBe(NO_PERMISSION);
    expect(unavailable(create)).toBe(true);

    showWorkspaces([{ ...acme, canCreateBrains: true }]);
    await waitFor(() => expect(unavailable(create)).toBe(false));
    await userEvent.click(create);

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdAt('/acme/roadmap/')));
    expect(creates.map(({ alias }) => alias)).toEqual(['roadmap', 'roadmap']);
  });

  test('keeps Create stopped in the refusing workspace while another workspace still allows it', async () => {
    const { dialog, create, creates } = await refusedAfterCheck(
      [
        workspace('acme', 'Acme', false, new Date(2).toISOString()),
        workspace('lab', 'Lab', false, new Date(1).toISOString()),
      ],
      '/acme/roadmap',
    );

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Workspace' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Lab' }));
    await urlShown(dialog, '/lab/roadmap');
    expect(unavailable(create)).toBe(false);

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Workspace' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Acme' }));
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toBe(NO_PERMISSION),
    );
    expect(unavailable(create)).toBe(true);
    expect(creates.map(({ workspaceId }) => workspaceId)).toEqual(['acme']);
  });

  test('offers no Create in a workspace whose permissions do not allow it, even when another one does', async () => {
    const { dialog, creates } = await openFromButton([
      { ...workspace('acme', 'Acme', false, new Date(2).toISOString()), canCreateBrains: false },
      workspace('lab', 'Lab', false, new Date(1).toISOString()),
    ]);
    const create = within(dialog).getByRole('button', { name: 'Create brain' });
    expect(within(dialog).getByTestId('web-create-url').textContent).toBe(NO_PERMISSION);
    await expect.element(create).toHaveAccessibleDescription(NO_PERMISSION);
    await expect
      .element(within(dialog).getByRole('textbox', { name: 'Brain name' }))
      .toHaveAccessibleDescription(NO_PERMISSION);

    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');

    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toBe(NO_PERMISSION),
    );
    expect(unavailable(create)).toBe(true);
    await userEvent.keyboard('{Enter}');
    expect(creates).toEqual([]);

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Workspace' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Lab' }));
    await urlShown(dialog, '/lab/roadmap');
    expect(unavailable(create)).toBe(false);
  });
});

describe('a creation handed off at the 201', () => {
  test('hands the accepted brain to the caller once and stops waiting for its setup', async () => {
    const statusReads = vi.fn(async () => ({ kind: 'cloud', status: 'pending' }));
    const onAccepted = vi.fn(() => true);
    const onCreated = vi.fn();
    renderWithI18n(
      <WebCreateBrainDialog
        open
        onOpenChange={() => {}}
        api={
          {
            workspaces: { brainAliases: previewAlias },
            brains: {
              create: async () => ({
                kind: 'cloud',
                id: 'brain-roadmap',
                brainId: 'brain-roadmap',
                alias: 'roadmap',
                status: 'pending',
              }),
              get: statusReads,
            },
          } as unknown as PublicApiClient
        }
        workspaces={[workspace('o1', 'Acme', true, null)]}
        onCreated={onCreated}
        onAccepted={onAccepted}
        onSignedOut={() => {}}
        finalFocus={{ current: null }}
      />,
    );
    const dialogElement = await screen.findByTestId('web-create-project-dialog');
    const dialog = within(dialogElement);
    await userEvent.fill(dialog.getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await urlShown(dialogElement, '/o1/roadmap');
    await userEvent.click(dialog.getByRole('button', { name: 'Create brain' }));

    await waitFor(() => expect(onAccepted).toHaveBeenCalledTimes(1));
    expect(onAccepted).toHaveBeenCalledWith({
      brainId: 'brain-roadmap',
      alias: 'roadmap',
      description: '',
      workspace: expect.objectContaining({ workspaceId: 'o1', alias: 'o1' }),
      name: 'Roadmap',
      audience: 'team',
    });
    await expect.element(dialog.getByRole('button', { name: 'Create brain' })).toBeEnabled();
    expect(dialog.getByTestId('web-create-status').textContent).toBe('');
    expect(onCreated).not.toHaveBeenCalled();
    expect(statusReads).not.toHaveBeenCalled();
  });

  test('keeps waiting for setup, and opens the brain once it is ready, when the caller refuses the hand-off', async () => {
    const answer = Promise.withResolvers<{ kind: 'cloud'; status: string }>();
    const statusReads = vi.fn(() => answer.promise);
    const onAccepted = vi.fn(() => false);
    const onCreated = vi.fn();
    renderWithI18n(
      <WebCreateBrainDialog
        open
        onOpenChange={() => {}}
        api={
          {
            workspaces: { brainAliases: previewAlias },
            brains: {
              create: async () => ({
                kind: 'cloud',
                id: 'brain-roadmap',
                brainId: 'brain-roadmap',
                alias: 'roadmap',
                status: 'pending',
              }),
              get: statusReads,
            },
          } as unknown as PublicApiClient
        }
        workspaces={[workspace('o1', 'Acme', true, null)]}
        onCreated={onCreated}
        onAccepted={onAccepted}
        onSignedOut={() => {}}
        finalFocus={{ current: null }}
      />,
    );
    const dialogElement = await screen.findByTestId('web-create-project-dialog');
    const dialog = within(dialogElement);
    await userEvent.fill(dialog.getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await urlShown(dialogElement, '/o1/roadmap');
    await userEvent.click(dialog.getByRole('button', { name: 'Create brain' }));

    await waitFor(() => expect(statusReads).toHaveBeenCalled());
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onCreated).not.toHaveBeenCalled();
    answer.resolve({ kind: 'cloud', status: 'ready' });

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ alias: 'roadmap' }));
  });
});

describe("a new brain's description", () => {
  function openDialog(prefill: { name: string; description: string } | null = null) {
    const create = vi.fn(async () => ({
      kind: 'cloud',
      id: 'p',
      brainId: 'p',
      alias: 'roadmap',
      status: 'ready',
    }));
    const api = {
      workspaces: { brainAliases: previewAlias },
      brains: { create, get: async () => ({ kind: 'cloud', status: 'ready' }) },
    } as unknown as PublicApiClient;
    renderWithI18n(
      <WebCreateBrainDialog
        open
        onOpenChange={() => {}}
        api={api}
        workspaces={[workspace('o1', 'Acme', true, null)]}
        onCreated={() => {}}
        onSignedOut={() => {}}
        finalFocus={{ current: null }}
        prefill={prefill === null ? null : { ...prefill, audience: 'team' }}
      />,
    );
    return { create };
  }

  test('is sent with the new brain, its line breaks folded and its ends trimmed', async () => {
    const { create } = openDialog();
    const dialog = await screen.findByTestId('web-create-project-dialog');
    await userEvent.fill(within(dialog).getByTestId('web-create-name'), 'Roadmap');
    await urlShown(dialog, '/o1/roadmap');
    const description = within(dialog).getByRole('textbox', { name: /^Description/ });
    await userEvent.fill(description, '  Plans for\nthe next quarter ');
    await userEvent.click(within(dialog).getByTestId('web-create-submit'));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Roadmap', description: 'Plans for the next quarter' }),
        expect.anything(),
      ),
    );
  });

  test('over 300 characters shows the limit under the field and creates nothing', async () => {
    const { create } = openDialog();
    const dialog = await screen.findByTestId('web-create-project-dialog');
    await userEvent.fill(within(dialog).getByTestId('web-create-name'), 'Roadmap');
    await urlShown(dialog, '/o1/roadmap');
    const description = within(dialog).getByRole('textbox', { name: /^Description/ });
    await userEvent.fill(description, 'a'.repeat(301));
    expect(
      await within(dialog).findByText('Keep the description to 300 characters or fewer.'),
    ).toBeVisible();
    expect(description).toHaveAttribute('aria-invalid', 'true');
    expect(unavailable(within(dialog).getByTestId('web-create-submit'))).toBe(true);
    await userEvent.keyboard('{Enter}');
    expect(create).not.toHaveBeenCalled();
  });

  test('is kept when a failed creation is created again', async () => {
    openDialog({ name: 'Roadmap', description: 'Plans for the next quarter' });
    const dialog = await screen.findByTestId('web-create-project-dialog');
    expect(within(dialog).getByRole('textbox', { name: /^Description/ })).toHaveValue(
      'Plans for the next quarter',
    );
  });
});
