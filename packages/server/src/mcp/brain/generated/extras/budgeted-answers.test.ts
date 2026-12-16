import { afterEach, describe, expect, test } from 'vitest';
import { connectInMemoryMcpClient } from '../../../client.test-helper.ts';
import type { FederatedBrains } from '../../federated/types.ts';
import { RESPONSE_BYTE_BUDGET } from '../../shared/budget.ts';
import { registerGeneratedBrainTool } from '../binding/brain-host.ts';
import { registerFederatedApiTools } from '../binding/cloud-api.ts';
import { inProcessBinding } from '../binding/in-process.ts';

const connections: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

type Host = (answer: Record<string, unknown>) => ReturnType<typeof connectInMemoryMcpClient>;

const hosts: Record<string, Host> = {
  'a named SQLite project host': (answer) =>
    connectInMemoryMcpClient((server) =>
      registerGeneratedBrainTool(
        server,
        {
          projectId: 'local',
          binding: inProcessBinding({
            host: async () => Response.json(answer),
            served: new Set(['skillRegistry.get', 'skillRegistry.discover']),
          }),
        },
        'skill_registry',
        new AbortController().signal,
      ),
    ),
  'the Cloud account tool': (answer) => {
    const brains: FederatedBrains = {
      list: async () => [],
      call: async () => {
        throw new Error('Project tools are not called here');
      },
      callApi: async () => answer,
    };
    return connectInMemoryMcpClient((server) =>
      registerFederatedApiTools(server, brains, new AbortController().signal),
    );
  },
};

async function answered(host: Host, answer: Record<string, unknown>, op: Record<string, unknown>) {
  const connection = await host(answer);
  connections.push(connection);
  const result = await connection.client.callTool({ name: 'skill_registry', arguments: { op } });
  const [content] = result.content as { type: string; text: string }[];
  return { structured: result.structuredContent as Record<string, unknown>, text: content?.text };
}

function servedBytes({ structured, text }: { structured: unknown; text: string | undefined }) {
  return Math.max(
    Buffer.byteLength(JSON.stringify(structured), 'utf8'),
    Buffer.byteLength(text ?? '', 'utf8'),
  );
}

const DESCRIPTION_CAP_BYTES = 1024;

const FILE_TEXT = 'x'.repeat(60 * 1024);
const files = Array.from({ length: 6 }, (_, index) => ({
  path: `references/part-${index}.md`,
  text: FILE_TEXT,
}));
const skillMd = '---\nname: big\ndescription: A large skill.\n---\n\n# Big\n';
const card = { title: 'big', image: null, listingUrl: null };
const fetched = (description: string | null, text: string, others: typeof files) => ({
  ...card,
  description,
  files: [{ path: 'SKILL.md', text }, ...others],
});
const GET = { kind: 'get', source: 'owner/repo', name: 'big', includeContent: true };
const skillMdOf = (structured: Record<string, unknown>) =>
  (structured.files as { path: string; text: string }[])[0]?.text ?? '';

