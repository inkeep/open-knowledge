import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import answers from '@/lib/skill-write-answers.json';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillFileCreateDialog, type SkillFileCreateTarget } from './SkillFileCreateDialog';

const { openTarget, writeSkillFile } = vi.hoisted(() => ({
  openTarget: vi.fn<(target: ResolvedNavigationTarget) => void>(),
  writeSkillFile: vi.fn<typeof import('@/lib/skills-api').writeSkillFile>(async () => ({
    ok: false as const,
    error: 'A skill file already exists at that path.',
    exists: true as const,
  })),
}));
vi.mock('@/lib/skills-api', () => ({ writeSkillFile }));
vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainSkills: (operation: string) => fetch(`brain:${operation}`),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTarget }),
}));

function brainSkill(name: string): SkillFileCreateTarget {
  return {
    skill: {
      scope: 'project',
      name,
      path: `.agents/skills/${name}/SKILL.md`,
      hosts: ['agents'],
      installed: true,
    },
  };
}

const visibleOnly = { ignore: '[role="status"], script, style' };

afterEach(() => {
  toast.clearAll();
  cleanup();
  openTarget.mockClear();
  writeSkillFile.mockReset();
});

test.each([
  {
    scope: 'global' as const,
    path: '.codex/skills/demo/SKILL.md',
    hostQualifier: 'codex',
  },
  {
    scope: 'project' as const,
    path: '.codex/skills/demo/SKILL.md',
    conflictHosts: ['agents'],
  },
])('creating a file in a $scope fork sends its selected host', async (skill) => {
  writeSkillFile.mockResolvedValueOnce({ ok: true, path: 'references/new.md' });
  renderWithI18n(
    <SkillFileCreateDialog
      target={{
        skill: {
          ...skill,
          name: 'demo',
          hosts: ['codex'],
          installed: true,
        },
      }}
      onOpenChange={vi.fn()}
    />,
  );

  await userEvent.fill(screen.getByRole('textbox', { name: 'Path' }), 'references/new.md');
  await userEvent.click(screen.getByRole('button', { name: 'Create' }));

  expect(writeSkillFile).toHaveBeenCalledWith({
    scope: skill.scope,
    ...(skill.scope === 'project' ? { fileAttempt: { idempotencyKey: expect.any(String) } } : {}),
    name: 'demo',
    host: 'codex',
    path: 'references/new.md',
    content: '# new\n',
    createOnly: true,
  });
});

test.each([
  {
    label: 'a forked global skill on a store-backed host opens the exact file on its host',
    skill: {
      scope: 'global',
      path: '.codex/skills/demo/SKILL.md',
      hostQualifier: 'codex',
    },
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
    skill: { scope: 'project', path: '.agents/skills/demo/SKILL.md' },
    opened: {
      kind: 'doc',
      target: '.agents/skills/demo/references/new.mdx',
      documentPath: '.agents/skills/demo/references/new.mdx',
    },
  },
] as const)('$label', async ({ skill, opened }) => {
  const path = 'references/new.mdx';
  writeSkillFile.mockResolvedValueOnce({ ok: true, path });
  renderWithI18n(
    <SkillFileCreateDialog
      target={{ skill: { ...skill, name: 'demo', hosts: ['codex'], installed: true } }}
      onOpenChange={vi.fn()}
    />,
  );

  await userEvent.fill(screen.getByRole('textbox', { name: 'Path' }), path);
  await userEvent.click(screen.getByRole('button', { name: 'Create' }));

  expect(openTarget).toHaveBeenCalledExactlyOnceWith(opened);
});

