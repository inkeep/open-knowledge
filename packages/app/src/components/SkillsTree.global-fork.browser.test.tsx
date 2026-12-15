import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createEmptyEditorWorkspace } from '@/editor/editor-panes';
import { skillPreviewTabId } from '@/editor/editor-tabs';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { storedSkillsList } from '@/lib/brain-skill-answers';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const listed = deviceSkill('shared', {
  forks: [{ host: 'codex', path: '.codex/skills/shared/SKILL.md', description: null }],
});
const rows = storedSkillsList({ items: [listed], etag: null, hostAliases: {} }, 'global')
  .skills as SkillsListEntry[];
const [kept, fork] = rows as [SkillsListEntry, SkillsListEntry];
const FORK_PREVIEW = skillPreviewTabId({
  flavor: 'detected',
  source: fork.path,
  name: 'shared',
  subtitle: 'codex',
  level: 'global',
});

const closeTabs = vi.fn();
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildSkillHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));
vi.mock('@/hooks/use-skills', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/use-skills')>()),
  useSkills: () => ({ status: 'ready', data: rows }),
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    getCommittedWorkspace: createEmptyEditorWorkspace,
    remapTabIds: () => {},
    openTabs: [FORK_PREVIEW],
    closeTabs,
  }),
}));

const { SkillsTree } = await import('./SkillsTree');
const { useSkillActions } = await import('./skill-actions');

afterEach(() => {
  cleanup();
  toast.clearAll();
  closeTabs.mockClear();
  setBrowserBrainId(null);
});

function Sidebar({ onOpen }: { onOpen: (skill: SkillsListEntry) => void }) {
  const actions = useSkillActions();
  return (
    <TooltipProvider>
      <BaseToaster />
      <SkillsTree
        paths={['GLOBAL/', 'GLOBAL/shared (.agents)', 'GLOBAL/shared (codex)']}
        activePath={undefined}
        initialExpandedPaths={['GLOBAL/']}
        onExpandedChange={() => {}}
        sort={() => 0}
        skillByPrefix={
          new Map([
            ['GLOBAL/shared (.agents)', kept],
            ['GLOBAL/shared (codex)', fork],
          ])
        }
        detectedByPrefix={new Map()}
        groupByPrefix={new Map()}
        labelToScope={new Map([['GLOBAL', 'global']])}
        scopeDescription={{ global: 'Global', project: 'Project' }}
        existingNames={{ global: new Set(['shared']), project: new Set() }}
        actions={actions}
        onOpenSkillMd={onOpen}
        onOpenFile={() => {}}
        onOpenDetected={() => {}}
        onOpenManaged={() => {}}
        onNewSkill={() => {}}
        onAddSkill={() => {}}
      />
      {actions.dialogs}
    </TooltipProvider>
  );
}

function show() {
  const endpoint = serveDeviceSkills([listed]);
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  const onOpen = vi.fn<(skill: SkillsListEntry) => void>();
  renderWithI18n(<Sidebar onOpen={onOpen} />);
  return { endpoint, onOpen };
}

async function menuOf(row: RegExp): Promise<string[]> {
  await page.getByRole('treeitem', { name: row }).click({ button: 'right' });
  await expect.element(page.getByRole('menu')).toBeVisible();
  return page
    .getByRole('menuitem')
    .elements()
    .map((item) => item.textContent ?? '');
}

test('the row of a second copy of a Global skill offers Open and Resolve and nothing that writes', async () => {
  const { onOpen } = show();

  expect(await menuOf(/^shared \(codex\)/)).toEqual(['Open', 'Resolve']);

  await page.getByRole('menuitem', { name: 'Open' }).click();
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(fork);

  const keptMenu = await menuOf(/^shared \(\.agents\)/);
  expect(keptMenu).toEqual(expect.arrayContaining(['Duplicate', 'Rename', 'New file', 'Delete']));
  expect(keptMenu).not.toContain('Resolve');
});

