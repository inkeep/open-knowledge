import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const tabs = vi.hoisted(() => ({
  open: [] as string[],
  retargeted: [] as Array<[string, string]>,
}));

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  callBrainSkills: (operation: string, { body }: { body?: unknown } = {}) =>
    fetch(`brain:${operation}`, { body: JSON.stringify(body) }),
}));
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildSkillHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('@/components/ManagedArtifactProperties', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ManagedArtifactProperties')>()),
  useManagedArtifactRetarget: () => (from: string, to: string) => {
    tabs.retargeted.push([from, to]);
  },
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      openTabs: tabs.open,
      closeDocument: () => {},
      closeTabs: () => {},
      providerPool: null,
    }),
  };
});

const { TooltipProvider } = await import('@/components/ui/tooltip');
const { ContextMenu, ContextMenuContent, ContextMenuTrigger } = await import(
  './ui/base-context-menu'
);
const { bindBrowserBrainPrincipal, brainCapabilities, setBrowserBrainId } = await import(
  '@/lib/brain-capabilities'
);
const { brainPrincipalFor } = await import('@/lib/brain-role-principal.test-helper');
const { switchBrainScope } = await import('@/lib/brain-scope');
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { SkillEditorActions } = await import('./SkillEditorActions');
const { SkillContextMenuItems } = await import('./skill-actions');
const { useReconcileSkillTabs } = await import('@/hooks/use-reconcile-skill-tabs');
const { emitDocumentsChanged, emitSkillsChanged } = await import('@/lib/documents-events');
type SkillActions = import('./skill-actions').SkillActions;

const claudeSkill: SkillsListEntry = {
  name: 'release-notes',
  scope: 'project',
  path: '.claude/skills/release-notes/SKILL.md',
  installed: true,
  hosts: ['claude'],
};
const movedSkill: SkillsListEntry = {
  ...claudeSkill,
  path: '.agents/skills/release-notes/SKILL.md',
  hosts: ['agents', 'claude'],
  symlinkedHosts: ['claude'],
};
const identicalCopies: SkillsListEntry = {
  ...claudeSkill,
  path: '.agents/skills/release-notes/SKILL.md',
  hosts: ['agents', 'claude'],
};

interface InstallCall {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

const originalFetch = globalThis.fetch;
let listed: SkillsListEntry[] = [];
let answerInstall: () => Promise<Response> = async () => Response.json({});
const installs: InstallCall[] = [];

function installed(hosts: string[]): Response {
  return Response.json({
    name: 'release-notes',
    hosts,
    scripts: false,
    warnings: [],
    warningCodes: [],
  });
}

beforeEach(() => {
  listed = [claudeSkill];
  installs.length = 0;
  tabs.open = [];
  tabs.retargeted = [];
  answerInstall = async () => installed(['agents', 'claude']);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'brain:moveToAgents') {
      installs.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return answerInstall();
    }
    return Response.json({ skills: listed, truncated: false });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
});

function renderToolbarAs(
  role: 'viewer' | 'editor',
  skill: Pick<SkillsListEntry, 'scope' | 'name'>,
) {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  renderWithI18n(
    <TooltipProvider>
      <SkillEditorActions scope={skill.scope} name={skill.name} />
    </TooltipProvider>,
  );
}

const globalSkill: SkillsListEntry = { ...claudeSkill, scope: 'global' };
const GLOBAL_MOVE = '/v1/local/device/skills/release-notes/move-to-agents';

function serveGlobalSkill() {
  listed = [];
  const endpoint = serveDeviceSkills([
    deviceSkill('release-notes', {
      path: '.claude/skills/release-notes/SKILL.md',
      hosts: ['claude'],
    }),
  ]);
  return {
    answerMove: (answer: () => Response | Promise<Response>) =>
      endpoint.answerLocal('device.skills.moveToAgents', answer),
    moves: () =>
      endpoint.requests
        .filter(({ method }) => method === 'POST')
        .map(({ url }) => `${url.pathname}${url.search}`),
  };
}

