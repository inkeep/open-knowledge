import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { discoverSkillsInSource, importSkill } from '@/lib/skills-api';
import type { Notice } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { ImportSkillForm } from './ImportSkillForm';

vi.mock('@/lib/skills-api', () => ({
  discoverSkillsInSource: vi.fn(),
  importSkill: vi.fn(),
  uploadSkill: vi.fn(),
}));

const toastError = vi.fn();
vi.mock('@/lib/toast', () => ({
  toast: {
    show: ({ title, tone }: Notice) => {
      if (tone === 'error') toastError(title);
    },
  },
}));

afterEach(() => {
  cleanup();
  toastError.mockReset();
});

test('a taken name names only actions this form offers, not an import with replace', async () => {
  vi.mocked(discoverSkillsInSource).mockResolvedValue({ ok: false, error: 'none' } as never);
  vi.mocked(importSkill).mockResolvedValue({
    ok: false,
    status: 409,
    error: 'A skill named "writer" is already installed. Import with replace to overwrite it.',
  });
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);

  await userEvent.type(screen.getByRole('textbox', { name: 'Remote skill source' }), 'owner/repo');
  await userEvent.click(screen.getByTestId('skill-import-button'));

  await expect.poll(() => toastError.mock.calls.length).toBe(1);
  const message = String(toastError.mock.calls[0][0]);
  expect(message).toContain('Rename or delete that skill');
  expect(message).not.toContain('replace');
});

test('the Scope choice is labelled and names the place a skill is imported to', () => {
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);

  expect(screen.getByRole('combobox', { name: 'Scope' })).toHaveTextContent('Global');
});

test.each([
  './skills/writer',
  'https://github.com/owner/repo.git',
  'https://www.skills.sh/site/docs.example.com/bad%',
])(
  'a source the registry cannot browse (%s) never reports that no skill was found',
  async (source) => {
    vi.mocked(discoverSkillsInSource).mockResolvedValue({ ok: false, error: 'none' } as never);
    render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);
    const input = screen.getByRole('textbox', { name: 'Remote skill source' });

    await userEvent.type(input, source);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(screen.queryByText(/No skill found at that source/)).toBeNull();

    await userEvent.clear(input);
    await userEvent.type(input, 'owner/repo');
    await expect.poll(() => screen.queryByText(/No skill found at that source/)).not.toBeNull();
  },
);
