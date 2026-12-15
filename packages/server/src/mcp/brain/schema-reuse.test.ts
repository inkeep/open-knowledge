import { describe, expect, test } from 'vitest';
import { operationCategory } from '../../operation-tracing.ts';
import { brainToolDefinitions } from './definitions.ts';
import { brainHostTool, generatedTool } from './generated/tools/assemble.ts';
import { recordBrainToolDefinitions } from './server.ts';

describe('cloud tool schemas are built once, not per MCP request', () => {
  const first = recordBrainToolDefinitions();
  const second = new Map(recordBrainToolDefinitions().map((tool) => [tool.name, tool.config]));

  test('every brain tool is compared', () => {
    expect([...second.keys()]).toEqual([
      'exec',
      'properties',
      'versions',
      'skills',
      'skill_registry',
      'search',
      'comments',
      'trash',
      'upload',
      'read_asset',
      'links',
      'settings',
      'brains',
    ]);
  });

  test.each(first.map(({ name, config }) => ({ name, config })))('$name', ({ name, config }) => {
    const again = second.get(name);
    const why = `${name} builds its schema inside register(). The cloud MCP server is stateless and registers every tool on every request, so a schema built there is allocated once per in-flight call; the comments tool doing this cost 75 KiB per request. Declare the shape at module scope.`;
    expect(again?.inputSchema, why).toBe(config.inputSchema);
    expect(again?.outputSchema, why).toBe(config.outputSchema);
    const catalog =
      brainHostTool(name) ??
      brainToolDefinitions().find((tool) => tool.name === name) ??
      generatedTool(name);
    expect(catalog?.config.inputSchema).toBe(config.inputSchema);
    expect(catalog?.config.outputSchema).toBe(config.outputSchema);
  });
});

test('every brain tool the server registers is traced under its own tool name', () => {
  const names = recordBrainToolDefinitions().map(({ name }) => name);
  expect(names.map((name) => operationCategory('tool', name))).toEqual(names);
});
