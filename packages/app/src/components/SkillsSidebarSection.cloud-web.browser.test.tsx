import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { userEvent } from 'vitest/browser';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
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
let activeDocName: string | null = null;
vi.mock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      openTarget: () => {},
      activeDocName,
      activeTarget:
        activeDocName === null
          ? null
          : { kind: 'doc', target: activeDocName, docName: activeDocName },
      openTabs: activeDocName === null ? [] : [activeDocName],
      activateTab: () => {},
    }),
  };
});

const { TooltipProvider } = await import('@/components/ui/tooltip');
const { ExternalHandoffGateProvider } = await import('@/components/handoff/ExternalHandoffGate');
const { bindBrowserBrainPrincipal, brainCapabilities, setBrowserBrainId } = await import(
  '@/lib/brain-capabilities'
);
const { brainPrincipalFor } = await import('@/lib/brain-role-principal.test-helper');
const { switchBrainScope } = await import('@/lib/brain-scope');
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { emitDocumentsChanged } = await import('@/lib/documents-events');
const { SkillsSidebarDock } = await import('./SkillsSidebarDock');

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
const requested: string[] = [];
let answer: () => Response = () => Response.json({ skills: [], truncated: false });

beforeEach(() => {
  activeDocName = null;
  requested.length = 0;
  answer = () => Response.json({ skills: [agentsSkill, claudeSkill], truncated: false });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    return answer();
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

async function openDockAs(role: 'viewer' | 'editor') {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  renderWithI18n(
    <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': true }}>
      <TooltipProvider>
        <ExternalHandoffGateProvider>
          <SkillsSidebarDock />
        </ExternalHandoffGateProvider>
      </TooltipProvider>
    </PersonalSettingsTestProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: /Skills Studio/ }));
}

function treeRoot(): ShadowRoot {
  const root = document.querySelector('file-tree-container')?.shadowRoot;
  if (!root) throw new Error('the skills tree did not mount');
  return root;
}

function shownRow(path: string): HTMLElement | null {
  const row = treeRoot().querySelector<HTMLElement>(`[data-item-path="${path}"]`);
  return row !== null && getComputedStyle(row).display !== 'none' ? row : null;
}

