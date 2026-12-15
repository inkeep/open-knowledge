import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import {
  readBundleDecision,
  readServerPackageVersion,
  readSkillStateFile,
  readTargetVersion,
  resolveBundleEnabled,
  skillStateYamlPath,
  writeBundleDecision,
  writeTargetVersion,
} from './skill-state.ts';

const makeTempDir = createTempDirFactory(afterAll);

function freshHome(): string {
  return makeTempDir('ok-skill-state-');
}

describe('per-bundle opt-in decisions', () => {
  test('resolveBundleEnabled: explicit decision wins; absent grandfathers to disk', () => {
    expect(resolveBundleEnabled(null, { installedOnDisk: false })).toBe(false);
    expect(resolveBundleEnabled(null, { installedOnDisk: true })).toBe(true);
    expect(resolveBundleEnabled(true, { installedOnDisk: false })).toBe(true);
    expect(resolveBundleEnabled(false, { installedOnDisk: true })).toBe(false);
  });

  test('readBundleDecision returns null when the file / entry is absent', async () => {
    const home = freshHome();
    expect(await readBundleDecision(home, 'open-knowledge-discovery')).toBeNull();
  });

  test('writeBundleDecision round-trips and preserves other bundles + targets', async () => {
    const home = freshHome();
    await writeTargetVersion(home, 'cli-hosts', '1.2.3', 'cli-start');

    await writeBundleDecision(home, 'open-knowledge-discovery', true);
    await writeBundleDecision(home, 'open-knowledge-write-skill', false);

    expect(await readBundleDecision(home, 'open-knowledge-discovery')).toBe(true);
    expect(await readBundleDecision(home, 'open-knowledge-write-skill')).toBe(false);
    expect(await readTargetVersion(home, 'cli-hosts')).toBe('1.2.3');

    await writeBundleDecision(home, 'open-knowledge-discovery', false);
    expect(await readBundleDecision(home, 'open-knowledge-discovery')).toBe(false);
    expect(await readBundleDecision(home, 'open-knowledge-write-skill')).toBe(false);
  });
});

describe('a decision recorded under a retired built-in skill name', () => {
  test('answers for the renamed skill until a decision is recorded under the new name', async () => {
    const home = freshHome();
    await writeBundleDecision(home, 'open-knowledge', false);

    expect(await readBundleDecision(home, 'openknowledge')).toBe(false);

    await writeBundleDecision(home, 'openknowledge', true);
    expect(await readBundleDecision(home, 'openknowledge')).toBe(true);
    expect(await readBundleDecision(home, 'open-knowledge')).toBe(false);
  });

  test('carries an opt-out recorded under the discovery skill name to the renamed skill', async () => {
    const home = freshHome();
    await writeBundleDecision(home, 'open-knowledge-discovery', false);

    expect(await readBundleDecision(home, 'openknowledge')).toBe(false);
  });

  test('takes the later of two decisions recorded under retired names', async () => {
    const home = freshHome();
    const statePath = skillStateYamlPath(home);
    await writeBundleDecision(home, 'open-knowledge', true);
    const recorded = readFileSync(statePath, 'utf8');
    await writeFile(
      statePath,
      `${recorded.trimEnd()}\n  open-knowledge-discovery:\n    enabled: false\n    decidedAt: 2099-01-01T00:00:00.000Z\n`,
    );

    expect(await readBundleDecision(home, 'openknowledge')).toBe(false);
  });

  test('does not lend one skill the decision of another', async () => {
    const home = freshHome();
    await writeBundleDecision(home, 'open-knowledge-write-skill', false);

    expect(await readBundleDecision(home, 'openknowledge')).toBeNull();
  });
});

describe('readServerPackageVersion', () => {
  test('reads the version field from `@inkeep/openknowledge-server`/package.json', async () => {
    const version = await readServerPackageVersion();
    expect(typeof version).toBe('string');
    expect(version).toMatch(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/);
  });
});

