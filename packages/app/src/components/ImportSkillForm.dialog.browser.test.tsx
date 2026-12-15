import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Notice } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { ImportSkillForm } from './ImportSkillForm';

vi.mock('@/lib/skills-api', () => ({
  discoverSkillsInSource: vi.fn(),
  importSkill: vi.fn(),
  uploadSkill: vi.fn(),
}));

const toastError = vi.fn();
vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: ({ title, tone }: Notice) => {
        if (tone === 'error') toastError(title);
      },
    },
  };
});

describe('ImportSkillForm', () => {
  afterEach(cleanup);

  test('labels remote and file controls and describes the selected global destination', () => {
    render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);

    expect(screen.getByRole('textbox', { name: 'Remote skill source' })).not.toBeNull();

    expect(screen.getByTestId('skill-import-disclosure').textContent).toContain(
      'Saved into your global skills folder',
    );

    fireEvent.click(screen.getByRole('radio', { name: /Zip file/ }));
    expect(screen.getByLabelText('Choose a skill archive').getAttribute('type')).toBe('file');
  });
});