describe.each(Object.entries(hosts))('skill_registry answers on %s', (_label, host) => {
  test('get keeps SKILL.md whole and leaves out the files past the byte budget', async () => {
    const { structured, text } = await answered(
      host,
      fetched('A large skill.', skillMd, files),
      GET,
    );
    expect(structured).toMatchObject({ title: 'big', omittedFileCount: 2 });
    expect(structured).not.toHaveProperty('truncated');
    expect(structured.files).toEqual([{ path: 'SKILL.md', text: skillMd }, ...files.slice(0, 4)]);
    expect(JSON.parse(text ?? '')).toEqual(structured);
  });

  test('get cuts a SKILL.md over the byte budget and reports every file left out', async () => {
    const oversized = `${skillMd}${'y'.repeat(RESPONSE_BYTE_BUDGET)}`;
    const { structured } = await answered(host, fetched(null, oversized, files), GET);
    expect(structured).toMatchObject({ truncated: true, omittedFileCount: 6 });
    expect(structured.files).toHaveLength(1);
    const cut = skillMdOf(structured);
    expect(oversized.startsWith(cut)).toBe(true);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(RESPONSE_BYTE_BUDGET);
  });

  test('discover leaves out the skills past the byte budget and counts them', async () => {
    const skills = Array.from({ length: 2000 }, (_, index) => ({
      name: `skill-${index}`,
      source: 'owner/repo',
      description: 'd'.repeat(200),
      installs: null,
    }));
    const served = await answered(
      host,
      { items: skills },
      { kind: 'discover', source: 'owner/repo' },
    );
    const { structured } = served;
    const kept = structured.items as typeof skills;
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(skills.slice(0, kept.length));
    expect(structured.omittedResultCount).toBe(skills.length - kept.length);
    const spent = kept.reduce(
      (total, skill) => total + Buffer.byteLength(JSON.stringify(skill), 'utf8'),
      0,
    );
    expect(spent).toBeLessThanOrEqual(RESPONSE_BYTE_BUDGET);
    expect(servedBytes(served)).toBeLessThanOrEqual(RESPONSE_BYTE_BUDGET);
  });

  test('get cuts an escape-heavy SKILL.md whose raw bytes fit but whose JSON does not', async () => {
    const escaped = `${skillMd}${'"\n'.repeat(96 * 1024)}`;
    expect(Buffer.byteLength(escaped, 'utf8')).toBeLessThan(RESPONSE_BYTE_BUDGET);
    const served = await answered(host, fetched(null, escaped, files), GET);
    expect(served.structured).toMatchObject({ truncated: true, omittedFileCount: 6 });
    expect(served.structured.files).toHaveLength(1);
    const cut = skillMdOf(served.structured);
    expect(cut.length).toBeGreaterThan(0);
    expect(escaped.startsWith(cut)).toBe(true);
    expect(servedBytes(served)).toBeLessThanOrEqual(RESPONSE_BYTE_BUDGET);
  });

  test('get bounds an oversized description and still serves SKILL.md and files whole', async () => {
    const description = 'z'.repeat(RESPONSE_BYTE_BUDGET);
    const small = files.slice(0, 1);
    const served = await answered(host, fetched(description, skillMd, small), GET);
    expect(served.structured).toMatchObject({
      files: [{ path: 'SKILL.md', text: skillMd }, ...small],
    });
    expect(served.structured).not.toHaveProperty('truncated');
    const cut = served.structured.description as string;
    expect(description.startsWith(cut)).toBe(true);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(DESCRIPTION_CAP_BYTES);
    expect(servedBytes(served)).toBeLessThanOrEqual(RESPONSE_BYTE_BUDGET);
  });

  test('get bounds an oversized title from the listing page', async () => {
    const title = 't'.repeat(RESPONSE_BYTE_BUDGET);
    const { structured } = await answered(
      host,
      { ...card, title, description: null },
      {
        kind: 'get',
        source: 'owner/repo',
        name: 'big',
      },
    );
    const cut = structured.title as string;
    expect(cut.length).toBeGreaterThan(0);
    expect(title.startsWith(cut)).toBe(true);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(DESCRIPTION_CAP_BYTES);
  });

  test('discover keeps the skills after one with an oversized description', async () => {
    const huge = {
      name: 'huge',
      source: 'owner/repo',
      description: 'h'.repeat(RESPONSE_BYTE_BUDGET),
      installs: null,
    };
    const smallSkills = Array.from({ length: 5 }, (_, index) => ({
      name: `small-${index}`,
      source: 'owner/repo',
      description: index === 0 ? null : `Small skill ${index}.`,
      installs: index,
    }));
    const served = await answered(
      host,
      { items: [huge, ...smallSkills] },
      { kind: 'discover', source: 'owner/repo' },
    );
    const kept = served.structured.items as { name: string; description: string | null }[];
    expect(kept.map((skill) => skill.name)).toEqual(['huge', ...smallSkills.map((s) => s.name)]);
    expect(kept.slice(1)).toEqual(smallSkills);
    const cut = kept[0]?.description ?? '';
    expect(huge.description.startsWith(cut)).toBe(true);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(DESCRIPTION_CAP_BYTES);
    expect(served.structured).not.toHaveProperty('omittedResultCount');
    expect(servedBytes(served)).toBeLessThanOrEqual(RESPONSE_BYTE_BUDGET);
  });

  test('get without includeContent answers the card without files', async () => {
    const listed = { ...card, description: 'A large skill.' };
    const { structured } = await answered(host, listed, {
      kind: 'get',
      source: 'owner/repo',
      name: 'big',
    });
    expect(structured).toEqual(listed);
  });

  test('answers inside the byte budget pass through whole', async () => {
    const small = files.slice(0, 1);
    const { structured } = await answered(host, fetched(null, skillMd, small), GET);
    expect(structured).toEqual(fetched(null, skillMd, small));
  });
});
