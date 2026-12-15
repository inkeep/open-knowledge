import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import * as actualLinguiMacro from '@lingui/react/macro';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

vi.mock('@/lib/brain-api-fetch', () => ({
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
}));

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));
vi.doMock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/workspace', pathSeparator: '/' }),
}));
vi.doMock('@/components/handoff/useHandoffDispatch', () => ({
  buildSkillHandoffInput: () => ({}),
  useHandoffDispatch: () => ({ dispatch: vi.fn() }),
}));
vi.doMock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {} }),
}));
vi.doMock('@/components/handoff/OpenInAgentContextSubmenu', () => ({
  OpenInAgentContextSubmenu: () => null,
}));
vi.doMock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', () => ({
  OpenInAgentEmptySpaceSubmenu: () => null,
}));
vi.doMock('@/components/ExploreSkills', () => ({
  ExploreSkills: () => <div data-testid="explore-skills" />,
}));
vi.doMock('@/components/ImportSkillForm', () => ({
  ImportSkillForm: () => <div data-testid="upload-form" />,
}));

const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { hideDeviceSkills, serveDeviceSkills } = await import('@/lib/device-skills.test-helper');
const { SkillLevelSelect } = await import('./SkillLevelSelect');
const { ImportSkillDialog } = await import('./ImportSkillDialog');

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

  test('the project or machine scope choice is not offered', () => {
    setBrainRuntime(true);
    render(<SkillLevelSelect value="project" onRequestMove={() => {}} />);
    expect(screen.queryByTestId('skill-level-select')).toBeNull();
    cleanup();

    setBrainRuntime(false);
    serveDeviceSkills();
    render(<SkillLevelSelect value="project" onRequestMove={() => {}} />);
    expect(screen.queryByTestId('skill-level-select')).not.toBeNull();
  });

  test('the add-skill dialog offers Explore without an Upload tab, even when asked to open on it', () => {
    setBrainRuntime(true);
    render(
      <ImportSkillDialog
        defaultScope="project"
        defaultTab="upload"
        open
        onOpenChange={() => {}}
        onImported={() => {}}
      />,
    );
    expect(screen.queryByRole('tab', { name: 'Explore' })).not.toBeNull();
    expect(screen.queryByRole('tab', { name: 'Upload' })).toBeNull();
    expect(screen.queryByTestId('explore-skills')).not.toBeNull();
    expect(screen.getByRole('dialog', { name: 'Add skill' }).textContent).not.toMatch(/upload/i);
    cleanup();

    setBrainRuntime(false);
    serveDeviceSkills();
    render(
      <ImportSkillDialog
        defaultScope="project"
        defaultTab="upload"
        open
        onOpenChange={() => {}}
        onImported={() => {}}
      />,
    );
    expect(screen.queryByRole('tab', { name: 'Upload' })).not.toBeNull();
    expect(screen.getByRole('dialog', { name: 'Add skill' }).textContent).toContain(
      'Browse or upload a skill for this brain.',
    );
  });
});

describe.each([
  ['the desktop app', true],
  ['a browser', false],
] as const)('Skills Studio machine controls on a store project in %s', (_window, machine) => {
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

  test(`the project or machine scope choice is ${machine ? 'offered' : 'not offered'}`, () => {
    render(<SkillLevelSelect value="project" onRequestMove={() => {}} />);
    expect(screen.queryByTestId('skill-level-select') !== null).toBe(machine);
  });

  test(`the add-skill dialog ${machine ? 'offers' : 'hides'} the Upload tab`, () => {
    render(
      <ImportSkillDialog
        defaultScope="global"
        defaultTab="upload"
        open
        onOpenChange={() => {}}
        onImported={() => {}}
      />,
    );
    expect(screen.queryByRole('tab', { name: 'Explore' })).not.toBeNull();
    expect(screen.queryByRole('tab', { name: 'Upload' }) !== null).toBe(machine);
    expect(screen.queryByTestId('upload-form') !== null).toBe(machine);
  });
});
