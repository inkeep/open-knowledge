import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { cleanup, screen, waitFor } from '@testing-library/react';
import axe from 'axe-core';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const cloudWebMark = document.createElement('meta');
cloudWebMark.name = LAUNCHER_SHELL_META_NAME;
cloudWebMark.content = CLOUD_WEB_SHELL_META_CONTENT;
document.head.prepend(cloudWebMark);

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/lib/brain-api-fetch', () => ({
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  callBrainSkills: (operation: string) => fetch(`brain:${operation}`),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildSkillHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      openTarget: () => {},
      activeDocName: null,
      activeTarget: null,
      openTabs: [],
      activateTab: () => {},
      closeDocument: () => {},
      closeTabs: () => {},
      providerPool: null,
    }),
  };
});

const { TooltipProvider } = await import('@/components/ui/tooltip');
const { installClients } = await import('@/lib/data/clients/installed-clients');
const { bindBrowserBrainPrincipal, brainCapabilities, setBrowserBrainId } = await import(
  '@/lib/brain-capabilities'
);
const { brainPrincipalFor } = await import('@/lib/brain-role-principal.test-helper');
const { switchBrainScope } = await import('@/lib/brain-scope');
const { SkillsSidebarDock } = await import('./SkillsSidebarDock');
const { SkillEditorActions } = await import('./SkillEditorActions');
type Clients = import('@/lib/data/clients/clients').Clients;

const rules = {
  runOnly: { type: 'tag' as const, values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
};

const agentsSkill: SkillsListEntry = {
  name: 'consolidate-notes',
  scope: 'project',
  path: '.agents/skills/consolidate-notes/SKILL.md',
  installed: true,
  hosts: ['agents'],
};
const claudeSkill: SkillsListEntry = {
  name: 'release-notes',
  scope: 'project',
  path: '.claude/skills/release-notes/SKILL.md',
  installed: true,
  hosts: ['claude'],
};

const originalFetch = globalThis.fetch;
let answerInstall: () => Promise<Response> = async () => Response.json({});

beforeEach(() => {
  expect(brainCapabilities().textDocuments).toBe('catalog');
  installClients({ cloudServer: 'https://cloud.example' } as unknown as Clients);
  switchBrainScope({ brainPath: '/acme/handbook' });
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === 'brain:moveToAgents') return answerInstall();
    return Response.json({ skills: [agentsSkill, claudeSkill], truncated: false });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  localStorage.removeItem('ok-skills-dock-expanded-v1');
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
});

afterAll(() => {
  cloudWebMark.remove();
});

async function seriousViolations(element: Element) {
  const result = await axe.run(element, rules);
  expect(result.passes.length).toBeGreaterThan(0);
  return result.violations
    .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
    .map((violation) => ({
      id: violation.id,
      targets: violation.nodes.map((node) => node.target.join(' ')),
    }));
}

async function openDock() {
  renderWithI18n(
    <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': true }}>
      <TooltipProvider>
        <SkillsSidebarDock />
      </TooltipProvider>
    </PersonalSettingsTestProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: /Skills Studio/ }));
  const tree = await waitFor(() => {
    const root = document.querySelector('file-tree-container')?.shadowRoot;
    const row = root?.querySelector(
      '[data-item-path="Brain/release-notes/"] [data-ok-install-cluster]',
    );
    if (!root || !row) throw new Error('the skills tree has not listed the skills yet');
    return root;
  });
  return { dock: screen.getByTestId('skills-dock'), tree };
}

function renderToolbar() {
  renderWithI18n(
    <TooltipProvider>
      <SkillEditorActions
        scope={claudeSkill.scope}
        name={claudeSkill.name}
        path={claudeSkill.path}
      />
    </TooltipProvider>,
  );
  return document.body;
}

describe('Skills Studio on the Cloud web app meets WCAG 2.1 AA', () => {
  test('the dock and its skills tree have no serious or critical violations', async () => {
    const { dock, tree } = await openDock();

    const unlabelled = document.createElement('img');
    unlabelled.src =
      'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/%3E';
    tree.append(unlabelled);
    try {
      const control = await axe.run(dock, rules);
      expect(control.violations.map((violation) => violation.id)).toContain('image-alt');
    } finally {
      unlabelled.remove();
    }

    expect(await seriousViolations(dock)).toEqual([]);
  });

  test('the How to use dialog has no serious or critical violations', async () => {
    await openDock();
    await userEvent.click(screen.getByRole('button', { name: /^How to use skills/ }));
    const dialog = await screen.findByRole('dialog', {
      name: "Use this brain's skills from any agent",
    });
    expect(await screen.findByTitle('cloud.example/mcp')).toBeVisible();

    expect(await seriousViolations(dialog)).toEqual([]);
  });

  test('the Move to .agents toolbar has no serious or critical violations while idle, moving or refused', async () => {
    const install = Promise.withResolvers<Response>();
    answerInstall = () => install.promise;
    const toolbar = renderToolbar();

    const move = await screen.findByRole('button', { name: 'Move to .agents' });
    expect(await seriousViolations(toolbar)).toEqual([]);

    await userEvent.click(move);
    await screen.findByRole('button', { name: /Moving to \.agents/ });
    expect(await seriousViolations(toolbar)).toEqual([]);

    install.resolve(
      Response.json(
        {
          type: 'urn:openknowledge:error:doc-already-exists',
          title: 'taken',
          linkRefusal: 'name_taken',
        },
        { status: 409 },
      ),
    );
    expect(
      await screen.findByRole('button', { name: "Couldn't move" }),
    ).toHaveAccessibleDescription(
      /^Couldn't move release-notes to \.agents\/skills\. Something else named release-notes is already in \.agents\/skills\./,
    );
    expect(await seriousViolations(toolbar)).toEqual([]);
  });
});
