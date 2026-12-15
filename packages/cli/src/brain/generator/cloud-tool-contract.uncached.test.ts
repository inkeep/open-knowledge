import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { CLI_ONLY_TOOLS, createBrainCommand } from './index.ts';

test('every tool in the Cloud tool contract has a CLI command', () => {
  const contract = JSON.parse(
    readFileSync(new URL('../../../../server/cloud-tool-contract.json', import.meta.url), 'utf8'),
  ) as { tools: Record<string, unknown> };
  const { command } = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch: vi.fn(),
    io: { out: () => undefined, err: () => undefined },
  });
  const commands = new Set([...command.commands.map((entry) => entry.name()), ...CLI_ONLY_TOOLS]);
  expect(Object.keys(contract.tools).filter((name) => !commands.has(name))).toEqual([]);
});
