import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/lib/brain-api-fetch', () => ({
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  callBrainSkills: (operation: string, { body }: { body?: unknown } = {}) =>
    fetch(`brain:${operation}`, {
      method: body === undefined ? 'GET' : 'POST',
      body: JSON.stringify(body),
    }),
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      openTabs: [],
      closeDocument: () => {},
      closeTabs: () => {},
      providerPool: null,
      documentViewOf: () => 'studio',
    }),
  };
});

const { ManagedArtifactProperties } = await import('./ManagedArtifactProperties');
const { PropertyProvider } = await import('./PropertyContext');

const agentsSkill: SkillsListEntry = {
  name: 'release-notes',
  scope: 'project',
  path: '.agents/skills/release-notes/SKILL.md',
  installed: true,
  hosts: ['agents'],
};
const claudeSkill: SkillsListEntry = {
  ...agentsSkill,
  path: '.claude/skills/release-notes/SKILL.md',
  hosts: ['claude'],
  hostQualifier: 'claude',
  conflictHosts: ['agents', 'claude'],
};

const soloSkill: SkillsListEntry = {
  name: 'solo-notes',
  scope: 'project',
  path: '.claude/skills/solo-notes/SKILL.md',
  installed: true,
  hosts: ['claude'],
};

const originalFetch = globalThis.fetch;
let posts: Record<string, unknown>[] = [];

beforeEach(() => {
  posts = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ committed: true, to: '.claude/skills/renamed', from: '' });
    }
    return Response.json({ skills: [agentsSkill, claudeSkill, soloSkill], truncated: false });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function renderPropertiesOf(documentPath: string, name = 'release-notes') {
  const document = new Y.Doc();
  document.getText('source').insert(0, `---\nname: ${name}\ndescription: Notes.\n---\n\n# Notes\n`);
  const provider = {
    document,
    configuration: { name: documentPath },
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
  renderWithI18n(
    <PropertyProvider>
      <ManagedArtifactProperties documentPath={documentPath} provider={provider} />
    </PropertyProvider>,
  );
}

test.each([
  [
    '.claude/skills/release-notes/SKILL.md',
    '.claude/skills/release-notes',
    '.agents/skills/release-notes',
  ],
  [
    '.agents/skills/release-notes/SKILL.md',
    '.agents/skills/release-notes',
    '.claude/skills/release-notes',
  ],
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
  const input = screen.getByTestId('skill-name-input');
  await userEvent.clear(input);
  await userEvent.type(input, 'renamed{Enter}');
  await waitFor(() => expect(posts).toHaveLength(1));
  return posts[0];
}

test('renaming the .claude one of two same-named skills from its name field sends its folder', async () => {
  const body = await renameFromNameField('.claude/skills/release-notes/SKILL.md', 'release-notes');

  expect(body).toMatchObject({ fromName: 'release-notes', toName: 'renamed', host: 'claude' });
});

test('renaming a skill no other skill shares a name with from its name field sends no folder', async () => {
  const body = await renameFromNameField('.claude/skills/solo-notes/SKILL.md', 'solo-notes');

  expect(body).toMatchObject({ fromName: 'solo-notes', toName: 'renamed' });
  expect(body).not.toHaveProperty('host');
});
