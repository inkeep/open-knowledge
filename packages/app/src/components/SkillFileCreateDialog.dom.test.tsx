import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as linguiShim from '../../tests/lingui-macro-shim';

vi.doMock('@lingui/react/macro', () => linguiShim);

const writeSkillFile = vi.fn().mockResolvedValue({ ok: true, path: 'references/new.md' });
vi.doMock('@/lib/skills-api', () => ({ writeSkillFile }));
const openTarget = vi.fn();
vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTarget }),
}));

const brainSkill = { scope: 'project' as const, path: '.agents/skills/demo/SKILL.md' };
const forkedGlobalSkill = {
  scope: 'global' as const,
  path: '.codex/skills/demo/SKILL.md',
  hostQualifier: 'codex',
};

test.each([
  {
    label: 'a forked global skill on a store-backed host opens the exact file on its host',
    skill: forkedGlobalSkill,
    opened: {
      kind: 'skill-file',
      target: 'global/demo:codex/references/new.mdx',
      scope: 'global',
      name: 'demo',
      path: 'references/new.mdx',
      host: 'codex',
      initialView: 'source',
    },
  },
  {
    label: 'a project skill on a store-backed host opens its document',
    skill: brainSkill,
    opened: {
      kind: 'doc',
      target: '.agents/skills/demo/references/new.mdx',
      docName: '.agents/skills/demo/references/new.mdx',
    },
  },
])('$label', async (row) => {
  openTarget.mockClear();
  onTestFinished(() => {
    openTarget.mockClear();
  });
  writeSkillFile.mockResolvedValueOnce({ ok: true, path: 'references/new.mdx' });
  const { SkillFileCreateDialog } = await import('./SkillFileCreateDialog');
  render(
    <SkillFileCreateDialog
      target={{ skill: { ...row.skill, name: 'demo', hosts: ['codex'], installed: true } }}
      onOpenChange={vi.fn()}
    />,
  );

  await userEvent.clear(screen.getByRole('textbox', { name: 'Path' }));
  await userEvent.type(screen.getByRole('textbox', { name: 'Path' }), 'references/new.mdx');
  await userEvent.click(screen.getByRole('button', { name: /create/i }));

  expect(openTarget).toHaveBeenCalledTimes(1);
  expect(openTarget.mock.calls[0]?.[0]).toEqual(row.opened);
});
