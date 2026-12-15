import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';

interface Observation {
  advancePerReadMs: number;
  advancePathPrefix?: string;
  hashes: number;
  reads: string[];
}

const FOREIGN_BRAIN_COUNT = 20;

const OWN_VERSION = '2.0.0';

const USER_VERSION = '9.0.0';

const originalReadFileSync = fs.readFileSync.bind(fs);

const originalCreateHash = crypto.createHash.bind(crypto);

const readFileSyncDescriptor = Object.getOwnPropertyDescriptor(fs, 'readFileSync');

const createHashDescriptor = Object.getOwnPropertyDescriptor(crypto, 'createHash');

let observation: Observation | null = null;

let fakeNow: number | null = null;

let root: string;

let createSkillsCatalogCache: typeof import('./skills-catalog-cache.ts').createSkillsCatalogCache;

let getLogger: typeof import('./logger.ts').getLogger;

function installObservers(): void {
  if (readFileSyncDescriptor === undefined || createHashDescriptor === undefined) {
    throw new Error('Node builtin descriptors are unavailable');
  }
  Object.defineProperty(fs, 'readFileSync', {
    ...readFileSyncDescriptor,
    value: (...args: Parameters<typeof fs.readFileSync>) => {
      const result = originalReadFileSync(...args);
      if (observation !== null) {
        const path = String(args[0]);
        observation.reads.push(path);
        if (
          fakeNow !== null &&
          (observation.advancePathPrefix === undefined ||
            path.startsWith(observation.advancePathPrefix))
        ) {
          fakeNow += observation.advancePerReadMs;
        }
      }
      return result;
    },
  });
  Object.defineProperty(crypto, 'createHash', {
    ...createHashDescriptor,
    value: (...args: Parameters<typeof crypto.createHash>) => {
      if (observation !== null) observation.hashes += 1;
      return originalCreateHash(...args);
    },
  });
  syncBuiltinESMExports();
}

function restoreObservers(): void {
  if (readFileSyncDescriptor !== undefined) {
    Object.defineProperty(fs, 'readFileSync', readFileSyncDescriptor);
  }
  if (createHashDescriptor !== undefined) {
    Object.defineProperty(crypto, 'createHash', createHashDescriptor);
  }
  syncBuiltinESMExports();
}

beforeAll(async () => {
  root = fs.mkdtempSync(join(tmpdir(), 'ok-skills-plugin-scope-'));
  installObservers();
  ({ createSkillsCatalogCache } = await import('./skills-catalog-cache.ts'));
  ({ getLogger } = await import('./logger.ts'));
});

afterEach(() => {
  observation = null;
  fakeNow = null;
  vi.restoreAllMocks();
});

afterAll(() => {
  restoreObservers();
  fs.rmSync(root, { recursive: true, force: true });
});

function startObservation(advancePerReadMs = 0, advancePathPrefix?: string): void {
  observation = {
    advancePerReadMs,
    ...(advancePathPrefix !== undefined ? { advancePathPrefix } : {}),
    hashes: 0,
    reads: [],
  };
}

function finishObservation(): Observation {
  if (observation === null) throw new Error('observation was not started');
  const completed = observation;
  observation = null;
  return completed;
}

