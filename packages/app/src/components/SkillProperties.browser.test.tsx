import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { SkillCostTiers } from '@inkeep/openknowledge-core';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { switchBrainScope } from '@/lib/brain-scope';
import { brainApiQuery, brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ManagedArtifactProperties } from './ManagedArtifactProperties';
import { PropertyProvider } from './PropertyContext';
import { SkillProperties } from './SkillProperties';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    activePath: null,
    openTabs: [],
    remapTabIds: () => {},
    documentViewOf: () => 'studio',
  }),
}));

type ListedSkill = PublicApiOutputs['brains']['skills']['list']['items'][number];

function skill(
  name: string,
  host: 'agents' | 'claude',
  size: SkillCostTiers | null = null,
): ListedSkill {
  return {
    name,
    path: `.${host}/skills/${name}/SKILL.md`,
    hosts: [host],
    description: null,
    symlinkedHosts: [],
    forks: [],
    filePaths: [],
    size,
    unservableReason: null,
    managed: false,
    origin: null,
    modified: false,
    revertable: false,
    plugin: null,
  };
}

const CLAUDE_COPY = '.claude/skills/release-notes';
const AGENTS_COPY = '.agents/skills/release-notes';
const CLAUDE_FOLDER_ID = generateResourceId('folder');
const ORIGINAL_URL = window.location.href;
const releaseNotes: ListedSkill = {
  ...skill('release-notes', 'agents'),
  forks: [{ host: 'claude', path: `${CLAUDE_COPY}/SKILL.md`, description: null }],
};
const soloNotes = skill('solo-notes', 'claude');

let skills: ListedSkill[];
let renames: { route: string; body: unknown }[];

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  skills = [releaseNotes, soloNotes];
  renames = [];
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const route = brainApiRoute(input);
    if (route?.endsWith('/rename') && init?.method === 'POST') {
      renames.push({ route, body: JSON.parse(String(init.body)) });
      const renamed = skill('renamed', 'claude');
      skills = [...skills, renamed];
      return Response.json(renamed);
    }
    if ((init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() !== 'GET')
      return beneath(input, init);
    if (route === 'skills')
      return Response.json({ items: skills, nextCursor: null, etag: null, hostAliases: {} });
    if (route === 'skills/release-notes') return Response.json(releaseNotes);
    if (route === 'folders/lookup' && brainApiQuery(input).get('path') === CLAUDE_COPY)
      return Response.json({ id: CLAUDE_FOLDER_ID, path: CLAUDE_COPY });
    return beneath(input, init);
  });
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  window.history.replaceState(null, '', ORIGINAL_URL);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function openSkill(documentPath: string, name: string) {
  const document = new Y.Doc();
  const source = document.getText('source');
  source.insert(0, `---\nname: ${name}\ndescription: initial desc\n---\n\n# Body\n`);
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://localhost:1/collab',
    autoConnect: false,
  });
  const provider = new HocuspocusProvider({
    document,
    name: documentPath,
    websocketProvider,
  });
  onTestFinished(() => {
    provider.destroy();
    websocketProvider.destroy();
    document.destroy();
  });
  return { provider, source };
}

function renderPropertiesOf(documentPath: string, name = 'release-notes') {
  const { provider } = openSkill(documentPath, name);
  renderWithI18n(
    <PropertyProvider>
      <ManagedArtifactProperties documentPath={documentPath} provider={provider} />
    </PropertyProvider>,
  );
}

test.each([
  [`${CLAUDE_COPY}/SKILL.md`, CLAUDE_COPY, AGENTS_COPY],
  [`${AGENTS_COPY}/SKILL.md`, AGENTS_COPY, CLAUDE_COPY],
])(
  'the properties of %s say where that skill is saved when another skill shares its name',
  async (documentPath, own, other) => {
    renderPropertiesOf(documentPath);

    const savedTo = (await screen.findByText(own, { selector: 'code' })).closest('p')?.textContent;
    expect(savedTo).toContain(`Saved to ${own}`);
    expect(savedTo).not.toContain(other);
  },
);

