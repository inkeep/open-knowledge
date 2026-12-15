import { brainToolJsonSchemas } from '@inkeep/openknowledge-server/brain-tool-definitions';
import { expect, test, vi } from 'vitest';
import { type BrainCommandOptions, createBrainCommand } from './generator/index.ts';
import { operationBranches, schemaFields } from './schema.ts';

test('generated import flags carry the route fields and the exact MCP branch schema', async () => {
  const schema = brainToolJsonSchemas().find((tool) => tool.name === 'skills')?.inputSchema;
  if (!schema) throw new Error('Missing skills schema');
  const branch = operationBranches(schema).get('import');
  expect(branch).toBeDefined();
  if (!branch) throw new Error('Missing import branch');
  expect([...schemaFields(branch).keys()]).toEqual(
    expect.arrayContaining(['source', 'skill', 'replace']),
  );
  expect([...schemaFields(branch).keys()]).not.toContain('files');
  const out: string[] = [];
  const dispatch = vi.fn<BrainCommandOptions['dispatch']>(async () => ({
    content: [],
    structuredContent: {},
  }));
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1',
    cwd: '/tmp',
    dispatch,
    io: { out: (text) => out.push(text), err: () => {} },
  });
  expect(await cli.run(['skills', 'import', '--schema'])).toBe(0);
  expect(JSON.parse(out.join('')).properties.op).toEqual(branch);
  expect(dispatch).not.toHaveBeenCalled();
  expect(
    await cli.run(['skills', 'import', '--op.source', 'acme/writer', '--op.skill', 'writer']),
  ).toBe(0);
  expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
    tool: 'skills',
    arguments: { op: { kind: 'import', source: 'acme/writer', skill: 'writer' } },
  });
});