test.each([
  {
    cause: 'a temporary failure',
    path: 'references/other.md',
    status: 500,
    body: { type: 'urn:openknowledge:error:internal', title: 'storage diagnostic' },
    description: 'Try again.',
  },
  {
    cause: 'a missing skill',
    path: 'references/other.md',
    ...answers.missingSkill,
    description: '',
  },
  {
    cause: 'a refused file name',
    path: 'references/.md',
    ...answers.invalidFile,
    description: '',
  },
])(
  'creating a skill file keeps its path after a taken name and $cause',
  async ({ path, status, body, description }) => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <>
        <SkillFileCreateDialog target={brainSkill('demo')} onOpenChange={onOpenChange} />
        <BaseToaster />
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'Path' });

    fireEvent.change(input, { target: { value: 'references/notes.md' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(
      await screen.findByText(
        'A file named references/notes.md already exists in this skill.',
        visibleOnly,
      ),
    ).toBeTruthy();
    expect(writeSkillFile).toHaveBeenCalledWith(expect.objectContaining({ createOnly: true }));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(true);

    fireEvent.change(input, { target: { value: path } });

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(false),
    );
    expect(screen.queryByText(/already exists in this skill/)).toBeNull();
    const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
    writeSkillFile.mockImplementationOnce(actual.writeSkillFile);
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json(body, { status })));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(shownNoticeCards()).toHaveLength(1));
    const [notice] = shownNoticeCards();
    expect(notice).toHaveAccessibleName(`Couldn't create ${path}.`);
    expect(notice).toHaveAccessibleDescription(description);
    expect(notice?.querySelector('code')?.textContent).toBe(path);
    expect(input).toHaveValue(path);
    expect(onOpenChange).not.toHaveBeenCalled();
  },
);

test('a create retry keeps its key and changing the path starts a new action', async () => {
  const failure = { ok: false, error: 'Lost connection' } as const;
  writeSkillFile
    .mockResolvedValueOnce(failure)
    .mockResolvedValueOnce(failure)
    .mockResolvedValueOnce(failure);
  renderWithI18n(<SkillFileCreateDialog target={brainSkill('demo')} onOpenChange={vi.fn()} />);
  const input = screen.getByRole('textbox', { name: 'Path' });
  const submit = screen.getByRole('button', { name: 'Create' });
  await userEvent.fill(input, 'references/notes.md');
  await userEvent.click(submit);
  await userEvent.click(submit);
  await userEvent.fill(input, 'references/other.md');
  await userEvent.click(submit);
  const keys = writeSkillFile.mock.calls.map(([body]) => body.fileAttempt?.idempotencyKey);
  expect(keys).toEqual([expect.any(String), keys[0], expect.any(String)]);
  expect(keys[2]).not.toBe(keys[0]);
});

test('the refusal moves focus to the path and is tied to it', async () => {
  renderWithI18n(<SkillFileCreateDialog target={brainSkill('demo')} onOpenChange={vi.fn()} />);
  const input = screen.getByRole('textbox', { name: 'Path' });

  await userEvent.fill(input, 'references/notes.md');
  await userEvent.click(screen.getByRole('button', { name: 'Create' }));

  const message = await screen.findByText(
    'A file named references/notes.md already exists in this skill.',
    visibleOnly,
  );
  expect(document.activeElement).toBe(input);
  expect(input.getAttribute('aria-describedby')).toBe(message.id);
});

test.each([
  ['clicking Create', () => userEvent.click(screen.getByRole('button', { name: 'Create' }))],
  ['pressing Enter', () => userEvent.keyboard('{Enter}')],
])('the refusal is announced through a status region mounted before %s', async (_, submit) => {
  renderWithI18n(<SkillFileCreateDialog target={brainSkill('demo')} onOpenChange={vi.fn()} />);
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('');

  await userEvent.fill(screen.getByRole('textbox', { name: 'Path' }), 'references/notes.md');
  await submit();

  await waitFor(() =>
    expect(status.textContent).toBe(
      'A file named references/notes.md already exists in this skill.',
    ),
  );
  expect(screen.getByRole('status')).toBe(status);
});

test.each([
  ['the same skill', 'demo'],
  ['another skill', 'other'],
])('a refusal does not carry over after the dialog closes and reopens for %s', async (_, name) => {
  const { rerender } = renderWithI18n(
    <SkillFileCreateDialog target={brainSkill('demo')} onOpenChange={vi.fn()} />,
  );
  fireEvent.change(screen.getByRole('textbox', { name: 'Path' }), {
    target: { value: 'references/notes.md' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  await screen.findByText(
    'A file named references/notes.md already exists in this skill.',
    visibleOnly,
  );

  rerender(<SkillFileCreateDialog target={null} onOpenChange={vi.fn()} />);
  rerender(<SkillFileCreateDialog target={brainSkill(name)} onOpenChange={vi.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Path' }), {
    target: { value: 'references/notes.md' },
  });

  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(false),
  );
  expect(screen.queryByText(/already exists in this skill/)).toBeNull();
});
