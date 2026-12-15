import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/lib/brain-api-fetch', () => ({
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  callBrainSkills: (operation: string, { body }: { body?: unknown } = {}) =>
    fetch(`brain:${operation}`, {
      method: body === undefined ? 'GET' : 'POST',
      body: JSON.stringify(body),
    }),
}));

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () => ({ contentDir: '/workspace', pathSeparator: '/' }),
  };
});
vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    buildSkillHandoffInput: () => ({}),
    useHandoffDispatch: () => ({ dispatch: vi.fn() }),
  };
});
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: {} }),
  };
});
vi.doMock('@/components/handoff/OpenInAgentContextSubmenu', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/handoff/OpenInAgentContextSubmenu')>();
  return {
    ...actual,
    OpenInAgentContextSubmenu: () => null,
  };
});
vi.doMock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/handoff/OpenInAgentEmptySpaceSubmenu')>();
  return {
    ...actual,
    OpenInAgentEmptySpaceSubmenu: () => null,
  };
});
vi.doMock('@/components/ExploreSkills', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ExploreSkills')>();
  return {
    ...actual,
    ExploreSkills: () => <div data-testid="explore-skills" />,
  };
});
vi.doMock('@/components/ImportSkillForm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ImportSkillForm')>();
  return {
    ...actual,
    ImportSkillForm: () => <div data-testid="upload-form" />,
  };
});

const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { hideDeviceSkills, serveDeviceSkills } = await import('@/lib/device-skills.test-helper');
const { SkillContextMenuItems } = await import('./skill-actions');
const { DropdownMenu, DropdownMenuContent } = await import('@/components/ui/base-dropdown-menu');
const { TooltipProvider } = await import('@/components/ui/tooltip');

const originalFetch = globalThis.fetch;

const pdf: SkillsListEntry = {
  name: 'pdf',
  description: 'Read PDFs.',
  scope: 'project',
  path: '.claude/skills/pdf/SKILL.md',
  installed: true,
  hosts: ['claude', 'cursor'],
  hubOffered: true,
};

const imported: SkillsListEntry = {
  name: 'imported',
  description: 'From a marketplace.',
  scope: 'project',
  path: '.claude/skills/imported/SKILL.md',
  installed: true,
  hosts: ['claude'],
  hubOffered: true,
  origin: { source: 'acme/skills', importedAt: '2026-09-01T00:00:00.000Z' },
  modified: true,
  revertable: true,
};

const actions = {
  installingName: null,
  install: vi.fn(async () => ({ ok: true, hosts: [] })),
  requestScopeMove: vi.fn(),
  duplicate: vi.fn(),
  requestRename: vi.fn(),
  requestFileCreate: vi.fn(),
  requestDelete: vi.fn(),
} as never;

async function inOpenMenu(children: ReactNode) {
  renderWithI18n(
    <TooltipProvider>
      <DropdownMenu open>
        <DropdownMenuContent>{children}</DropdownMenuContent>
      </DropdownMenu>
    </TooltipProvider>,
  );
  await screen.findByRole('menu');
}

const menuItem = (name: string) => screen.queryByRole('menuitem', { name });

describe('Skills Studio controls on the text-only runtime', () => {
  beforeEach(() => {
    globalThis.fetch = (async () =>
      Response.json({ skills: [pdf, imported], truncated: false })) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    setBrainRuntime(false);
  });

  test('a skill context menu offers no move between brain and global', async () => {
    setBrainRuntime(true);
    await inOpenMenu(
      <SkillContextMenuItems skill={pdf} actions={actions} existingNames={new Set()} />,
    );
    expect(menuItem('Delete')).not.toBeNull();
    expect(menuItem('Move to Global')).toBeNull();
    cleanup();

    setBrainRuntime(false);
    serveDeviceSkills();
    await inOpenMenu(
      <SkillContextMenuItems skill={pdf} actions={actions} existingNames={new Set()} />,
    );
    expect(menuItem('Move to Global')).not.toBeNull();
  });
});

describe.each([
  ['the desktop app', true],
  ['a browser', false],
] as const)('Skills Studio machine controls on a store brain in %s', (_window, machine) => {
  beforeEach(() => {
    globalThis.fetch = (async () =>
      Response.json({ skills: [pdf], truncated: false })) as unknown as typeof fetch;
    setBrainRuntime(true);
    if (machine) serveDeviceSkills();
    else hideDeviceSkills();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    setBrainRuntime(false);
  });

  test(`moving to global is ${machine ? 'offered' : 'not offered'}`, async () => {
    await inOpenMenu(
      <SkillContextMenuItems skill={pdf} actions={actions} existingNames={new Set()} />,
    );
    expect(menuItem('Delete')).not.toBeNull();
    expect(menuItem('Move to Global') !== null).toBe(machine);
  });

  test(`a global skill ${machine ? 'offers' : 'does not offer'} duplicate and rename`, async () => {
    const notes: SkillsListEntry = {
      ...pdf,
      name: 'notes',
      scope: 'global',
      path: '.claude/skills/notes/SKILL.md',
    };
    await inOpenMenu(
      <SkillContextMenuItems skill={notes} actions={actions} existingNames={new Set()} />,
    );
    expect(menuItem('New file')).not.toBeNull();
    expect(menuItem('Duplicate') !== null).toBe(machine);
    expect(menuItem('Rename') !== null).toBe(machine);
  });
});