function globalMoved(): Response {
  return Response.json({
    path: '.agents/skills/release-notes/SKILL.md',
    moved: true,
    symlinkedHosts: ['claude'],
  });
}

function globalRefused(message: string, reason: string, type: string): Response {
  return Response.json(
    { defined: true, code: 'CONFLICT', message, data: { reason, type } },
    { status: 409 },
  );
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deferred(): { promise: Promise<Response>; settle: (answer: Response | Error) => void } {
  let settle: (answer: Response | Error) => void = () => {};
  const promise = new Promise<Response>((resolve, reject) => {
    settle = (answer) => (answer instanceof Error ? reject(answer) : resolve(answer));
  });
  return { promise, settle };
}

describe('Move to .agents in the skill toolbar', () => {
  test('moves a skill out of .claude/skills, showing Moving until the move lands', async () => {
    const pending = deferred();
    answerInstall = () => pending.promise;
    renderToolbarAs('editor', claudeSkill);

    expect(await screen.findByRole('img', { name: 'In .claude/skills' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Move to .agents' }));

    const moving = await screen.findByRole('button', { name: /Moving to \.agents/ });
    expect(moving).toHaveAttribute('aria-disabled', 'true');
    expect(installs).toEqual([
      {
        url: 'brain:moveToAgents',
        body: { scope: 'project', name: 'release-notes', source: 'agents' },
      },
    ]);

    listed = [movedSkill];
    pending.settle(installed(['agents', 'claude']));

    expect(
      await screen.findByRole('img', { name: 'In .agents/skills, .claude/skills' }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Move.* to \.agents/ })).toBeNull();
    expect(installs).toHaveLength(1);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'New file in this skill' })).toHaveFocus(),
    );
  });

  test.each([
    {
      refusal: 'a different skill already holds the name in .agents',
      status: 409,
      problem: {
        type: 'urn:openknowledge:error:doc-already-exists',
        title: 'taken',
        linkRefusal: 'name_taken',
      },
      cause: 'Something else named release-notes is already in .agents/skills.',
      retry: false,
    },
    {
      refusal: '.agents or .agents/skills is itself a link, as a brain answers over /v1',
      status: 409,
      problem: { type: 'urn:openknowledge:error:store-refused', title: 'linked' },
      cause:
        '.agents or .agents/skills is a link to another folder. Remove that link from a terminal or ask your agent, then try again.',
    },
    {
      refusal: 'the skill changed during the move',
      status: 409,
      problem: { type: 'urn:openknowledge:error:concurrent-operation', title: 'changed' },
      cause: 'It changed while it was moving. Try again.',
    },
    {
      refusal: 'the store refused the change for a cause the app has no words for',
      status: 400,
      problem: { type: 'urn:openknowledge:error:store-refused', title: 'refused' },
      cause: 'Try again.',
    },
    {
      refusal: 'the person may not change skills',
      status: 403,
      problem: { type: 'urn:openknowledge:error:forbidden', title: 'Forbidden' },
      cause: "You don't have permission to change skills here.",
      retry: false,
    },
  ])(
    'says why it could not move when $refusal, and the skill stays put',
    async ({ status, problem, cause, retry = true }) => {
      answerInstall = async () => Response.json(problem, { status });
      renderToolbarAs('editor', claudeSkill);

      await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));

      const control = await screen.findByRole('button', {
        name: retry ? 'Try again' : "Couldn't move",
      });
      expect(control).toHaveAccessibleDescription(
        new RegExp(`^${escaped(`Couldn't move release-notes to .agents/skills. ${cause}`)}`),
      );
      await waitFor(() => expect(control).toHaveFocus());
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByRole('img', { name: 'In .claude/skills' })).toBeTruthy();
    },
  );

  test('a skill with differing copies says to rename or delete one, without the server detail', async () => {
    answerInstall = async () =>
      Response.json(
        {
          type: 'urn:openknowledge:error:doc-already-exists',
          title: 'taken',
          detail: 'Settle the copies with brains_skills_resolveFork.',
          linkRefusal: 'forked_copy',
        },
        { status: 409 },
      );
    renderToolbarAs('editor', claudeSkill);

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));

    expect(
      await screen.findByRole('button', { name: "Couldn't move" }),
    ).toHaveAccessibleDescription(
      "Couldn't move release-notes to .agents/skills. It has different copies in more than one tool folder. Rename or delete the copy you don't want, then try again.",
    );
  });

  test('a name taken in .agents offers Move to .agents again once the other skill is gone', async () => {
    const conflicted: SkillsListEntry = { ...claudeSkill, conflictHosts: ['agents'] };
    listed = [conflicted];
    answerInstall = async () =>
      Response.json(
        {
          type: 'urn:openknowledge:error:doc-already-exists',
          title: 'taken',
          linkRefusal: 'name_taken',
        },
        { status: 409 },
      );
    renderToolbarAs('editor', conflicted);

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));
    expect(await screen.findByRole('button', { name: "Couldn't move" })).toBeDisabled();

    listed = [claudeSkill];
    answerInstall = async () => installed(['agents', 'claude']);
    act(() => emitSkillsChanged());

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));
    await waitFor(() => expect(installs).toHaveLength(2));
  });

  test("pointing at Couldn't move shows why the move was refused", async () => {
    answerInstall = async () =>
      Response.json(
        {
          type: 'urn:openknowledge:error:doc-already-exists',
          title: 'taken',
          linkRefusal: 'name_taken',
        },
        { status: 409 },
      );
    renderToolbarAs('editor', claudeSkill);

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));
    const control = await screen.findByRole('button', { name: "Couldn't move" });
    await userEvent.unhover(control);
    act(() => control.blur());
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());

    await userEvent.hover(control);

    const tip = await screen.findByRole('tooltip');
    expect(tip).toBeVisible();
    expect(tip).toMatchTextContent(
      "Couldn't move release-notes to .agents/skills. Something else named release-notes is already in .agents/skills.",
    );
    expect(within(tip).getAllByText('release-notes')).toHaveLength(2);
    expect(within(tip).getAllByText('.agents/skills', { selector: 'code' })).toHaveLength(2);
  });

  test('a name taken in .agents by something that is not a listed skill offers Move to .agents again once the files change', async () => {
    answerInstall = async () =>
      Response.json(
        {
          type: 'urn:openknowledge:error:doc-already-exists',
          title: 'taken',
          linkRefusal: 'name_taken',
        },
        { status: 409 },
      );
    renderToolbarAs('editor', claudeSkill);

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));
    expect(await screen.findByRole('button', { name: "Couldn't move" })).toBeDisabled();

    answerInstall = async () => installed(['agents', 'claude']);
    act(() => emitDocumentsChanged(['files']));

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));
    await waitFor(() => expect(installs).toHaveLength(2));
  });

  test('a Global skill whose name is taken in ~/.agents offers Try again, which moves it once the name is free', async () => {
    const device = serveGlobalSkill();
    device.answerMove(() =>
      globalRefused(
        'Something else named "release-notes" is already in ~/.agents/skills, so nothing was moved.',
        'already_exists',
        'urn:openknowledge:error:doc-already-exists',
      ),
    );
    renderToolbarAs('editor', globalSkill);

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));

    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(retry).toHaveAccessibleDescription(
      /^Couldn't move release-notes to ~\/\.agents\/skills\. Something else named release-notes is already in ~\/\.agents\/skills\./,
    );
    expect(screen.queryByRole('button', { name: "Couldn't move" })).toBeNull();

    device.answerMove(globalMoved);
    await userEvent.click(retry);

    await waitFor(() => expect(device.moves()).toEqual([GLOBAL_MOVE, GLOBAL_MOVE]));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull());
  });

  test('a move that never answers stays Moving, then fails, and Try again after it applied ends moved', async () => {
    const lost = deferred();
    answerInstall = () => lost.promise;
    renderToolbarAs('editor', claudeSkill);

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));
    expect(await screen.findByRole('button', { name: /Moving to \.agents/ })).toBeTruthy();

    lost.settle(new TypeError('Failed to fetch'));
    expect(await screen.findByRole('button', { name: 'Try again' })).toHaveAccessibleDescription(
      /^Couldn't move release-notes to \.agents\/skills\. Try again\./,
    );

    answerInstall = async () => installed(['agents', 'claude']);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull());
    expect(screen.queryByRole('button', { name: "Couldn't move" })).toBeNull();
    expect(screen.queryByRole('button', { name: /Move.* to \.agents/ })).toBeNull();
    expect(installs).toHaveLength(2);
  });

  test('identical copies the server no longer holds as one skill say they could not move, not Moved', async () => {
    listed = [identicalCopies];
    answerInstall = async () => installed(['agents']);
    renderToolbarAs('editor', identicalCopies);

    expect(
      await screen.findByRole('img', { name: 'In .agents/skills, .claude/skills' }),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Move to .agents' }));

    expect(await screen.findByRole('button', { name: 'Try again' })).toHaveAccessibleDescription(
      /^Couldn't move release-notes to \.agents\/skills\. /,
    );
    expect(installs).toEqual([
      {
        url: 'brain:moveToAgents',
        body: { scope: 'project', name: 'release-notes', source: 'agents' },
      },
    ]);
  });

  test('identical copies end moved when the server links the .claude copy to the .agents folder', async () => {
    listed = [identicalCopies];
    answerInstall = async () => installed(['agents', 'claude']);
    renderToolbarAs('editor', identicalCopies);

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Move.* to \.agents/ })).toBeNull(),
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(installs).toHaveLength(1);
  });

  test.each([
    {
      skill: { ...claudeSkill, path: '.agents/skills/release-notes/SKILL.md', hosts: ['agents'] },
      folders: 'In .agents/skills',
      offered: false,
      why: 'its folder is already in .agents with no copy left',
    },
    {
      skill: {
        ...claudeSkill,
        path: '.agents/skills/release-notes/SKILL.md',
        hosts: ['agents', 'claude'],
      },
      folders: 'In .agents/skills, .claude/skills',
      offered: true,
      why: 'an identical copy is still a real folder in .claude',
    },
    {
      skill: movedSkill,
      folders: 'In .agents/skills, .claude/skills',
      offered: false,
      why: '.claude only links to its .agents folder',
    },
    {
      skill: { ...claudeSkill, managed: true },
      folders: 'In .claude/skills',
      offered: false,
      why: 'OpenKnowledge manages it',
    },
    {
      skill: { ...claudeSkill, scope: 'global' as const, hostQualifier: 'claude' },
      folders: 'In ~/.claude/skills',
      offered: false,
      why: 'it is the second skill of that name',
    },
  ])('Move to .agents is offered=$offered when $why', async ({ skill, folders, offered }) => {
    listed = [skill];
    renderToolbarAs('editor', skill);

    expect(await screen.findByRole('img', { name: folders })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Move to .agents' }) !== null).toBe(offered);
  });

  test('a viewer sees where the skill lives but no Move to .agents', async () => {
    renderToolbarAs('viewer', claudeSkill);

    expect(await screen.findByRole('img', { name: 'In .claude/skills' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Move to .agents' })).toBeNull();
  });

  test('a Global skill whose ~/.agents is a link says which folders to check', async () => {
    serveGlobalSkill().answerMove(() =>
      globalRefused(
        '~/.agents is a link, so nothing was moved. Remove that link from a terminal or ask your agent, then try again.',
        'refused',
        'urn:openknowledge:error:store-refused',
      ),
    );
    renderToolbarAs('editor', globalSkill);

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));

    expect(await screen.findByRole('button', { name: 'Try again' })).toHaveAccessibleDescription(
      /^Couldn't move release-notes to ~\/\.agents\/skills\. ~\/\.agents or ~\/\.agents\/skills is a link to another folder\. Remove that link from a terminal or ask your agent, then try again\./,
    );
  });

  test('a move the server could not fully undo names the folders to check and offers no Try again', async () => {
    serveGlobalSkill().answerMove(() =>
      Response.json(
        {
          defined: true,
          code: 'SERVICE_UNAVAILABLE',
          message:
            'Couldn\'t move "release-notes" to ~/.agents/skills, and couldn\'t put everything back. Check ~/.agents/skills/release-notes. EISDIR',
          data: { reason: 'unavailable', type: 'urn:openknowledge:error:internal' },
        },
        { status: 503 },
      ),
    );
    renderToolbarAs('editor', globalSkill);

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));

    const control = await screen.findByRole('button', { name: "Couldn't move" });
    expect(control).toHaveAttribute('aria-disabled', 'true');
    expect(control).toHaveAccessibleDescription(
      /^Couldn't move release-notes to ~\/\.agents\/skills, and some of its files may not be back where they were\. Check ~\/\.claude\/skills and ~\/\.agents\/skills\..*Check ~\/\.agents\/skills\/release-notes\. EISDIR$/,
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();

    act(() => {
      emitDocumentsChanged(['files']);
      emitSkillsChanged();
    });

    expect(screen.getByRole('button', { name: "Couldn't move" })).toHaveAccessibleDescription(
      /^Couldn't move release-notes to ~\/\.agents\/skills, and some of its files may not be back where they were\./,
    );
    expect(screen.queryByRole('button', { name: 'Move to .agents' })).toBeNull();
  });

  test('a move the server committed before a later step failed ends moved, not failed', async () => {
    answerInstall = async () =>
      Response.json(
        { type: 'urn:openknowledge:error:storage-error', title: 'cleanup failed', committed: true },
        { status: 500 },
      );
    renderToolbarAs('editor', claudeSkill);

    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Move.* to \.agents/ })).toBeNull(),
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.queryByRole('button', { name: "Couldn't move" })).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'New file in this skill' })).toHaveFocus(),
    );
  });

  test('a skill with a name OpenKnowledge reserves for its own skills is not offered the move', async () => {
    const reserved: SkillsListEntry = {
      ...claudeSkill,
      name: 'open-knowledge-notes',
      path: '.claude/skills/open-knowledge-notes/SKILL.md',
    };
    listed = [reserved];
    renderToolbarAs('editor', reserved);

    expect(await screen.findByRole('img', { name: 'In .claude/skills' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Move to .agents' })).toBeNull();
  });

  test('a Global skill moves into ~/.agents/skills the same way', async () => {
    const device = serveGlobalSkill();
    device.answerMove(globalMoved);
    renderToolbarAs('editor', globalSkill);

    expect(await screen.findByRole('img', { name: 'In ~/.claude/skills' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Move to .agents' }));

    await waitFor(() => expect(device.moves()).toEqual([GLOBAL_MOVE]));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Move to .agents' })).toBeNull(),
    );
  });
});

describe('the skill toolbar beside Move to .agents', () => {
  test('New file in this skill opens the new skill file dialog', async () => {
    renderToolbarAs('editor', claudeSkill);

    await userEvent.click(await screen.findByRole('button', { name: 'New file in this skill' }));

    expect(await screen.findByRole('dialog', { name: 'New skill file' })).toBeTruthy();
  });

  test('a toolbar for a brain skill never offers to move a Global skill of the same name', async () => {
    listed = [{ ...claudeSkill, scope: 'global' }];
    setBrowserBrainId('11111111-2222-4333-8444-555555555555');
    bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
    renderWithI18n(
      <TooltipProvider>
        <section aria-label="Global toolbar">
          <SkillEditorActions scope="global" name={claudeSkill.name} />
        </section>
        <section aria-label="Brain toolbar">
          <SkillEditorActions scope="project" name={claudeSkill.name} />
        </section>
      </TooltipProvider>,
    );

    const global = screen.getByRole('region', { name: 'Global toolbar' });
    expect(await within(global).findByRole('img', { name: 'In ~/.claude/skills' })).toBeTruthy();
    expect(within(global).getByRole('button', { name: 'Move to .agents' })).toBeTruthy();
    const brain = screen.getByRole('region', { name: 'Brain toolbar' });
    expect(within(brain).queryByRole('img', { name: 'In ~/.claude/skills' })).toBeNull();
    expect(within(brain).queryByRole('button', { name: 'Move to .agents' })).toBeNull();
  });
});

describe('Move to .agents in the skill row menu', () => {
  async function openRowMenuAs(role: 'viewer' | 'editor') {
    setBrowserBrainId('11111111-2222-4333-8444-555555555555');
    bindBrowserBrainPrincipal(brainPrincipalFor(role));
    renderWithI18n(
      <ContextMenu>
        <ContextMenuTrigger render={<span />}>release-notes row</ContextMenuTrigger>
        <ContextMenuContent>
          <SkillContextMenuItems
            skill={claudeSkill}
            actions={{} as SkillActions}
            existingNames={new Set()}
            menuKind="context"
          />
        </ContextMenuContent>
      </ContextMenu>,
    );
    await userEvent.click(screen.getByText('release-notes row'), { button: 'right' });
    return screen.findByRole('menu');
  }

  test('offers Move to .agents and sends one move', async () => {
    const menu = await openRowMenuAs('editor');
    const items = within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent ?? '');

    expect(items).toEqual(expect.arrayContaining(['Duplicate', 'Move to .agents', 'Delete']));

    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Move to .agents' }));
    await waitFor(() => expect(installs).toHaveLength(1));
    expect(installs[0]?.body).toEqual({
      scope: 'project',
      name: 'release-notes',
      source: 'agents',
    });
  });
});

describe('Move to .agents on the Cloud web app', () => {
  beforeEach(() => {
    const mark = document.createElement('meta');
    mark.name = LAUNCHER_SHELL_META_NAME;
    mark.content = CLOUD_WEB_SHELL_META_CONTENT;
    document.head.prepend(mark);
    setBrainRuntime(true);
    onTestFinished(() => {
      mark.remove();
      setBrainRuntime(false);
    });
    expect(brainCapabilities().textDocuments).toBe('catalog');
  });

  test("an editor's toolbar offers Move to .agents for a skill only in .claude", async () => {
    renderToolbarAs('editor', claudeSkill);

    expect(await screen.findByRole('img', { name: 'In .claude/skills' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Move to .agents' })).toBeTruthy();
  });

  test("a viewer's toolbar has no Move to .agents", async () => {
    renderToolbarAs('viewer', claudeSkill);

    expect(await screen.findByRole('img', { name: 'In .claude/skills' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Move to .agents' })).toBeNull();
  });
});

describe('open tabs after a move', () => {
  function ReconcileProbe() {
    useReconcileSkillTabs();
    return null;
  }

  test('a tab left on the old folder follows the skill when the list reports it moved', async () => {
    tabs.open = ['.claude/skills/release-notes/SKILL.md'];
    renderToolbarAs('editor', claudeSkill);
    renderWithI18n(<ReconcileProbe />);

    answerInstall = async () => {
      listed = [movedSkill];
      return installed(['agents', 'claude']);
    };
    await userEvent.click(await screen.findByRole('button', { name: 'Move to .agents' }));

    await waitFor(() =>
      expect(tabs.retargeted).toEqual([
        ['.claude/skills/release-notes/SKILL.md', '.agents/skills/release-notes/SKILL.md'],
      ]),
    );
  });
});
