import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { act, cleanup } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createEmptyEditorWorkspace } from '@/editor/editor-panes';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildSkillHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    getCommittedWorkspace: createEmptyEditorWorkspace,
    remapTabIds: () => {},
  }),
}));
vi.mock('@/components/SkillBulkDeleteDialog', () => ({ SkillBulkDeleteDialog: () => null }));

const { SkillsTree } = await import('./SkillsTree');
type SkillActions = import('./skill-actions').SkillActions;
type ProvenanceBucket = import('@/lib/skill-provenance-bucket').ProvenanceBucket;

const groupedSkill: SkillsListEntry = {
  name: 'release-notes',
  scope: 'project',
  path: '.claude/skills/release-notes/SKILL.md',
  installed: true,
  hosts: ['claude'],
};

const GROUP: ProvenanceBucket = {
  kind: 'source',
  id: 'acme/skills',
  publisher: null,
  url: null,
};

const stylesheet = document.createElement('style');

beforeAll(async () => {
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
});

function rowAt(path: string): HTMLElement {
  for (const host of document.querySelectorAll('*')) {
    const row = host.shadowRoot?.querySelector<HTMLElement>(
      `[data-type="item"][data-item-path="${path}"]`,
    );
    if (row) return row;
  }
  throw new Error(`the Skills tree shows no row for ${path}`);
}

function shownDots(row: HTMLElement): HTMLElement | null {
  const dots = row.querySelector<HTMLElement>('[data-item-action-affordance]');
  return dots !== null && getComputedStyle(dots).visibility === 'visible' ? dots : null;
}

async function tapAtDotsOf(source: HTMLElement, row: HTMLElement): Promise<void> {
  const dots = shownDots(source);
  if (dots === null) throw new Error('the row shows no menu cue');
  const { left, width } = dots.getBoundingClientRect();
  const { top, height } = row.getBoundingClientRect();
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const point = { x: frame.left + left + width / 2, y: frame.top + top + height / 2 };
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('on a touch screen a group a viewer can do nothing with shows no menu cue, and a tap there still opens or closes it, until the viewer may edit', async () => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('viewer'));
  renderWithI18n(
    <TooltipProvider>
      <div className="h-96 w-80">
        <SkillsTree
          paths={[
            'PROJECT/acme/release-notes/SKILL.md',
            'PROJECT/acme/release-notes/references/style.md',
            'PROJECT/acme/onboarding/SKILL.md',
          ]}
          activePath={undefined}
          initialExpandedPaths={['PROJECT/', 'PROJECT/acme/']}
          onExpandedChange={() => {}}
          sort={() => 0}
          skillByPrefix={new Map([['PROJECT/acme/release-notes', groupedSkill]])}
          detectedByPrefix={new Map()}
          groupByPrefix={new Map([['PROJECT/acme', GROUP]])}
          labelToScope={new Map([['PROJECT', 'project']])}
          scopeDescription={{ global: 'Global', project: 'Project' }}
          existingNames={{ global: new Set(), project: new Set(['release-notes']) }}
          actions={{} as SkillActions}
          onOpenSkillMd={() => {}}
          onOpenFile={() => {}}
          onOpenDetected={() => {}}
          onOpenManaged={() => {}}
          onNewSkill={() => {}}
          onAddSkill={() => {}}
        />
      </div>
    </TooltipProvider>,
  );
  await expect.poll(() => rowAt('PROJECT/acme/').getAttribute('aria-expanded')).toBe('true');
  await expect.poll(() => shownDots(rowAt('PROJECT/acme/release-notes/'))).not.toBeNull();
  expect(shownDots(rowAt('PROJECT/acme/'))).toBeNull();

  await tapAtDotsOf(rowAt('PROJECT/acme/release-notes/'), rowAt('PROJECT/acme/'));

  await expect.poll(() => rowAt('PROJECT/acme/').getAttribute('aria-expanded')).toBe('false');

  act(() => {
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'principal-viewer'));
  });

  await expect.poll(() => shownDots(rowAt('PROJECT/acme/'))).not.toBeNull();
});
