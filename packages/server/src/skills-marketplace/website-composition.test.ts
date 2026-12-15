import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebsiteSkillPolicyError } from '@inkeep/openknowledge-core';
import * as coreServer from '@inkeep/openknowledge-core/server';
import { expect, test, vi } from 'vitest';
import { createBrainSkillsPublicApi } from '../public-api/skills.ts';
import { createSkillRegistryApi } from '../skill-registry-api.ts';
import type { StudioSkillStore } from '../skills-served/studio-writes.ts';

function refusingWebsiteFetch() {
  return vi
    .spyOn(coreServer, 'fetchWebsiteSkill')
    .mockRejectedValue(new WebsiteSkillPolicyError('Website skills require public addresses.'));
}

test.each([
  'skill?source=skills.fixture.example&name=writer&includeContent=true',
  'discover?source=skills.fixture.example',
])('the default Node account registry sends %s only through website admission', async (query) => {
  const home = await mkdtemp(join(tmpdir(), 'ok-registry-admission-'));
  const registry = vi.fn<typeof fetch>();
  const website = refusingWebsiteFetch();
  try {
    const { app } = createSkillRegistryApi({
      projectDir: join(home, 'project'),
      fetch: registry,
    });
    const response = await app.request(`/v1/skill-registry/${query}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain(
      'Website skills require public addresses',
    );
    expect(website).toHaveBeenCalled();
    const registryHosts = registry.mock.calls.map(
      ([input]) => new URL(input instanceof Request ? input.url : String(input)).hostname,
    );
    expect(registryHosts.filter((host) => host !== 'www.skills.sh')).toEqual([]);
  } finally {
    website.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
});

test.each(['skill?source=127.0.0.1&name=writer&includeContent=true', 'discover?source=127.0.0.1'])(
  'the default Node account registry refuses an address-literal source before fetching: %s',
  async (query) => {
    const home = await mkdtemp(join(tmpdir(), 'ok-registry-literal-'));
    const registry = vi.fn<typeof fetch>();
    const website = vi.spyOn(coreServer, 'fetchWebsiteSkill');
    try {
      const { app } = createSkillRegistryApi({
        projectDir: join(home, 'project'),
        fetch: registry,
      });
      const response = await app.request(`/v1/skill-registry/${query}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      expect(response.status).toBe(400);
      expect(JSON.stringify(await response.json())).toContain(
        'Website skill sources must be public hosts; 127.0.0.1 is not one.',
      );
      expect(website).not.toHaveBeenCalled();
      expect(registry).not.toHaveBeenCalled();
    } finally {
      website.mockRestore();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test('the Node-composed brain import keeps website policy separate from registry fetch', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-project-import-admission-'));
  const registry = vi.fn<typeof fetch>();
  const website = refusingWebsiteFetch();
  const unexpected = async (): Promise<never> => {
    throw new Error('Admission must precede any stored skill mutation');
  };
  const store: StudioSkillStore = {
    catalog: {
      listServedSkills: async () => [],
      listServedSkillsWithRevision: async () => ({ skills: [], revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
    paths: () => [],
    documentPaths: () => [],
    readStoredHead: unexpected,
    run: unexpected,
    exclusive: (write) => write(),
    documents: {
      renameFolder: unexpected,
      renameFile: unexpected,
      deleteFolder: unexpected,
      deleteFile: unexpected,
      patchFrontmatter: unexpected,
      replaceMarkdown: unexpected,
    },
  };
  try {
    const api = createBrainSkillsPublicApi({
      projectId: 'local',
      fetch: registry,
      websiteTransport: { fetch: coreServer.fetchWebsiteSkill },
      stores: () => store,
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'owner' } },
        principal: { id: 'owner', source: 'test' },
      }),
    });
    const response = await api.skills(
      new Request('http://project.test/v1/brains/local/skills/import', {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'skills.fixture.example', skill: 'writer' }),
      }),
    );
    expect(response?.status).toBe(400);
    expect(JSON.stringify(await response?.json())).toContain(
      'Website skills require public addresses',
    );
    expect(website).toHaveBeenCalled();
    expect(registry).not.toHaveBeenCalled();
  } finally {
    website.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
});
