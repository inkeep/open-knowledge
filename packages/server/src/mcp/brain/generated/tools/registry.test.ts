import { expect, test } from 'vitest';
import { isCloudApiCall } from '../definitions.ts';
import { brainHostedOps } from './assemble.ts';
import { toolTitle } from './registry.ts';

test.each([
  ['shared_with_me', 'Shared With Me'],
  ['versions', 'Version History'],
  ['brains', 'Brains'],
] as const)('titles the %s tool %s from its catalog title', (tool, title) => {
  expect(toolTitle(tool)).toBe(title);
});

test('a brain server hosts exactly the brains ops every local brain server serves', () => {
  expect(brainHostedOps('brains').map(({ op }) => op)).toEqual(['get', 'update', 'get_space']);
});

test.each([
  [{ op: { kind: 'get_space' } }, false],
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