describe('readTargetVersion / writeTargetVersion round-trip (YAML)', () => {
  test('write → read returns the same version', async () => {
    const home = freshHome();
    await writeTargetVersion(home, 'cli-hosts', '1.2.3');
    const read = await readTargetVersion(home, 'cli-hosts');
    expect(read).toBe('1.2.3');
  });

  test('absent file → null', async () => {
    const home = freshHome();
    expect(await readTargetVersion(home, 'cli-hosts')).toBeNull();
  });

  test('atomic write — YAML exists at expected path with no .tmp sibling', async () => {
    const home = freshHome();
    await writeTargetVersion(home, 'cli-hosts', '0.1.0');
    const yamlPath = skillStateYamlPath(home);
    const yaml = readFileSync(yamlPath, 'utf-8');
    expect(yaml).toContain('cli-hosts:');
    expect(yaml).toContain('0.1.0');
    expect(yaml).toContain('schema: 1');
    let tmpFound = false;
    for (const f of (await import('node:fs')).readdirSync(dirname(yamlPath))) {
      if (f.startsWith('skill-state.yml.tmp.')) tmpFound = true;
    }
    expect(tmpFound).toBe(false);
  });

  test('writes accept and store an optional surface attribution', async () => {
    const home = freshHome();
    await writeTargetVersion(home, 'cli-hosts', '0.3.0', 'cli-npx-skills-add');

    const yaml = readFileSync(skillStateYamlPath(home), 'utf-8');
    expect(yaml).toContain('cli-npx-skills-add');
  });

  test('every surface enum value round-trips correctly', async () => {
    const home = freshHome();
    for (const surface of ['cli-npx-skills-add', 'desktop-direct', 'cli-start'] as const) {
      await writeTargetVersion(home, 'cli-hosts', '0.3.0', surface);
      expect(readFileSync(skillStateYamlPath(home), 'utf-8')).toContain(surface);
    }
  });

  test('refuses to write invalid version strings', async () => {
    const home = freshHome();
    await expect(writeTargetVersion(home, 'cli-hosts', 'not-a-version')).rejects.toThrow();
    await expect(writeTargetVersion(home, 'cli-hosts', '')).rejects.toThrow();
  });

  test('recordedAt updates on every successful write, including reinstalls of the same version', async () => {
    const home = freshHome();
    await writeTargetVersion(home, 'cli-hosts', '0.3.0');
    const t1 = (await readSkillStateFile(home))?.targets['cli-hosts']?.recordedAt;
    expect(t1).toBeDefined();

    await new Promise((r) => setTimeout(r, 10));

    await writeTargetVersion(home, 'cli-hosts', '0.3.0');
    const t2 = (await readSkillStateFile(home))?.targets['cli-hosts']?.recordedAt;
    expect(t2).toBeDefined();
    expect(new Date(t2 ?? '').getTime()).toBeGreaterThan(new Date(t1 ?? '').getTime());
  });

  test('a Claude Cowork entry an earlier release wrote still reads and survives a write', async () => {
    const home = freshHome();
    const yamlPath = skillStateYamlPath(home);
    await mkdir(dirname(yamlPath), { recursive: true });
    await writeFile(
      yamlPath,
      'schema: 1\ntargets:\n  claude-cowork:\n    version: "0.3.0"\n    recordedAt: "2026-05-05T00:00:00.000Z"\n    surface: electron-build-and-open\n  cli-hosts:\n    version: "0.3.0"\n    recordedAt: "2026-05-05T00:00:00.000Z"\n    surface: cli-npx-skills-add\n',
      'utf-8',
    );

    expect(await readTargetVersion(home, 'cli-hosts')).toBe('0.3.0');

    await writeTargetVersion(home, 'cli-hosts', '0.4.0');
    expect(await readTargetVersion(home, 'cli-hosts')).toBe('0.4.0');
    const yaml = readFileSync(yamlPath, 'utf-8');
    expect(yaml).toContain('claude-cowork:');
    expect(yaml).toContain('electron-build-and-open');
  });

  test('write without surface preserves an existing surface on the same target', async () => {
    const home = freshHome();
    await writeTargetVersion(home, 'cli-hosts', '0.3.0', 'cli-npx-skills-add');
    await writeTargetVersion(home, 'cli-hosts', '0.4.0');

    const yaml = readFileSync(skillStateYamlPath(home), 'utf-8');
    expect(yaml).toContain('0.4.0');
    expect(yaml).toContain('cli-npx-skills-add');
  });
});

describe('fail-soft on bad on-disk content', () => {
  test('schema: 99 → readTargetVersion returns null and warn-log fires', async () => {
    const home = freshHome();
    const yamlPath = skillStateYamlPath(home);
    await mkdir(dirname(yamlPath), { recursive: true });
    await writeFile(yamlPath, 'schema: 99\ntargets: {}\n', 'utf-8');

    const events: Array<{ data: unknown; message: string }> = [];
    const { readSkillStateFile } = await import('./skill-state.ts');
    const state = await readSkillStateFile(home, {
      warn: (data, message) => events.push({ data, message }),
    });
    expect(state).toBeNull();

    expect(await readTargetVersion(home, 'cli-hosts')).toBeNull();

    const invalidSchemaEvent = events.find(
      (e) =>
        typeof e.data === 'object' &&
        e.data !== null &&
        (e.data as { event?: unknown }).event === 'skill-state.invalid-schema-version',
    );
    expect(invalidSchemaEvent).toBeDefined();
  });

  test('malformed YAML → readTargetVersion returns null without throwing', async () => {
    const home = freshHome();
    const yamlPath = skillStateYamlPath(home);
    await mkdir(dirname(yamlPath), { recursive: true });
    await writeFile(yamlPath, '{schema: 1, targets:\n  cli-hosts: {version: "0.3.0",\n', 'utf-8');

    expect(await readTargetVersion(home, 'cli-hosts')).toBeNull();
  });

  test('schema-violation (non-version-string) → returns null + structured warn', async () => {
    const home = freshHome();
    const yamlPath = skillStateYamlPath(home);
    await mkdir(dirname(yamlPath), { recursive: true });
    await writeFile(
      yamlPath,
      'schema: 1\ntargets:\n  cli-hosts:\n    version: "not-a-semver"\n    recordedAt: "2026-05-05T00:00:00.000Z"\n',
      'utf-8',
    );

    const events: Array<{ data: unknown; message: string }> = [];
    const { readSkillStateFile } = await import('./skill-state.ts');
    const state = await readSkillStateFile(home, {
      warn: (data, message) => events.push({ data, message }),
    });
    expect(state).toBeNull();

    const violationEvent = events.find(
      (e) =>
        typeof e.data === 'object' &&
        e.data !== null &&
        (e.data as { event?: unknown }).event === 'skill-state.schema-violation',
    );
    expect(violationEvent).toBeDefined();
  });
});

describe('skill-state file per channel', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('Stable keeps ~/.openknowledge/skill-state.yml and Beta writes ~/.openknowledge-beta/skill-state.yml', async () => {
    const home = freshHome();
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(skillStateYamlPath(home)).toBe(join(home, '.openknowledge', 'skill-state.yml'));
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    expect(skillStateYamlPath(home)).toBe(join(home, '.openknowledge-beta', 'skill-state.yml'));
    await writeBundleDecision(home, 'discovery', true);
    expect(await readFile(join(home, '.openknowledge-beta', 'skill-state.yml'), 'utf8')).toContain(
      'discovery',
    );
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(await readBundleDecision(home, 'discovery')).toBeNull();
  });
});