describe('Skills Studio on the Cloud web app', () => {
  beforeEach(() => {
    expect(brainCapabilities().textDocuments).toBe('catalog');
  });

  test("lists the brain's skills from .agents and .claude flat, each with its folder's agent icon", async () => {
    await openDockAs('editor');

    await waitFor(() => expect(shownRow('Brain/consolidate-notes/')).not.toBeNull());
    const claudeRow = shownRow('Brain/release-notes/');
    expect(claudeRow).not.toBeNull();
    expect(treeRoot().querySelector('[data-item-path="Brain/"]')).not.toBeNull();
    expect(shownRow('Brain/')).toBeNull();
    expect(treeRoot().querySelector('[data-item-path^="Global/"]')).toBeNull();

    await waitFor(() =>
      expect(
        shownRow('Brain/consolidate-notes/')
          ?.querySelector('[data-ok-install-cluster]')
          ?.getAttribute('title'),
      ).toBe('In .agents/skills'),
    );
    expect(claudeRow?.querySelector('[data-ok-install-cluster]')?.getAttribute('title')).toBe(
      'In .claude/skills',
    );
  });

  test('a keyboard user with no skill open can Tab into the list and never lands on the hidden scope row', async () => {
    await openDockAs('editor');
    await waitFor(() => expect(shownRow('Brain/consolidate-notes/')).not.toBeNull());

    for (let step = 0; step < 8 && treeRoot().activeElement === null; step += 1) {
      await userEvent.tab();
    }
    const focusedPath = () => treeRoot().activeElement?.getAttribute('data-item-path');
    await waitFor(() => expect(focusedPath()).toBe('Brain/consolidate-notes/'));

    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => expect(focusedPath()).toBe('Brain/release-notes/'));
    await userEvent.keyboard('{Home}');
    await waitFor(() => expect(focusedPath()).toBe('Brain/consolidate-notes/'));
    await userEvent.keyboard('{ArrowUp}');
    await waitFor(() => expect(focusedPath()).toBe('Brain/consolidate-notes/'));
    expect(shownRow('Brain/release-notes/')).not.toBeNull();
  });

  test('with more skills than the dock shows, the tab stop, Home and ArrowLeft stay on skill rows', async () => {
    const many = Array.from({ length: 40 }, (_, i): SkillsListEntry => {
      const name = `skill-${String(i).padStart(2, '0')}`;
      return {
        name,
        scope: 'project',
        path: `.agents/skills/${name}/SKILL.md`,
        installed: true,
        hosts: ['agents'],
      };
    });
    answer = () => Response.json({ skills: many, truncated: false });
    await openDockAs('editor');
    await waitFor(() => expect(shownRow('Brain/skill-00/')).not.toBeNull());

    const stops = () =>
      [...treeRoot().querySelectorAll<HTMLElement>("[role='treeitem'][tabindex='0']")].map((row) =>
        row.getAttribute('data-item-path'),
      );
    expect(stops()).toEqual(['Brain/skill-00/']);

    for (let step = 0; step < 8 && treeRoot().activeElement === null; step += 1) {
      await userEvent.tab();
    }
    const focusedPath = () => treeRoot().activeElement?.getAttribute('data-item-path');
    await waitFor(() => expect(focusedPath()).toBe('Brain/skill-00/'));

    await userEvent.keyboard('{End}');
    await waitFor(() => expect(focusedPath()).toBe('Brain/skill-39/'));
    await userEvent.keyboard('{ArrowLeft}');
    await waitFor(() => expect(focusedPath()).toBe('Brain/skill-39/'));
    await userEvent.keyboard('{Home}');
    await waitFor(() => expect(focusedPath()).toBe('Brain/skill-00/'));
  });

  test('offers New skill and Explore but no Global or Level controls', async () => {
    await openDockAs('editor');
    await waitFor(() => expect(shownRow('Brain/release-notes/')).not.toBeNull());

    expect(screen.getByRole('button', { name: /^New skill/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Explore skills/ })).toBeTruthy();
    expect(screen.queryByText(/Global/)).toBeNull();
    expect(screen.queryByRole('combobox', { name: /Level/ })).toBeNull();
  });

  test('asks only for the brain skills list when the dock opens', async () => {
    await openDockAs('editor');
    await waitFor(() => expect(shownRow('Brain/release-notes/')).not.toBeNull());

    expect(requested.length).toBeGreaterThan(0);
    expect(requested.filter((url) => url !== 'brain:list')).toEqual([]);
  });

  test('a viewer sees the skills but no way to create or add one', async () => {
    await openDockAs('viewer');

    await waitFor(() => expect(shownRow('Brain/release-notes/')).not.toBeNull());
    expect(screen.queryByRole('button', { name: /^New skill/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Explore skills/ })).toBeNull();
  });

  test('a brain with no skills says so and offers New skill and Explore', async () => {
    answer = () => Response.json({ skills: [], truncated: false });
    await openDockAs('editor');

    const empty = await screen.findByTestId('skills-empty-state');
    expect(within(empty).getByText('No skills yet.')).toBeTruthy();
    expect(within(empty).getByRole('button', { name: 'New skill' })).toBeTruthy();
    expect(within(empty).getByRole('button', { name: 'Explore skills' })).toBeTruthy();
  });

  test('a skill the list drops after a files change leaves the dock', async () => {
    await openDockAs('editor');
    await waitFor(() => expect(shownRow('Brain/release-notes/')).not.toBeNull());

    answer = () => Response.json({ skills: [agentsSkill], truncated: false });
    emitDocumentsChanged(['files'], { dirs: ['.claude/skills/release-notes'] });

    await waitFor(() => expect(shownRow('Brain/release-notes/')).toBeNull());
    expect(shownRow('Brain/consolidate-notes/')).not.toBeNull();
  });

  test('refreshing the catalog keeps bulk selection and restores the open row without moving menu focus', async () => {
    const newSkill: SkillsListEntry = {
      ...agentsSkill,
      name: 'new-skill',
      path: '.agents/skills/new-skill/SKILL.md',
    };
    activeDocName = '.agents/skills/new-skill/SKILL.md';
    const openRow = 'Brain/new-skill/SKILL.md';
    const bulkRows = ['Brain/consolidate-notes/', 'Brain/release-notes/'];
    const menuRow = 'Brain/release-notes/';
    const selectedPaths = () =>
      [...treeRoot().querySelectorAll('[aria-selected="true"][data-item-path]')].map((row) =>
        row.getAttribute('data-item-path'),
      );

    await openDockAs('editor');
    await waitFor(() => expect(shownRow(menuRow)).not.toBeNull());
    expect(shownRow(openRow)).toBeNull();

    answer = () =>
      Response.json({ skills: [agentsSkill, claudeSkill, newSkill], truncated: false });
    emitDocumentsChanged(['files'], { dirs: ['.agents/skills/new-skill'] });
    await waitFor(() => expect(selectedPaths()).toEqual([openRow]));

    for (const path of bulkRows) {
      const row = shownRow(path) ?? expect.unreachable(`Missing row ${path}`);
      await userEvent.click(row, { modifiers: ['ControlOrMeta'] });
    }
    await waitFor(() => expect(selectedPaths()).toEqual(expect.arrayContaining(bulkRows)));

    const unservableSkill: SkillsListEntry = { ...claudeSkill, unservableReason: 'name_missing' };
    answer = () =>
      Response.json({ skills: [agentsSkill, unservableSkill, newSkill], truncated: false });
    emitDocumentsChanged(['files'], { dirs: ['.claude/skills/release-notes'] });
    await waitFor(() => expect(shownRow(menuRow)?.textContent).toContain('Not on MCP'));
    expect(selectedPaths()).toEqual(expect.arrayContaining(bulkRows));

    for (const path of bulkRows) {
      const row = shownRow(path) ?? expect.unreachable(`Missing row ${path}`);
      await userEvent.click(row, { modifiers: ['ControlOrMeta'] });
    }
    await waitFor(() => expect(selectedPaths()).toEqual([openRow]));

    const activeRow = shownRow(openRow) ?? expect.unreachable('Missing open skill row');
    activeRow.focus();
    await userEvent.keyboard('{Control>}[Space]{/Control}');
    await waitFor(() => expect(selectedPaths()).toEqual([]));
    const row = shownRow(menuRow) ?? expect.unreachable('Missing Move to row');
    await userEvent.click(row, { button: 'right' });
    const move = await screen.findByRole('menuitem', { name: 'Move to .agents' });
    move.focus();
    expect(document.activeElement).toBe(move);

    answer = () =>
      Response.json({ skills: [agentsSkill, claudeSkill, newSkill], truncated: false });
    emitDocumentsChanged(['files'], { dirs: ['.claude/skills/release-notes'] });
    await waitFor(() => {
      const refreshed = shownRow(menuRow) ?? expect.unreachable('Missing refreshed skill row');
      expect(refreshed.textContent).not.toContain('Not on MCP');
    });
    expect(screen.getByRole('menuitem', { name: 'Move to .agents' })).toBe(move);
    expect(document.activeElement).toBe(move);
    await waitFor(() => expect(selectedPaths()).toEqual([openRow]));
  });

  test('a skill whose name another agent folder also holds opens its own copy from its row', async () => {
    const copyIn = (host: 'agents' | 'claude', other: 'agents' | 'claude'): SkillsListEntry => ({
      name: 'tidy-notes',
      scope: 'project',
      path: `.${host}/skills/tidy-notes/SKILL.md`,
      installed: true,
      hosts: [host],
      conflictHosts: [other],
    });
    answer = () =>
      Response.json({
        skills: [copyIn('agents', 'claude'), copyIn('claude', 'agents')],
        truncated: false,
      });
    const startUrl = `${window.location.pathname}${window.location.search}`;
    onTestFinished(() => window.history.replaceState(null, '', startUrl));
    await openDockAs('editor');
    await waitFor(() => expect(shownRow('Brain/tidy-notes (.agents)/')).not.toBeNull());
    const claudeRow = shownRow('Brain/tidy-notes (claude)/') ?? expect.unreachable('claude row');

    await userEvent.click(claudeRow);

    await waitFor(() =>
      expect(window.location.hash).toBe('#/__skills__/.claude/skills/tidy-notes/SKILL.md'),
    );
  });

  test('a skills list that fails to load says so and lists the skills after Retry', async () => {
    answer = () => Response.json({ message: 'Brain unavailable.' }, { status: 500 });
    await openDockAs('editor');

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText("Couldn't load skills.")).toBeTruthy();

    answer = () => Response.json({ skills: [claudeSkill], truncated: false });
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(shownRow('Brain/release-notes/')).not.toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

test('a host that shows Global skills keeps the Brain and Global group rows', async () => {
  serveDeviceSkills();
  cloudWebMark.remove();
  setBrainRuntime(false);
  onTestFinished(() => {
    document.head.prepend(cloudWebMark);
    setBrainRuntime(true);
  });
  expect(brainCapabilities().textDocuments).toBe('by-name');
  await openDockAs('editor');

  await waitFor(() => expect(shownRow('Brain/release-notes/')).not.toBeNull());
  expect(shownRow('Brain/')).not.toBeNull();
  expect(shownRow('Global/')).not.toBeNull();
});
