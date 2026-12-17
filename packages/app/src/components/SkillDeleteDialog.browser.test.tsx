import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  expectToastExpiresIn,
  shownNoticeCards,
  shownNotices,
} from '@/components/ui/base-toast.test-helper';
import { setDeleteUndo } from '@/lib/content-trash';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const brain = vi.hoisted(() => ({ callBrainSkills: vi.fn() }));

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  callBrainSkills: brain.callBrainSkills,
}));

const closeTabs = vi.fn();
let openTabs: string[] = [];
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTabs, closeTabs }),
}));

const { SkillDeleteDialog } = await import('./SkillDeleteDialog');
const { SkillBulkDeleteDialog } = await import('./SkillBulkDeleteDialog');

let deletes: string[] = [];
let answerDelete: () => Response | Promise<Response>;

beforeEach(() => {
  deletes = [];
  openTabs = [];
  closeTabs.mockClear();
  answerDelete = () => Response.json({ existed: true, path: '.agents/skills/alpha' });
  brain.callBrainSkills.mockImplementation(
    async (operation: string, { query }: { query?: Record<string, string> } = {}) => {
      if (operation !== 'delete')
        return Response.json({ title: 'Not in this fixture' }, { status: 404 });
      deletes.push(`brain:delete?${new URLSearchParams(query).toString()}`);
      return answerDelete();
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ title: 'Not in this fixture' }, { status: 404 })),
  );
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  setDeleteUndo(false);
  vi.unstubAllGlobals();
  brain.callBrainSkills.mockReset();
});

function skill(overrides: Partial<SkillsListEntry> = {}): SkillsListEntry {
  return {
    name: 'alpha',
    scope: 'project',
    path: '.agents/skills/alpha/SKILL.md',
    installed: true,
    hosts: ['agents'],
    ...overrides,
  };
}

function renderDialog(entry: SkillsListEntry) {
  const onDeleted = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <>
      <SkillDeleteDialog skill={entry} onOpenChange={onOpenChange} onDeleted={onDeleted} />
      <BaseToaster />
    </>,
  );
  return { onDeleted, onOpenChange };
}

async function description() {
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete skill alpha' });
  return dialog.textContent ?? '';
}

describe('the skill delete dialog', () => {
  test('names the other agent folders and identical copies that lose the skill', async () => {
    renderDialog(skill({ hosts: ['agents', 'claude', 'cursor'], symlinkedHosts: ['claude'] }));

    expect(await description()).toContain(
      'Agents that read .claude/skills, .cursor/skills lose it too.',
    );
  });

  test('names a folder that reaches the skill through a link to its whole skills folder', async () => {
    renderDialog(skill({ hostAliases: { codex: '.agents/skills' } }));

    expect(await description()).toContain('Agents that read .codex/skills lose it too.');
  });

  test('a Global skill names the other home folders', async () => {
    renderDialog(
      skill({
        scope: 'global',
        path: '.agents/skills/alpha/SKILL.md',
        hosts: ['agents', 'claude'],
        symlinkedHosts: ['claude'],
      }),
    );

    expect(await description()).toContain('Agents that read ~/.claude/skills lose it too.');
  });

  test('a skill copied from a plugin does not name the plugin provider folder, which holds no copy', async () => {
    renderDialog(
      skill({
        origin: {
          source: '/Users/x/.claude/plugins/cache/inkeep-team-skills/eng/1.2.709/skills/alpha',
          skill: 'alpha',
          autoUpdate: false,
          importedAt: '2026-11-01T00:00:00.000Z',
        },
      }),
    );

    const text = await description();
    expect(text).toContain('The plugin it was copied from is untouched');
    expect(text).not.toContain('lose it too');
  });

  test('a skill no other folder reaches names no folders', async () => {
    renderDialog(skill());

    const text = await description();
    expect(text).toContain('This permanently removes .agents/skills/alpha/SKILL.md.');
    expect(text).not.toContain('lose it too');
  });

  test.each([
    {
      store: 'a Global skill, in a brain that has a trash',
      scope: 'global' as const,
      deleteUndo: true,
      says: 'This permanently removes',
    },
    {
      store: 'a brain skill on a store without a trash',
      scope: 'project' as const,
      deleteUndo: false,
      says: 'This permanently removes',
    },
    {
      store: 'a brain skill on a store with a trash',
      scope: 'project' as const,
      deleteUndo: true,
      says: "This moves .agents/skills/alpha/SKILL.md to the brain's trash.",
    },
  ])('$store says: $says', async ({ scope, deleteUndo, says }) => {
    setDeleteUndo(deleteUndo);
    renderDialog(skill({ scope }));

    expect(await description()).toContain(says);
  });

  test('a delete that fails says it could not delete the skill and why, and keeps the skill', async () => {
    answerDelete = () =>
      Response.json({ title: 'Skill files changed during the delete.' }, { status: 409 });
    const { onDeleted, onOpenChange } = renderDialog(skill());

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(
        "Couldn't delete alpha. Skill files changed during the delete.",
      );
      expect(within(alert).getByText('alpha')).toBeVisible();
      const [companion] = shownNoticeCards();
      expect(companion).toHaveAttribute('aria-live', 'off');
      expect(companion).toHaveAttribute('data-type', 'error');
      expect(companion).toMatchTextContent(
        "Couldn't delete alpha. Skill files changed during the delete.",
      );
    });
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  test('a delete that succeeds with warnings retains the server sentence for 30 seconds', async ({
    onTestFinished,
  }) => {
    const warning = 'Could not remove the link at .claude/skills/alpha.';
    answerDelete = () =>
      Response.json({ existed: true, path: '.agents/skills/alpha', warnings: [warning] });
    const { onDeleted } = renderDialog(skill());
    window.focus();
    expect(document.hasFocus()).toBe(true);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    await page.getByRole('button', { name: 'Delete', exact: true }).click();

    const card = page.getByRole('dialog', { name: 'Skill alpha deleted' });
    await expect.element(card).toHaveAccessibleDescription(warning);
    expect(onDeleted).toHaveBeenCalled();
    expect(closeTabs).toHaveBeenCalled();
    expect(deletes).toEqual([
      'brain:delete?name=alpha&scope=project&path=.agents%2Fskills%2Falpha%2FSKILL.md',
    ]);
    expect(shownNotices()).toEqual([
      { type: 'warning', title: 'Skill alpha deleted', description: warning },
    ]);
    await commands.parkPointerOutsideViewport();
    await expectToastExpiresIn(card, 30_000);
  });

  test('a delete without warnings reports one plain success', async () => {
    renderDialog(skill());
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect.element(page.getByRole('dialog', { name: 'Skill alpha deleted' })).toBeVisible();
    expect(shownNotices()).toEqual([
      { type: 'success', title: 'Skill alpha deleted', description: null },
    ]);
  });
});

