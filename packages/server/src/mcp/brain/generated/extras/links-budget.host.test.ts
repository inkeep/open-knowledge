import { afterEach, expect, test } from 'vitest';
import { memoryStore } from '../../../../bash/crdt-fs.test-helper.ts';
import { recordingOperations } from '../../../../operation-tracing.test-helper.ts';
import { withOperationTracing } from '../../../../operation-tracing.ts';
import { createSkillCatalog } from '../../../../skills-served/catalog.ts';
import { connectFetchMcpClient } from '../../../client.test-helper.ts';
import { testExecDeps } from '../../exec-tool.test-helper.ts';
import { createBrainMcpFetch } from '../../server.ts';
import { brainCaller } from '../../shared/caller.ts';
import { SKILLS_HINT_META_KEY } from '../../shared/skills-hint.ts';
import { inProcessBinding } from '../binding/in-process.ts';

const BUDGET = 256 * 1024;
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

const opened: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((client) => client.close()));
});

function orphan(index: number) {
  const name = `notes/${String(index).padStart(4, '0')}`;
  return {
    id: `doc_${String(index).padStart(26, '0')}`,
    path: `${name}.md`,
    title: 'x'.repeat(1000),
  };
}

test('an orphans answer that fits alone but not with the attached skills hint keeps every entry and goes without the hint, so its cursor stays right, and its span says the hint was over budget', async () => {
  const store = memoryStore({
    '.claude/skills/tasting/SKILL.md':
      '---\nname: tasting\ndescription: Tasting notes.\n---\n\n# tasting\n',
  });
  const catalog = createSkillCatalog({
    corpus: store.corpus,
    ledger: store.ledger,
    registry: store.registry,
  });
  const rowBytes = bytesOf(orphan(0));
  const count = Math.floor((BUDGET - bytesOf({ items: [] }) + 1) / (rowBytes + 1));
  const items = Array.from({ length: count }, (_, index) => orphan(index));
  expect(bytesOf({ items })).toBeLessThanOrEqual(BUDGET);
  expect(bytesOf({ items })).toBeGreaterThan(BUDGET - 2 * rowBytes);
  let answered = items.slice(0, 3);
  const serve = createBrainMcpFetch();
  const client = await connectFetchMcpClient(
    'https://links-hint.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), {
        exec: testExecDeps(store),
        caller: brainCaller('principal-links-hint', {}),
        project: { scope: 'acme', name: 'notes' },
        version: '0.0.0',
        skills: { projectId: 'id-notes', catalog },
        v1: {
          projectId: 'id-notes',
          binding: inProcessBinding({
            host: async () => Response.json({ items: answered }),
            served: new Set(['brains.links.orphans.list']),
          }),
        },
      });
    },
  );
  opened.push(client);
  const listOrphans = async () => {
    const { tracing, records } = recordingOperations();
    const result = await withOperationTracing(tracing, () =>
      client.callTool({
        name: 'links',
        arguments: { op: { kind: 'list_orphans' } },
        _meta: { [SKILLS_HINT_META_KEY]: { kind: 'attach' } },
      }),
    );
    const span = records.find((record) => record.name === 'mcp.tool');
    return { result, hint: span?.attributes['ok.skills_hint'] };
  };

  const roomy = await listOrphans();
  const hinted = roomy.result.structuredContent as {
    items: unknown[];
    brainSkills?: { skills: { name: string }[] };
  };
  expect(hinted.brainSkills?.skills.map((skill) => skill.name)).toEqual(['tasting']);
  expect(hinted.items).toEqual(answered);
  expect(roomy.hint).toBe('attached');

  answered = items;
  const full = await listOrphans();
  const structured = full.result.structuredContent as {
    items: unknown[];
    omittedEntryCount?: number;
    brainSkills?: unknown;
  };
  expect(structured.brainSkills).toBeUndefined();
  expect(structured.items).toEqual(items);
  expect(structured.omittedEntryCount).toBeUndefined();
  expect(bytesOf(structured)).toBeLessThanOrEqual(BUDGET);
  const [first] = full.result.content as { type: string; text: string }[];
  expect(first?.text).toBe(JSON.stringify(structured));
  expect(full.hint).toBe('over-budget');
});
