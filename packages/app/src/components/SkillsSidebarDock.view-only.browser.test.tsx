import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/SkillsSidebarSection', () => ({
  SkillsSidebarSection: () => <p>Skills list</p>,
}));
vi.mock('@/hooks/use-create-blank-skill', () => ({
  useCreateBlankSkill: () => ({ createBlank: async () => {} }),
}));
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));

const { SkillsSidebarDock } = await import('./SkillsSidebarDock');

afterEach(() => {
  cleanup();
  localStorage.removeItem('ok-skills-dock-expanded-v1');
  presentPendingBrain(null);
  setBrowserBrainId(null);
});

function renderDockAs(role: 'viewer' | 'editor') {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  renderWithI18n(
    <TooltipProvider>
      <SkillsSidebarDock />
    </TooltipProvider>,
  );
}

describe('the Skills Studio dock for each brain role', () => {
  test('a Brain Viewer sees the dock but no way to create or add a skill', () => {
    renderDockAs('viewer');

    expect(screen.getByRole('button', { name: /Skills Studio/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^New skill/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Explore skills/ })).toBeNull();
  });

  test('a Brain Editor can create or add a skill from the dock', () => {
    renderDockAs('editor');

    expect(screen.getByRole('button', { name: /^New skill/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Explore skills/ })).toBeTruthy();
  });
});

describe('the Skills Studio dock while the Brain is being set up', () => {
  test('says skills are available when setup finishes and offers no way to create or add one, then shows them once setup finishes', async () => {
    presentPendingBrain('brain-being-set-up');
    renderDockAs('editor');
    await userEvent.click(screen.getByRole('button', { name: /Skills Studio/ }));

    expect(screen.getByText('Available when setup finishes.')).toBeVisible();
    expect(screen.queryByText('Skills list')).toBeNull();
    expect(screen.queryByRole('button', { name: /^New skill/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Explore skills/ })).toBeNull();

    act(() => presentPendingBrain(null));
    expect(screen.getByText('Skills list')).toBeVisible();
    expect(screen.getByRole('button', { name: /^New skill/ })).toBeTruthy();
  });
});
