import type { SkillSearchResult, SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { hideDeviceSkills, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

let listed: readonly SkillsListEntry[] = [];
vi.mock('@/hooks/use-skills', async () => ({
  ...(await vi.importActual<typeof import('@/hooks/use-skills')>('@/hooks/use-skills')),
  useSkills: () => ({ status: 'ready', data: listed }),
}));

const openTarget = vi.fn();
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTarget }),
}));

const { SkillDirectoryGrid } = await import('./SkillDirectoryGrid');

const SOURCE = 'acme/skills';
const RESULT: SkillSearchResult = {
  id: `${SOURCE}/grill-me`,
  name: 'grill-me',
  source: SOURCE,
  description: 'Ask hard questions.',
  installs: 10,
  publisher: null,
};

function added(scope: 'project' | 'global'): SkillsListEntry {
  return {
    name: 'grill-me',
    scope,
    path:
      scope === 'project'
        ? '.agents/skills/grill-me/SKILL.md'
        : '~/.agents/skills/grill-me/SKILL.md',
    installed: true,
    hosts: ['agents'],
    origin: { source: SOURCE },
  } as SkillsListEntry;
}

function renderGrid() {
  render(<SkillDirectoryGrid results={[RESULT]} loadingLabel="Loading" scope="project" />);
}

function card(): HTMLElement {
  const view = screen.getByRole('button', { name: 'View grill-me' });
  return view.closest('li') ?? view;
}

beforeEach(() => {
  listed = [];
  openTarget.mockClear();
  window.history.replaceState(null, '', '/');
  setBrainRuntime(true);
  serveDeviceSkills();
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  setBrainRuntime(false);
});

describe('an Explore result that is already added', () => {
  test.each([
    { scopes: ['project'], icons: [['Brain', 'lucide-brain']] },
    { scopes: ['global'], icons: [['Global', 'lucide-globe']] },
    {
      scopes: ['project', 'global'],
      icons: [
        ['Brain', 'lucide-brain'],
        ['Global', 'lucide-globe'],
      ],
    },
  ] as const)(
    'added to $scopes reads Added with a brain or globe icon for each',
    ({ scopes, icons }) => {
      listed = scopes.map(added);
      renderGrid();

      const badge = within(card()).getByText('Added');
      expect(
        within(badge)
          .getAllByRole('img')
          .map((icon) => [
            icon.getAttribute('aria-label'),
            icon.classList.contains('lucide-brain')
              ? 'lucide-brain'
              : icon.classList.contains('lucide-globe')
                ? 'lucide-globe'
                : 'other',
          ]),
      ).toEqual(icons.map((pair) => [...pair]));
    },
  );

  test('a result added only to Global still opens its preview', async () => {
    listed = [added('global')];
    renderGrid();

    await userEvent.click(screen.getByRole('button', { name: 'View grill-me' }));

    expect(window.location.hash).toContain('__skill-preview__/explore');
    expect(openTarget).not.toHaveBeenCalled();
  });

  test('a result added to every scope this computer offers opens the added skill', async () => {
    listed = [added('project'), added('global')];
    renderGrid();

    await userEvent.click(screen.getByRole('button', { name: 'View grill-me' }));

    expect(openTarget).toHaveBeenCalledWith(
      expect.objectContaining({ documentPath: '.agents/skills/grill-me/SKILL.md' }),
      expect.anything(),
    );
  });

  test('where Global skills are hidden, a result added to the brain opens the added skill', async () => {
    hideDeviceSkills();
    listed = [added('project')];
    renderGrid();

    expect(within(card()).getByText('Added')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'View grill-me' }));

    expect(openTarget).toHaveBeenCalledWith(
      expect.objectContaining({ documentPath: '.agents/skills/grill-me/SKILL.md' }),
      expect.anything(),
    );
  });

  test('a result not added anywhere shows no Added badge', () => {
    renderGrid();

    expect(screen.getByRole('button', { name: 'View grill-me' })).toBeVisible();
    expect(screen.queryByText('Added')).toBeNull();
  });
});
