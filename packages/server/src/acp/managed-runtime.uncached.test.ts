import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';
import { describeRuntime } from './managed-runtime.ts';
import { runtimePins } from './runtime-pins.ts';

const workspaceFile = (name: string) =>
  readFileSync(new URL(`../../../../${name}`, import.meta.url), 'utf8');

const LockedNodeRuntime = z.object({
  resolution: z.object({
    variants: z.array(
      z.object({ resolution: z.object({ url: z.string(), integrity: z.string() }) }),
    ),
  }),
});

test('managed Node matches the workspace .node-version', () => {
  const version = workspaceFile('.node-version').trim();
  expect(runtimePins.node.version).toBe(`v${version}`);
  expect(describeRuntime('node').version).toBe(runtimePins.node.version);
});

test('bundled Node archive digests match the lockfile digests for the same archives', () => {
  const lockfile = z
    .object({ packages: z.record(z.string(), z.unknown()) })
    .parse(parse(workspaceFile('pnpm-lock.yaml')));
  const locked = LockedNodeRuntime.parse(
    lockfile.packages[`node@runtime:${runtimePins.node.version.replace(/^v/, '')}`],
  );
  const lockedDigests = new Map(
    locked.resolution.variants.map(({ resolution }) => [
      resolution.url.slice(resolution.url.lastIndexOf('/') + 1),
      resolution.integrity,
    ]),
  );
  for (const { filename, sha256 } of Object.values(runtimePins.node.targets)) {
    const integrity = lockedDigests.get(filename);
    expect(integrity, filename).toMatch(/^sha256-/);
    expect(
      Buffer.from(String(integrity).slice('sha256-'.length), 'base64').toString('hex'),
      filename,
    ).toBe(sha256);
  }
});
