import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import { initContent } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeConfigYamlCheck } from './config-yaml.ts';

let tmpDirs: string[] = [];

afterEach(() => {
  for (const d of tmpDirs) {
    if (existsSync(d)) rmSync(d, { recursive: true, force: true });
  }
  tmpDirs = [];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function makeBrain(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-health-config-'));
  tmpDirs.push(dir);
  return dir;
}

describe('config-yaml check', () => {
  test('emits warn when .openknowledge/config.yml is missing (brain not initialized)', async () => {
    const cwd = makeBrain();
    const def = makeConfigYamlCheck();
    const result = await def.run({ cwd });
    expect(result.status).toBe('warn');
    expect(result.summary).toContain('not found');
    expect(result.summary).toContain('not initialized');
    expect(result.remediation).toContain(
      'openknowledge brains create_local --op.source existing --op.folder .',
    );
  });

  test.each(['stable', 'beta', 'cloud'])(
    '%s: a brain initialized without a config uses defaults',
    async (channel) => {
      const cwd = makeBrain();
      const home = makeBrain();
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      initContent(cwd);
      expect(existsSync(join(cwd, '.openknowledge'))).toBe(false);

      const result = await makeConfigYamlCheck().run({ cwd });
      expect(result.status).toBe('pass');
      expect(result.remediation).toBeUndefined();
    },
  );

  test('Cloud diagnoses the shared setting that came with the folder before a server starts', async () => {
    const cwd = makeBrain();
    const home = makeBrain();
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    expect(currentDesktopProduct().mcpServerName).toBe('openknowledge-cloud');
    mkdirSync(join(cwd, '.openknowledge'));
    const file = join(cwd, '.openknowledge', 'config.yml');
    writeFileSync(file, 'validation:\n  links: loud\n');
    const check = makeConfigYamlCheck();
    expect(await check.run({ cwd })).toMatchObject({
      status: 'warn',
      summary: expect.stringContaining(`${file}: the value of validation.links`),
    });
    writeFileSync(file, 'validation:\n  links: off\n');
    expect(await check.run({ cwd })).toMatchObject({ status: 'pass', summary: 'parses' });
  });

  test('passes when config parses', async () => {
    const cwd = makeBrain();
    mkdirSync(join(cwd, '.openknowledge'), { recursive: true });
    writeFileSync(join(cwd, '.openknowledge', 'config.yml'), 'validation:\n  links: error\n');

    const def = makeConfigYamlCheck();
    const result = await def.run({ cwd });
    expect(result.status).toBe('pass');
  });
});

describe('config-yaml remediation names the running channel CLI', () => {
  afterEach(() => vi.unstubAllEnvs());

  test.each([
    ['stable', 'openknowledge'],
    ['beta', 'openknowledge-beta'],
  ])('%s: an uninitialized brain names %s brains create_local', async (channel, command) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    const result = await makeConfigYamlCheck().run({ cwd: makeBrain() });
    expect(result.remediation).toBe(
      `Run \`${command} brains create_local --op.source existing --op.folder .\` to set up the brain.`,
    );
  });
});