async function renameFromNameField(documentPath: string, name: string) {
  renderPropertiesOf(documentPath, name);
  await screen.findByText(documentPath.replace(/\/SKILL\.md$/, ''), { selector: 'code' });
  const input = page.getByRole('textbox', { name: 'name' });
  await input.fill('renamed');
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(renames).toHaveLength(1));
  return renames[0];
}

test('renaming the .claude one of two same-named skills from its name field sends its folder', async () => {
  expect(await renameFromNameField(`${CLAUDE_COPY}/SKILL.md`, 'release-notes')).toEqual({
    route: 'skills/release-notes/rename',
    body: { toName: 'renamed', folderId: CLAUDE_FOLDER_ID },
  });
});

test('renaming a skill no other skill shares a name with from its name field sends no folder', async () => {
  expect(await renameFromNameField(soloNotes.path, soloNotes.name)).toEqual({
    route: 'skills/solo-notes/rename',
    body: { toName: 'renamed' },
  });
});

function renderFoo(onRename = vi.fn<(next: string) => void>()) {
  const { provider, source } = openSkill('__skill__/project/foo', 'foo');
  renderWithI18n(
    <PropertyProvider>
      <SkillProperties provider={provider} scope="project" name="foo" onRename={onRename} />
    </PropertyProvider>,
  );
  return { onRename, source };
}

describe('SkillProperties (CRDT)', () => {
  test('renders the reused document property panel with the doc frontmatter', () => {
    renderFoo();

    expect(screen.getByTestId('property-panel')).toBeVisible();
    expect(screen.getByDisplayValue('initial desc')).toBeVisible();
  });

  test('committing a changed name fires onRename (a git-mv rename), not a patch', () => {
    const { onRename, source } = renderFoo();
    const name = screen.getByRole('textbox', { name: 'name' });
    fireEvent.change(name, { target: { value: 'bar' } });
    fireEvent.blur(name);

    expect(onRename).toHaveBeenCalledWith('bar');
    expect(source.toString()).toContain('name: foo');
  });

  test('an unchanged name does not fire onRename', () => {
    const { onRename } = renderFoo();
    fireEvent.blur(screen.getByRole('textbox', { name: 'name' }));

    expect(onRename).not.toHaveBeenCalled();
  });

  test('renders the name identity field inside the Properties panel', () => {
    renderFoo();

    expect(screen.getByTestId('property-panel')).toContainElement(
      screen.getByRole('textbox', { name: 'name' }),
    );
  });
});

describe('SkillProperties tokens row', () => {
  test('shows the three tiers from the list entry, bare and ~-prefixed', async () => {
    skills = [skill('foo', 'claude', { alwaysOn: 40, onTrigger: 3218, onDemand: 916 })];
    renderFoo();

    const row = await screen.findByTestId('skill-cost-value');
    for (const text of ['40', '3.2k', '916', 'description', 'SKILL.md', 'other', 'total', '4.2k']) {
      expect(row.textContent).toContain(text);
    }
    expect(screen.queryAllByRole('img')).toHaveLength(0);
  });

  test('hides the row when the entry carries no size (older server)', async () => {
    const error = vi.spyOn(console, 'error');
    skills = [skill('foo', 'claude')];
    renderFoo();

    expect(await screen.findByText('.claude/skills/foo', { selector: 'code' })).toBeVisible();
    expect(screen.queryByTestId('skill-cost-value')).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  test('marks tiers over their published budget and leaves on-demand bare', async () => {
    skills = [skill('foo', 'claude', { alwaysOn: 250, onTrigger: 6000, onDemand: 40000 })];
    renderFoo();

    const marks = await screen.findAllByRole('img');
    expect(marks).toHaveLength(2);
    for (const mark of marks) {
      expect(mark).toHaveAccessibleName(/over the .* token budget/);
    }
    expect(screen.getByTestId('skill-cost-value').textContent).toContain('40k');
  });
});
