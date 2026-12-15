import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { skillFileTabId } from '@/editor/editor-tabs';
import type { Notice } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const deleteSkillFile = vi.fn();
const closeTabs = vi.fn();
const onOpenChange = vi.fn();
const toastError = vi.fn();
const toastSuccess = vi.fn();

vi.doMock('@/lib/skills-api', () => ({ deleteSkillFile }));
vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: ({ title, tone }: Notice) => {
        if (tone === 'error') toastError(title);
        if (tone === 'success') toastSuccess(title);
      },
    },
  };
});
vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    closeTabs,
    openTabs,
  }),
}));

const scriptTabId = skillFileTabId({
  scope: 'project',
  name: 'demo',
  path: 'scripts/run.sh',
});
let openTabs = [scriptTabId, 'notes/standup'];

const skill = {
  scope: 'project' as const,
  name: 'demo',
  path: '.agents/skills/demo/SKILL.md',
  installed: true,
  hosts: [],
};

async function renderDialog() {
  const { SkillFileDeleteDialog } = await import('./SkillFileDeleteDialog');
  render(
    <SkillFileDeleteDialog
      target={{ skill, filePath: 'scripts/run.sh' }}
      onOpenChange={onOpenChange}
    />,
  );
  return screen.getByRole('button', { name: /^Delete$/ });
}

describe('SkillFileDeleteDialog outcome branches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    openTabs = [scriptTabId, 'notes/standup'];
  });

  test('a real delete evicts the file tab and closes the dialog', async () => {
    deleteSkillFile.mockResolvedValue({ ok: true, existed: true });
    const confirm = await renderDialog();
    const dialog = screen.getByRole('alertdialog', { name: 'Delete scripts/run.sh' });
    const skillName = screen.getByText('demo', { selector: 'bdi' });
    const path = screen.getByText('.agents/skills/demo/scripts/run.sh', { selector: 'code' });
    expect(dialog.contains(skillName)).toBe(true);
    expect(dialog.contains(path)).toBe(true);

    await userEvent.click(confirm);

    expect(deleteSkillFile).toHaveBeenCalledWith({
      scope: 'project',
      name: 'demo',
      path: 'scripts/run.sh',
    });
    expect(closeTabs).toHaveBeenCalledWith([scriptTabId], { force: true });
    expect(toastSuccess).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('a miss reports failure, closes the dialog, and evicts NOTHING', async () => {
    deleteSkillFile.mockResolvedValue({ ok: true, existed: false });
    const confirm = await renderDialog();

    await userEvent.click(confirm);

    expect(closeTabs).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('an uncertain deletion requires a new selection before deleting by path again', async () => {
    deleteSkillFile.mockResolvedValue({ ok: false, error: 'Lost connection', unconfirmed: true });
    await userEvent.click(await renderDialog());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(closeTabs).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(
      'Could not confirm the change. Check Skills before trying again.',
    );
  });

  test('a failed request keeps the dialog open and evicts NOTHING', async () => {
    deleteSkillFile.mockResolvedValue({ ok: false, error: 'boom' });
    const confirm = await renderDialog();

    await userEvent.click(confirm);

    expect(closeTabs).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  test.each([
    { scope: 'global' as const, hostQualifier: 'codex' },
    {
      scope: 'project' as const,
      path: '.codex/skills/demo/SKILL.md',
      conflictHosts: ['agents'],
    },
  ])('deleting a file in a $scope fork sends its selected host', async (fork) => {
    deleteSkillFile.mockResolvedValue({ ok: true, existed: true });
    const { SkillFileDeleteDialog } = await import('./SkillFileDeleteDialog');
    render(
      <SkillFileDeleteDialog
        target={{
          skill: { ...skill, ...fork },
          filePath: 'scripts/run.sh',
        }}
        onOpenChange={onOpenChange}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: /^Delete$/ }));

    expect(deleteSkillFile).toHaveBeenCalledWith({
      scope: fork.scope,
      name: 'demo',
      host: 'codex',
      path: 'scripts/run.sh',
    });
  });

  test('deleting one machine fork retains the other fork file tab', async () => {
    const codexTab = skillFileTabId({
      scope: 'global',
      name: 'demo',
      path: 'scripts/run.sh',
      host: 'codex',
    });
    const claudeTab = skillFileTabId({
      scope: 'global',
      name: 'demo',
      path: 'scripts/run.sh',
      host: 'claude',
    });
    openTabs = [codexTab, claudeTab];
    deleteSkillFile.mockResolvedValue({ ok: true, existed: true });
    const { SkillFileDeleteDialog } = await import('./SkillFileDeleteDialog');
    render(
      <SkillFileDeleteDialog
        target={{
          skill: { ...skill, scope: 'global', hostQualifier: 'codex' },
          filePath: 'scripts/run.sh',
        }}
        onOpenChange={onOpenChange}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: /^Delete$/ }));

    expect(closeTabs).toHaveBeenCalledWith([codexTab], { force: true });
    expect(openTabs).toContain(claudeTab);
  });
});