test.for([true, false])(
  'bulk deletion reports the appropriate result when warnings are %s',
  async (warned, { onTestFinished }) => {
    const warnings = [
      'Could not remove an earlier copy of alpha.',
      'Could not remove an earlier copy of gamma.',
    ];
    let deleted = 0;
    const reply = Promise.withResolvers<void>();
    answerDelete = async () => {
      await reply.promise;
      const names = ['alpha', 'beta', 'gamma'];
      const name = names[deleted++];
      const warning = name === 'alpha' ? warnings[0] : name === 'gamma' ? warnings[1] : undefined;
      return Response.json({
        existed: true,
        path: `.agents/skills/${name}`,
        warnings: warned && warning ? [warning] : [],
      });
    };
    render(
      <>
        <SkillBulkDeleteDialog
          skills={['alpha', 'beta', 'gamma'].map((name) =>
            skill({ name, path: `.agents/skills/${name}/SKILL.md` }),
          )}
          onOpenChange={vi.fn()}
          onDeleted={vi.fn()}
        />
        <BaseToaster />
      </>,
    );

    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await commands.parkPointerOutsideViewport();
    window.focus();
    expect(document.hasFocus()).toBe(true);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await act(async () => reply.resolve());

    const title = warned ? 'Some skills were deleted with a warning' : 'Deleted 3 skills';
    const notice = page.getByRole('dialog', { name: title });
    await expect.element(notice).toBeVisible();
    expect(shownNotices()).toHaveLength(1);
    expect(shownNotices()[0]?.type).toBe(warned ? 'warning' : 'success');
    if (warned) {
      expect(
        notice
          .getByRole('listitem')
          .elements()
          .map((item) => item.textContent),
      ).toEqual([
        'alpha: Could not remove an earlier copy of alpha.',
        'gamma: Could not remove an earlier copy of gamma.',
      ]);
      await expectToastExpiresIn(notice, 30_000);
    }
  },
);

test('Delete on a Global skill that is not the default copy of its name deletes the copy the row shows', async () => {
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.delete', () => ({ existed: true, skill: null }));
  const { onDeleted } = renderDialog(
    skill({
      scope: 'global',
      path: '.codex/skills/alpha/SKILL.md',
      hostQualifier: 'codex',
      hosts: ['codex'],
      conflictHosts: ['agents'],
    }),
  );

  await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

  await waitFor(() => expect(onDeleted).toHaveBeenCalled());
  expect(
    endpoint.requests
      .filter(({ method }) => method === 'DELETE')
      .map(({ url }) => `${url.pathname}${url.search}`),
  ).toEqual(['/v1/local/device/skills/alpha?host=codex']);
});

describe('a brain skill whose name a different skill in another agent folder also holds', () => {
  const claudeCopy = skill({
    path: '.claude/skills/alpha/SKILL.md',
    hosts: ['claude'],
    conflictHosts: ['agents'],
  });
  const tabsOfBothSkills = [
    '.agents/skills/alpha/SKILL.md',
    '.claude/skills/alpha/SKILL.md',
    '.claude/skills/alpha/references/guide.md',
  ];
  const tabsOfClaudeCopy = [
    '.claude/skills/alpha/SKILL.md',
    '.claude/skills/alpha/references/guide.md',
  ];

  test('Delete removes only the copy in its own folder', async () => {
    const { onDeleted } = renderDialog(claudeCopy);

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(deletes).toEqual([
      'brain:delete?name=alpha&scope=project&host=claude&path=.claude%2Fskills%2Falpha%2FSKILL.md',
    ]);
  });

  test('Delete closes only the tabs of its own copy', async () => {
    openTabs = tabsOfBothSkills;
    const { onDeleted } = renderDialog(claudeCopy);

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(closeTabs).toHaveBeenCalledWith(tabsOfClaudeCopy, { force: true });
  });

  test('deleting it among selected skills removes only its own copy and closes only its tabs', async () => {
    openTabs = tabsOfBothSkills;
    const onDeleted = vi.fn();
    render(
      <>
        <SkillBulkDeleteDialog skills={[claudeCopy]} onOpenChange={vi.fn()} onDeleted={onDeleted} />
        <BaseToaster />
      </>,
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(deletes).toEqual([
      'brain:delete?name=alpha&scope=project&host=claude&path=.claude%2Fskills%2Falpha%2FSKILL.md',
    ]);
    expect(closeTabs).toHaveBeenCalledWith(tabsOfClaudeCopy, { force: true });
  });
});
