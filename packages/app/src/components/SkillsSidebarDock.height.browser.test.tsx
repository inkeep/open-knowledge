import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/SkillsSidebarSection', () => ({
  SkillsSidebarSection: ({ dockExpanded }: { dockExpanded: boolean }) =>
    dockExpanded ? <div data-testid="fractional-rows" style={{ height: '150.4px' }} /> : null,
}));
vi.mock('@/hooks/use-create-blank-skill', () => ({
  useCreateBlankSkill: () => ({ createBlank: async () => {} }),
}));
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));

const { SkillsSidebarDock } = await import('./SkillsSidebarDock');

afterEach(() => {
  cleanup();
  localStorage.removeItem('ok-skills-dock-expanded-v1');
  localStorage.removeItem('ok-skills-dock-height-v1');
});

test('releasing the handle without moving saves a whole-pixel height', async () => {
  renderWithI18n(
    <TooltipProvider>
      <SkillsSidebarDock />
    </TooltipProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: /Skills Studio/ }));
  const rows = await screen.findByTestId('fractional-rows');
  const panel = rows.parentElement;
  if (panel === null) throw new Error('the rows have no panel');
  await expect.poll(() => panel.getBoundingClientRect().height % 1).not.toBe(0);

  await userEvent.click(screen.getByRole('separator', { name: 'Resize skills panel' }));

  await expect.poll(() => localStorage.getItem('ok-skills-dock-height-v1')).toBe('150');
});