test('Resolve names the copy it deletes for good and keeps the chosen one', async () => {
  const { endpoint } = show();
  const sent: unknown[] = [];
  endpoint.answerLocal('device.skills.resolveFork', async (request) => {
    sent.push(await request.json());
    return { skill: deviceSkill('shared') };
  });

  await menuOf(/^shared \(codex\)/);
  await page.getByRole('menuitem', { name: 'Resolve' }).click();

  const dialog = page.getByRole('alertdialog', { name: 'Keep one copy of shared' });
  await expect
    .element(dialog)
    .toMatchTextContent("your home folder has no trash, so this can't be undone");
  const confirm = dialog.getByRole('button', { name: 'Delete the other copy' });
  await expect.element(confirm).toBeDisabled();
  expect(sent).toEqual([]);

  const copies = dialog.getByRole('radiogroup', { name: 'Copy to keep' });
  await copies.getByRole('radio', { name: '~/.codex/skills/shared' }).click();
  const consequence = dialog.getByText(/^This permanently deletes/);
  await expect
    .element(consequence)
    .toHaveTextContent(
      'This permanently deletes ~/.agents/skills/shared and any identical copies in other AI tool folders.',
    );
  await copies.getByRole('radio', { name: '~/.agents/skills/shared' }).click();
  await expect
    .element(consequence)
    .toHaveTextContent(
      'This permanently deletes ~/.codex/skills/shared and any identical copies in other AI tool folders.',
    );

  await confirm.click();

  await expect.poll(() => sent).toEqual([{ keep: 'agents' }]);
  await expect.element(dialog).not.toBeInTheDocument();
  expect(shownNotices()).toEqual([
    {
      type: 'success',
      title: 'Kept the copy of shared from ~/.agents/skills/shared',
      description: null,
    },
  ]);
  expect(closeTabs).toHaveBeenCalledExactlyOnceWith([FORK_PREVIEW], { force: true });
});

test('a failed Resolve says why in the dialog and removes nothing', async () => {
  const { endpoint } = show();
  endpoint.answerLocal('device.skills.resolveFork', () =>
    Response.json(
      { defined: true, code: 'CONFLICT', status: 409, message: 'shared changed on disk.' },
      { status: 409 },
    ),
  );

  await menuOf(/^shared \(codex\)/);
  await page.getByRole('menuitem', { name: 'Resolve' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Keep one copy of shared' });
  await dialog.getByRole('radio', { name: '~/.codex/skills/shared' }).click();
  await dialog.getByRole('button', { name: 'Delete the other copy' }).click();

  await expect
    .element(dialog.getByRole('alert'))
    .toHaveTextContent("Couldn't settle the copies of shared. shared changed on disk.");
  expect(closeTabs).not.toHaveBeenCalled();
});

test('a second copy is left out of a drag and of a delete of several skills', async () => {
  show();
  const keptRow = page.getByRole('treeitem', { name: /^shared \(\.agents\)/ });
  const forkRow = page.getByRole('treeitem', { name: /^shared \(codex\)/ });

  await expect.element(keptRow).toHaveAttribute('draggable', 'true');
  await expect.element(forkRow).toHaveAttribute('draggable', 'false');

  await keptRow.click({ modifiers: ['ControlOrMeta'] });
  await forkRow.click({ modifiers: ['ControlOrMeta'] });
  await forkRow.click({ button: 'right' });
  await expect.element(page.getByRole('menu')).toBeVisible();
  expect(
    page
      .getByRole('menuitem')
      .elements()
      .map((item) => item.textContent),
  ).toEqual(['Open', 'Resolve']);
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('menu')).not.toBeInTheDocument();

  await userEvent.keyboard('{Delete}');
  const dialog = page.getByRole('alertdialog');
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog).toMatchTextContent('shared');
  await expect.element(dialog).not.toMatchTextContent('2 skills');
});
