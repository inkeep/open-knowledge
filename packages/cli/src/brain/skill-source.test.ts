import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { acquireSkillSource } from './skill-source.ts';

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function context() {
  const home = await mkdtemp(join(tmpdir(), 'ok-cli-website-policy-'));
  roots.push(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  return { cwd: home, home };
}

test('caller-local website acquisition reports the public-address refusal', async () => {
  const refusal = await acquireSkillSource('127.0.0.1', 'writer', await context(), false).catch(
    (error: unknown) => error,
  );
  expect(refusal).toMatchObject({
    code: 'import-acquisition-failed',
    message: 'Website skills require public addresses: 127.0.0.1',
  });
  expect(refusal).toMatchObject({ message: expect.not.stringContaining('git credentials') });
});

test('ordinary caller-local acquisition failures retain the generic redacted message', async () => {
  const refusal = await acquireSkillSource('./missing', undefined, await context(), false).catch(
    (error: unknown) => error,
  );
  expect(refusal).toMatchObject({
    code: 'import-acquisition-failed',
    message:
      'Could not acquire the skill using caller-local access. Check the source and your local git credentials. Nothing was sent.',
  });
});
