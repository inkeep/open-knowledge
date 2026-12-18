import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { hideDeviceSkills, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ImportSkillDialog } from './ImportSkillDialog';
import { SkillLevelSelect } from './SkillLevelSelect';

vi.mock('@/hooks/use-skill-directory', () => ({
  useSkillDirectory: () => ({ addedScopes: () => [], openResult: () => {} }),
}));

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  setBrainRuntime(false);
});

describe('Skills Studio controls on the text-only runtime', () => {
  test('the project or machine scope choice is not offered', () => {
    setBrainRuntime(true);
    renderWithI18n(<SkillLevelSelect value="project" onRequestMove={() => {}} />);
    expect(screen.queryByTestId('skill-level-select')).toBeNull();
    cleanup();

    setBrainRuntime(false);
    serveDeviceSkills();
    renderWithI18n(<SkillLevelSelect value="project" onRequestMove={() => {}} />);
    expect(screen.queryByTestId('skill-level-select')).not.toBeNull();
  });

  test('the add-skill dialog offers Explore without an Upload tab, even when asked to open on it', () => {
    setBrainRuntime(true);
    renderWithI18n(
      <ImportSkillDialog
        defaultScope="project"
        defaultTab="upload"
        open
        onOpenChange={() => {}}
        onImported={() => {}}
      />,
    );
    expect(screen.queryByRole('tab', { name: 'Upload' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Explore', selected: true })).toBeVisible();
    expect(screen.getByLabelText('Search skills')).toBeVisible();
    expect(screen.getByRole('dialog', { name: 'Add skill' }).textContent).not.toMatch(/upload/i);
    cleanup();

    setBrainRuntime(false);
    serveDeviceSkills();
    renderWithI18n(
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
    setBrainRuntime(true);
    if (machine) serveDeviceSkills();
    else hideDeviceSkills();
  });

  test(`the project or machine scope choice is ${machine ? 'offered' : 'not offered'}`, () => {
    renderWithI18n(<SkillLevelSelect value="project" onRequestMove={() => {}} />);
    expect(screen.queryByTestId('skill-level-select') !== null).toBe(machine);
  });

  test(`the add-skill dialog ${machine ? 'offers' : 'hides'} the Upload tab`, () => {
    renderWithI18n(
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
    expect(screen.queryByTestId('skill-import-disclosure') !== null).toBe(machine);
  });
});
