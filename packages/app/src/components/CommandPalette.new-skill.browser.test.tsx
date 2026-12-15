import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { cleanup } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const skills = vi.hoisted(() => {
  const settlers: (() => void)[] = [];
  return {
    saved: [] as string[],
    opened: [] as string[],
    settleSaves() {
      for (const settle of settlers.splice(0)) settle();
    },
    startAttempt() {
      settlers.length = 0;
      skills.saved.length = 0;
      skills.opened.length = 0;
    },
    pendingSave(scope: string, name: string) {
      skills.saved.push(`${scope}:${name}`);
      return new Promise<{ ok: true; created: true; warnings: []; path: string }>((resolve) => {
        settlers.push(() =>
          resolve({ ok: true, created: true, warnings: [], path: `${name}/SKILL.md` }),
        );
      });
    },
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useOpenBlobRunner: () => null,
    useDocumentContext: () => ({ activeDocName: null, activeTarget: null }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return { ...actual, useHandoffDispatch: () => ({ dispatch: async () => {} }) };
});

vi.doMock('@/hooks/use-skills', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-skills')>();
  return {
    ...actual,
    useSkills: () => ({ status: 'ready', data: [], machinePending: false, machineError: null }),
  };
});

vi.doMock('@/hooks/use-open-skill', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-open-skill')>();
  return {
    ...actual,
    useOpenSkill: () => (scope: string, name: string) => skills.opened.push(`${scope}:${name}`),
  };
});

vi.doMock('@/lib/skills-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/skills-api')>();
  return {
    ...actual,
    saveSkill: (input: { scope: string; name: string }) =>
      skills.pendingSave(input.scope, input.name),
  };
});

const { CommandPalette } = await import('./CommandPalette');

beforeEach(() => {
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
      location.href,
    );
    if (method === 'QUERY' && pathname === '/v1/brains/local/search')
      return Promise.resolve(
        Response.json({
          items: [],
          elapsedMs: 0,
        } satisfies PublicApiOutputs['brains']['search']),
      );
    if (method === 'GET' && pathname === '/v1/brains/local') {
      const refused = publicApiErrorEnvelope('NOT_FOUND', 'Project not found', { defined: true });
      return Promise.resolve(
        new Response(refused.body, { status: refused.status, headers: refused.headers }),
      );
    }
    return beneath(input, init);
  });
  skills.startAttempt();
  setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: false } });
});

afterEach(() => {
  skills.startAttempt();
  cleanup();
  vi.unstubAllGlobals();
  __resetServerCapabilitiesStoreForTests();
});

function Workspace() {
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider>
      <Button type="button" onClick={() => setOpen(true)}>
        Search
      </Button>
      <BaseToaster />
      <CommandPalette open={open} onOpenChange={setOpen} />
    </TooltipProvider>
  );
}

async function runNewSkillFromThePalette() {
  await userEvent.click(page.getByRole('button', { name: 'Search' }));
  await userEvent.fill(page.getByRole('combobox'), 'new skill');
  await userEvent.click(page.getByTestId('command-palette-new-skill'));
  await expect.poll(() => page.getByRole('combobox').query()).toBeNull();
}

test('New skill run again from a reopened palette while the first save is pending creates one project skill, and a run after it settles starts another', async () => {
  renderWithI18n(<Workspace />);

  await runNewSkillFromThePalette();
  await expect.poll(() => skills.saved).toEqual(['project:new-skill']);
  await runNewSkillFromThePalette();
  skills.settleSaves();

  await expect.poll(() => skills.opened).toEqual(['project:new-skill']);
  await expect
    .poll(() => shownNotices().map((notice) => notice.title))
    .toEqual(['Skill new-skill created']);
  expect(skills.saved).toEqual(['project:new-skill']);

  await runNewSkillFromThePalette();
  await expect.poll(() => skills.saved).toEqual(['project:new-skill', 'project:new-skill']);
  skills.settleSaves();

  await expect.poll(() => skills.opened).toEqual(['project:new-skill', 'project:new-skill']);
  await expect
    .poll(() => shownNotices().map((notice) => notice.title))
    .toEqual(['Skill new-skill created', 'Skill new-skill created']);
});
