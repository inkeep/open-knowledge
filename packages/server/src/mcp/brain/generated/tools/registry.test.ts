import { expect, test } from 'vitest';
import {
  type BrainToolJsonSchema,
  brainToolJsonSchemas,
  cloudMcpToolJsonSchemas,
} from '../../definitions.ts';
import { isCloudApiCall } from '../definitions.ts';
import { brainHostedOps, cloudMcpTool } from './assemble.ts';
import { toolTitle } from './registry.ts';

test.each([
  ['shared_with_me', 'Shared With Me'],
  ['versions', 'Version History'],
  ['brains', 'Brains'],
] as const)('titles the %s tool %s from its catalog title', (tool, title) => {
  expect(toolTitle(tool)).toBe(title);
});

test('a brain server hosts exactly the brains ops every local brain server serves', () => {
  expect(brainHostedOps('brains').map(({ op }) => op)).toEqual(['get', 'update']);
});

test.each([
  [{ op: { kind: 'get' } }, false],
  [{ op: { kind: 'update' } }, false],
  [{ op: { kind: 'transfer' } }, true],
  [{}, false],
] as const)('brains %j is a Cloud API call: %s', (args, cloud) => {
  expect(isCloudApiCall('brains', args)).toBe(cloud);
});

test('a tool every local brain server serves stays on Cloud unless its row hosts its ops', () => {
  expect(brainHostedOps('skill_registry')).toEqual([]);
  expect(isCloudApiCall('skill_registry', { op: { kind: 'search' } })).toBe(true);
});

function propertyNames(node: unknown): Set<string> {
  const names = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (typeof value === 'object' && value !== null)
      for (const [key, child] of Object.entries(value)) {
        if (key === 'properties' && typeof child === 'object' && child !== null)
          for (const name of Object.keys(child)) names.add(name);
        walk(child);
      }
  };
  walk(node);
  return names;
}

const toolSchemas = (tools: readonly BrainToolJsonSchema[], name: string) => {
  const tool = tools.find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`No ${name} tool.`);
  return tool;
};

test('hosted Cloud settings never advertises the folder-only unreadable and problem fields', () => {
  const hosted = toolSchemas(cloudMcpToolJsonSchemas(), 'settings');
  const hostedOutputs = Object.values(cloudMcpTool('settings').outputs);
  expect(hostedOutputs).toHaveLength(2);
  for (const schema of hostedOutputs) expect(propertyNames(schema)).toContain('settings');
  for (const schema of [hosted.outputSchema, ...hostedOutputs]) {
    expect(propertyNames(schema)).not.toContain('unreadable');
    expect(propertyNames(schema)).not.toContain('problem');
  }
  const local = propertyNames(toolSchemas(brainToolJsonSchemas(), 'settings').outputSchema);
  expect(local).toContain('unreadable');
  expect(local).toContain('problem');
});

test('hosted Cloud upload takes no local file path, and the local upload still does', () => {
  expect(propertyNames(toolSchemas(cloudMcpToolJsonSchemas(), 'upload').inputSchema)).not.toContain(
    'path',
  );
  expect(propertyNames(toolSchemas(brainToolJsonSchemas(), 'upload').inputSchema)).toContain(
    'path',
  );
  const requiresLocalPath = (schema: BrainToolJsonSchema['outputSchema']): boolean =>
    (schema?.anyOf ?? []).some((member) => member.required?.includes('localPath') === true);
  expect(requiresLocalPath(toolSchemas(cloudMcpToolJsonSchemas(), 'upload').outputSchema)).toBe(
    false,
  );
  expect(requiresLocalPath(toolSchemas(brainToolJsonSchemas(), 'upload').outputSchema)).toBe(true);
});
