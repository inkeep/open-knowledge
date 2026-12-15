import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createEmptyEditorWorkspace } from '@/editor/editor-panes';
import { readSkillsAfterNow } from '@/hooks/use-skills';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { isOptimisticallyMoving } from '@/lib/documents-events';
import type { MoveSkillScopeResult } from '@/lib/skills-api';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const answers: { name: string; settle: (result: MoveSkillScopeResult) => void }[] = [];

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
vi.mock('@/lib/skills-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skills-api')>()),
  moveSkillScope: ({ name }: { name: string }) => {
    const answered = Promise.withResolvers<MoveSkillScopeResult>();
    answers.push({ name, settle: answered.resolve });
    return answered.promise;
  },
}));

const { SkillsTree } = await import('./SkillsTree');
type SkillActions = import('./skill-actions').SkillActions;

function brainSkill(name: string): SkillsListEntry {
  return {
    name,
    scope: 'project',
    path: `.agents/skills/${name}/SKILL.md`,
    installed: true,
    hosts: ['agents'],
  };
}

afterEach(async () => {
  await vi.waitFor(() => {
    for (const { settle } of answers.splice(0)) settle(refused());
    expect(['alpha', 'beta'].filter((name) => isOptimisticallyMoving('project', name))).toEqual([]);
  });
  cleanup();
  setBrowserBrainId(null);
});

async function moveBothToGlobal(): Promise<void> {
  serveDeviceSkills();
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  renderWithI18n(
    <TooltipProvider>
      <BaseToaster />
      <SkillsTree
        paths={['PROJECT/', 'PROJECT/alpha', 'PROJECT/beta']}
        activePath={undefined}
        initialExpandedPaths={['PROJECT/']}
        onExpandedChange={() => {}}
        sort={() => 0}
        skillByPrefix={
          new Map([
            ['PROJECT/alpha', brainSkill('alpha')],
            ['PROJECT/beta', brainSkill('beta')],
          ])
        }
        detectedByPrefix={new Map()}
        groupByPrefix={new Map()}
        labelToScope={new Map([['PROJECT', 'project']])}
        scopeDescription={{ global: 'Global', project: 'Project' }}
        existingNames={{ global: new Set(), project: new Set(['alpha', 'beta']) }}
        actions={{} as SkillActions}
        onOpenSkillMd={() => {}}
        onOpenFile={() => {}}
        onOpenDetected={() => {}}
        onOpenManaged={() => {}}
        onNewSkill={() => {}}
        onAddSkill={() => {}}
      />
    </TooltipProvider>,
  );
  const alpha = page.getByRole('treeitem', { name: /^alpha/ });
  const beta = page.getByRole('treeitem', { name: /^beta/ });
  await alpha.click({ modifiers: ['ControlOrMeta'] });
  await beta.click({ modifiers: ['ControlOrMeta'] });
  await alpha.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move 2 to Global' }).click();
}

function moved(): MoveSkillScopeResult {
  return { ok: true, scope: 'global', droppedLocations: [] };
}

function refused(): MoveSkillScopeResult {
  return {
    ok: false,
    error: 'Already in Global',
    outcome: { kind: 'coherent', moveState: 'nothing_written' },
    droppedLocations: [],
  };
}

function unanswered(): MoveSkillScopeResult {
  return {
    ok: false,
    error: 'No answer',
    outcome: { kind: 'unverified' },
    droppedLocations: [],
  };
}

test('moving two skills to Global takes both away before the first answer', async () => {
  await moveBothToGlobal();

  await expect.poll(() => answers.map(({ name }) => name)).toEqual(['alpha']);
  expect(isOptimisticallyMoving('project', 'alpha')).toBe(true);
  expect(isOptimisticallyMoving('project', 'beta')).toBe(true);

  answers[0]?.settle(moved());

  await expect.poll(() => answers.map(({ name }) => name)).toEqual(['alpha', 'beta']);
  expect(isOptimisticallyMoving('project', 'beta')).toBe(true);
  answers[1]?.settle(moved());

  await expect.poll(() => isOptimisticallyMoving('project', 'beta')).toBe(false);
});

test('a skill whose move is refused comes back once its own answer arrives', async () => {
  await moveBothToGlobal();
  await expect.poll(() => answers).toHaveLength(1);

  answers[0]?.settle(moved());
  await expect.poll(() => answers).toHaveLength(2);
  expect(isOptimisticallyMoving('project', 'beta')).toBe(true);

  answers[1]?.settle(refused());

  await expect.poll(() => isOptimisticallyMoving('project', 'beta')).toBe(false);
  await expect
    .element(page.getByRole('heading', { name: "Couldn't move beta: Already in Global" }))
    .toBeVisible();
});

test('leaving the brain mid-move brings back every skill not yet moved', async () => {
  const previous = getBrainScope();
  onTestFinished(() => switchBrainScope(previous));
  await moveBothToGlobal();
  await expect.poll(() => answers).toHaveLength(1);
  expect(isOptimisticallyMoving('project', 'beta')).toBe(true);

  switchBrainScope({ brainPath: '/ws/another-skills-project' });

  await expect.poll(() => isOptimisticallyMoving('project', 'beta')).toBe(false);
  expect(isOptimisticallyMoving('project', 'alpha')).toBe(false);
});

test('a skill whose move may have happened stays away until a skills read succeeds', async () => {
  await moveBothToGlobal();
  await expect.poll(() => answers).toHaveLength(1);
  answers[0]?.settle(moved());
  await expect.poll(() => answers).toHaveLength(2);
  const skillReads: PromiseWithResolvers<Response>[] = [];
  let readsSucceed = false;
  const listed = () => Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} });
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes('skills')) return Promise.resolve(new Response(null, { status: 404 }));
      const read = Promise.withResolvers<Response>();
      skillReads.push(read);
      if (readsSucceed) read.resolve(listed());
      return read.promise;
    }),
  );
  onTestFinished(() => {
    for (const read of skillReads) read.resolve(listed());
    vi.unstubAllGlobals();
  });

  answers[1]?.settle(unanswered());

  await expect.poll(() => skillReads).toHaveLength(1);
  expect(isOptimisticallyMoving('project', 'beta')).toBe(true);
  await expect
    .element(page.getByText('Could not confirm moving beta. Check Skills before trying again.'))
    .toBeVisible();

  skillReads[0]?.resolve(Response.json({ error: 'not served here' }, { status: 503 }));
  const laterReader = new AbortController();
  onTestFinished(() => laterReader.abort());
  await expect
    .poll(() => {
      void readSkillsAfterNow(laterReader.signal);
      return skillReads.length;
    })
    .toBe(2);
  expect(isOptimisticallyMoving('project', 'beta')).toBe(true);

  readsSucceed = true;
  for (const read of skillReads.slice(1)) read.resolve(listed());

  await expect.poll(() => isOptimisticallyMoving('project', 'beta')).toBe(false);
});