function writeSkill(installPath: string, version: string): void {
  const skillDir = join(installPath, 'skills', 'fixture-skill');
  fs.mkdirSync(join(skillDir, 'references'), { recursive: true });
  fs.mkdirSync(join(skillDir, 'scripts'), { recursive: true });
  fs.mkdirSync(join(skillDir, 'assets'), { recursive: true });
  fs.mkdirSync(join(installPath, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---\nname: fixture-skill\ndescription: Fixture ${version}\n---\n\nBody ${version}\n`,
  );
  fs.writeFileSync(join(skillDir, 'references', 'guide.md'), `guide ${version}\n`);
  fs.writeFileSync(join(skillDir, 'scripts', 'run.mjs'), `export const version = '${version}';\n`);
  fs.writeFileSync(join(skillDir, 'assets', 'payload.txt'), `payload ${version}\n`);
  fs.writeFileSync(
    join(installPath, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'toolkit', version }),
  );
}

function seedFixture(
  withInPlaceSkill: boolean,
  foreignBrainCount = FOREIGN_BRAIN_COUNT,
): {
  bundleRoot: string;
  contentDir: string;
  home: string;
} {
  const contentDir = fs.mkdtempSync(join(root, 'project-'));
  const home = fs.mkdtempSync(join(root, 'home-'));
  const pluginsDir = join(home, '.claude', 'plugins');
  const bundleRoot = join(pluginsDir, 'cache', 'fixture', 'toolkit');
  const entries: Array<Record<string, string>> = [];
  for (let index = 0; index < foreignBrainCount; index += 1) {
    const version = `1.0.${String(index).padStart(2, '0')}`;
    const installPath = join(bundleRoot, version);
    const brainPath = fs.mkdtempSync(join(root, 'foreign-project-'));
    writeSkill(installPath, version);
    entries.push({
      scope: 'project',
      projectPath: brainPath,
      installPath,
      version,
      lastUpdated: `2026-09-14T00:00:${String(index).padStart(2, '0')}Z`,
    });
  }
  const ownInstallPath = join(bundleRoot, OWN_VERSION);
  writeSkill(ownInstallPath, OWN_VERSION);
  entries.push({
    scope: 'project',
    projectPath: contentDir,
    installPath: ownInstallPath,
    version: OWN_VERSION,
    lastUpdated: '2026-09-14T00:01:00Z',
  });
  const userInstallPath = join(bundleRoot, USER_VERSION);
  writeSkill(userInstallPath, USER_VERSION);
  entries.push({
    scope: 'user',
    installPath: userInstallPath,
    version: USER_VERSION,
    lastUpdated: '2026-09-14T00:02:00Z',
  });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.writeFileSync(
    join(pluginsDir, 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'toolkit@fixture': entries } }),
  );
  fs.writeFileSync(
    join(pluginsDir, 'known_marketplaces.json'),
    JSON.stringify({ fixture: { source: { source: 'github', repo: 'fixture/toolkit' } } }),
  );
  if (withInPlaceSkill) {
    const inPlace = join(contentDir, '.claude', 'skills', 'fixture-skill');
    fs.mkdirSync(inPlace, { recursive: true });
    fs.writeFileSync(
      join(inPlace, 'SKILL.md'),
      '---\nname: fixture-skill\ndescription: In place\n---\n\nBody.\n',
    );
  }
  return { bundleRoot, contentDir, home };
}

function newCache(home: string) {
  return createSkillsCatalogCache({
    homeDirOverride: home,
    log: getLogger('skills-plugin-scope-test'),
  });
}

test('installed catalog TTL starts when a build longer than five seconds completes', () => {
  const fixture = seedFixture(false);
  const cache = newCache(fixture.home);
  fakeNow = 100_000;
  vi.spyOn(Date, 'now').mockImplementation(() => fakeNow ?? 0);
  startObservation(1_000);
  try {
    const first = cache.enumerateInstalledSkillsCached({
      home: fixture.home,
      projectDir: fixture.contentDir,
    });
    const completionTime = fakeNow;
    expect(completionTime - 100_000).toBeGreaterThan(5_000);
    expect(first.skills.filter((skill) => skill.name === 'fixture-skill')).toHaveLength(2);
    startObservation(1_000);
    const immediate = cache.enumerateInstalledSkillsCached({
      home: fixture.home,
      projectDir: fixture.contentDir,
    });
    const immediateWork = finishObservation();
    expect(immediate).toBe(first);
    expect(immediateWork.reads).toHaveLength(0);
    fakeNow = completionTime + 4_999;
    expect(
      cache.enumerateInstalledSkillsCached({
        home: fixture.home,
        projectDir: fixture.contentDir,
      }),
    ).toBe(first);
    fakeNow = completionTime + 5_000;
    expect(
      cache.enumerateInstalledSkillsCached({
        home: fixture.home,
        projectDir: fixture.contentDir,
      }),
    ).not.toBe(first);
  } finally {
    observation = null;
    fakeNow = null;
  }
});

test('plugin index TTL starts when a build longer than thirty seconds completes', () => {
  const fixture = seedFixture(false);
  const cache = newCache(fixture.home);
  fakeNow = 100_000;
  vi.spyOn(Date, 'now').mockImplementation(() => fakeNow ?? 0);
  startObservation(5_000);
  try {
    const first = cache.pluginSkillsByName(fixture.contentDir);
    const completionTime = fakeNow;
    expect(completionTime - 100_000).toBeGreaterThan(30_000);
    expect(first.get('fixture-skill')).toBeDefined();
    startObservation(5_000);
    const immediate = cache.pluginSkillsByName(fixture.contentDir);
    const immediateWork = finishObservation();
    expect(immediate).toBe(first);
    expect(immediateWork.reads).toHaveLength(0);
    fakeNow = completionTime + 29_999;
    expect(cache.pluginSkillsByName(fixture.contentDir)).toBe(first);
    fakeNow = completionTime + 30_000;
    expect(cache.pluginSkillsByName(fixture.contentDir)).not.toBe(first);
  } finally {
    observation = null;
    fakeNow = null;
  }
});
