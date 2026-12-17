import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { discoverySkillBaseHash } from '../../../cli/src/integrations/discovery-skill-index.ts';
import { reconcileUserGlobalSkillBundles } from './skill-reclaim.ts';

const RETIRED_COPY_SOURCE =
  '---\nname: open-knowledge\nmetadata:\n  openknowledge-channel: cloud\n---\n# old\n';
const RENDERED_RETIRED_COPY = RETIRED_COPY_SOURCE.replace(
  'metadata:\n',
  `metadata:\n  openknowledge-base-hash: ${discoverySkillBaseHash(RETIRED_COPY_SOURCE)}\n`,
);

const EXE = '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge';

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop();
    if (!p) continue;
    try {
      rmSync(p, { recursive: true, force: true });
    } catch {}
  }
});

const OPENKNOWLEDGE_SKILL_MD = (body: string) =>
  `---\nname: openknowledge\nmetadata:\n  openknowledge-channel: cloud\n---\n# ${body}\n`;

function seedSkill(dir: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
}

function setupBundle(): string {
  const bundle = mkdtempSync(join(tmpdir(), 'ok-skill-bundle-'));
  cleanupPaths.push(bundle);
  writeFileSync(join(bundle, 'SKILL.md'), OPENKNOWLEDGE_SKILL_MD('v-new'));
  writeFileSync(join(bundle, 'extra.md'), 'extra-new');
  return bundle;
}

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-skill-home-'));
  cleanupPaths.push(home);
  return home;
}

interface CapturedEvent {
  ts: string;
  outcome: 'installed' | 'failed';
  bundle?: string;
  version?: string;
  reason?: string;
}

interface FakeDeps {
  userGlobalBundles: ReadonlyArray<{ id: string; name: string }>;
  resolveBundledSkillDir(bundle: string): string;
  readServerPackageVersion(): Promise<string>;
  writeTargetVersion(
    home: string,
    target: 'cli-hosts',
    version: string,
    surface: 'desktop-direct',
  ): Promise<void>;
  recordSkillInstallEvent(event: {
    ts: string;
    surface: 'desktop-direct';
    target: 'cli-hosts';
    bundle?: string;
    outcome: 'installed' | 'failed';
    version?: string;
    reason?: string;
  }): Promise<void>;
  readBundleDecision(home: string, bundleName: string): Promise<boolean | null>;
  writeBundleDecision(home: string, bundleName: string, enabled: boolean): Promise<void>;
  removeBundleFromDisk(bundleId: string): readonly string[];
  stateWrites: Array<{ home: string; version: string }>;
  events: CapturedEvent[];
  decisionWrites: Array<{ bundleName: string; enabled: boolean }>;
  removals: string[];
}

const DISCOVERY_ONLY_BUNDLES = [{ id: 'discovery', name: 'openknowledge' }] as const;

function makeDeps(opts: {
  bundle: string;
  version?: string;
  versionThrows?: Error;
  resolveThrows?: Error;
  stateWriteThrows?: Error;
  bundleDecision?: boolean | null | Record<string, boolean | null>;
}): FakeDeps {
  const stateWrites: Array<{ home: string; version: string }> = [];
  const events: CapturedEvent[] = [];
  const decisionWrites: Array<{ bundleName: string; enabled: boolean }> = [];
  const removals: string[] = [];
  const decisionFor = (bundleName: string): boolean | null => {
    const d = opts.bundleDecision;
    if (d === undefined) return true;
    if (typeof d === 'object' && d !== null) return d[bundleName] ?? null;
    return d;
  };
  return {
    userGlobalBundles: DISCOVERY_ONLY_BUNDLES,
    resolveBundledSkillDir: () => {
      if (opts.resolveThrows) throw opts.resolveThrows;
      return opts.bundle;
    },
    readServerPackageVersion: async () => {
      if (opts.versionThrows) throw opts.versionThrows;
      return opts.version ?? '9.9.9';
    },
    writeTargetVersion: async (home, _target, version) => {
      if (opts.stateWriteThrows) throw opts.stateWriteThrows;
      stateWrites.push({ home, version });
    },
    recordSkillInstallEvent: async (event) => {
      events.push({
        ts: event.ts,
        outcome: event.outcome,
        bundle: event.bundle,
        version: event.version,
        reason: event.reason,
      });
    },
    readBundleDecision: async (_home, bundleName) => decisionFor(bundleName),
    writeBundleDecision: async (_home, bundleName, enabled) => {
      decisionWrites.push({ bundleName, enabled });
    },
    removeBundleFromDisk: (bundleId) => {
      removals.push(bundleId);
      return [];
    },
    stateWrites,
    events,
    decisionWrites,
    removals,
  };
}

describe('reconcileUserGlobalSkillBundles', () => {
  test('skipped on AppImage launches (ephemeral mount path)', async () => {
    const home = makeHome();
    const deps = makeDeps({ bundle: setupBundle() });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'linux',
      executablePath: '/tmp/.mount_okXYZ/openknowledge',
      env: { APPIMAGE: '/home/u/OK.AppImage', APPDIR: '/tmp/.mount_okXYZ' },
      deps,
    });
    expect(r.status).toBe('skipped');
    if (r.status === 'skipped') expect(r.reason).toBe('appimage-ephemeral');
  });

  test('linux deb install reaches done through the install-shape gate', async () => {
    const home = makeHome();
    mkdirSync(join(home, '.claude'), { recursive: true });
    const bundle = setupBundle();
    const deps = makeDeps({ bundle, version: '1.0.0' });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'linux',
      executablePath: '/opt/OpenKnowledge/openknowledge',
      deps,
    });
    expect(r.status).toBe('done');
    expect(existsSync(join(home, '.claude', 'skills', 'openknowledge', 'SKILL.md'))).toBe(true);
  });

  test('launch repair does not create an absent .agents host', async () => {
    const home = makeHome();
    const bundle = setupBundle();
    const deps = makeDeps({ bundle, version: '0.5.0-beta.41' });
    await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    const central = join(home, '.agents', 'skills', 'openknowledge', 'SKILL.md');
    expect(existsSync(central)).toBe(false);
    expect(existsSync(join(home, '.agents'))).toBe(false);
  });

  test('launch repair uses an existing Pi root without creating .agents', async () => {
    const home = makeHome();
    mkdirSync(join(home, '.pi'), { recursive: true });
    const bundle = setupBundle();
    const deps = makeDeps({ bundle, version: '0.5.0-beta.41' });
    await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });

    expect(existsSync(join(home, '.pi', 'agent', 'skills', 'openknowledge', 'SKILL.md'))).toBe(
      true,
    );
    expect(existsSync(join(home, '.agents'))).toBe(false);
  });

  test('grandfathers a bundle installed only in a concrete Pi root', async () => {
    const home = makeHome();
    seedSkill(
      join(home, '.pi', 'agent', 'skills', 'openknowledge'),
      OPENKNOWLEDGE_SKILL_MD('existing'),
    );
    const bundle = setupBundle();
    const deps = makeDeps({ bundle, version: '0.5.0-beta.41', bundleDecision: null });
    await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });

    expect(deps.decisionWrites).toEqual([{ bundleName: 'openknowledge', enabled: true }]);
    expect(existsSync(join(home, '.agents'))).toBe(false);
  });

  test('installs every user-global bundle (discovery + write-skill) for a detected tool', async () => {
    const home = makeHome();
    const bundle = setupBundle();
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
    const deps = {
      ...makeDeps({ bundle, version: '1.0.0' }),
      userGlobalBundles: [
        { id: 'discovery', name: 'openknowledge' },
        { id: 'write-skill', name: 'openknowledge-write-skill' },
      ],
    };
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    expect(r.status).toBe('done');
    for (const name of ['openknowledge', 'openknowledge-write-skill']) {
      expect(existsSync(join(home, '.claude', 'skills', name, 'SKILL.md'))).toBe(true);
    }
    const installed = deps.events.filter((e) => e.outcome === 'installed').map((e) => e.bundle);
    expect(installed.sort()).toEqual(['discovery', 'write-skill']);
    expect(deps.stateWrites).toEqual([{ home, version: '1.0.0' }]);
  });

  test('seed-if-absent: an existing copy OpenKnowledge wrote is left untouched (no overwrite)', async () => {
    const home = makeHome();
    const bundle = setupBundle();
    const central = join(home, '.claude', 'skills', 'openknowledge');
    seedSkill(central, OPENKNOWLEDGE_SKILL_MD('v-old'));
    writeFileSync(join(central, 'orphan.md'), 'stale');
    const deps = makeDeps({ bundle, version: '0.5.0-beta.41' });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    expect(r.status).toBe('done');
    expect(readFileSync(join(central, 'SKILL.md'), 'utf8')).toContain('v-old');
    expect(existsSync(join(central, 'orphan.md'))).toBe(true);
    expect(existsSync(join(central, 'extra.md'))).toBe(false);
    if (r.status === 'done') {
      expect(r.entries.find((e) => e.editorId === 'claude')?.status).toBe('skipped-present');
    }
  });

  test('only a tool whose home folder exists gets a copy; a missing tool gets no entry and no folder', async () => {
    const home = makeHome();
    mkdirSync(join(home, '.claude'), { recursive: true });
    const bundle = setupBundle();
    const deps = makeDeps({ bundle, version: '1.2.3' });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    expect(r.status).toBe('done');
    if (r.status === 'done') {
      const claude = r.entries.find((e) => e.kind === 'host' && e.editorId === 'claude');
      const cursor = r.entries.find((e) => e.kind === 'host' && e.editorId === 'cursor');
      expect(claude?.status).toBe('written');
      expect(cursor).toBeUndefined();
    }
    expect(existsSync(join(home, '.claude', 'skills', 'openknowledge', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(home, '.cursor'))).toBe(false);
  });

  test('every write failing → JSONL records outcome:failed reason:all-targets-failed', async () => {
    const home = makeHome();
    mkdirSync(join(home, '.claude'), { recursive: true });
    const deps = makeDeps({ bundle: setupBundle(), version: '3.2.1' });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
      fs: {
        existsSync: (path) => existsSync(path),
        isDirectory: () => false,
        lstatSync,
        readdirSync: () => [],
        readFileSync: () => Buffer.from(''),
        writeFileSync: () => {
          throw new Error('ENOSPC: no space left on device');
        },
        mkdirSync: () => {
          throw new Error('ENOSPC: no space left on device');
        },
        rmSync: () => {},
      },
    });
    expect(r.status).toBe('done');
    expect(deps.stateWrites).toEqual([]);
    const failed = deps.events.find((e) => e.outcome === 'failed');
    expect(failed?.reason).toBe('all-targets-failed');
    expect(failed?.version).toBe('3.2.1');
  });

  test('a bundle that lands nowhere reports failed even when a sibling bundle succeeds', async () => {
    const home = makeHome();
    mkdirSync(join(home, '.claude'), { recursive: true });
    const bundle = setupBundle();
    const deps = {
      ...makeDeps({ bundle, version: '4.5.6' }),
      userGlobalBundles: [
        { id: 'discovery', name: 'openknowledge' },
        { id: 'write-skill', name: 'openknowledge-write-skill' },
      ],
    };
    const failingBundleDir = 'openknowledge-write-skill';
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
      fs: {
        existsSync: (path) => existsSync(path),
        isDirectory: (path) => {
          try {
            return statSync(path).isDirectory();
          } catch {
            return false;
          }
        },
        lstatSync,
        readdirSync: (path) => readdirSync(path),
        readFileSync: (path) => readFileSync(path),
        writeFileSync: (path, content) => {
          if (path.includes(failingBundleDir)) throw new Error('synthetic: EACCES');
          writeFileSync(path, content);
        },
        mkdirSync: (path, options) => {
          mkdirSync(path, options);
        },
        rmSync: (path, options) => {
          rmSync(path, options);
        },
      },
    });

    expect(r.status).toBe('done');
    expect(existsSync(join(home, '.claude', 'skills', 'openknowledge', 'SKILL.md'))).toBe(true);
    const writeSkillEvents = deps.events.filter((e) => e.bundle === 'write-skill');
    expect(writeSkillEvents).toHaveLength(1);
    expect(writeSkillEvents[0]?.outcome).toBe('failed');
    expect(writeSkillEvents[0]?.reason).toBe('all-targets-failed');
    expect(deps.events.some((e) => e.outcome === 'installed')).toBe(false);
    expect(deps.stateWrites).toEqual([]);
  });

  test('bundle-missing surfaces as skipped with failed event', async () => {
    const home = makeHome();
    const deps = makeDeps({
      bundle: '/does-not-matter',
      resolveThrows: new Error('not found'),
    });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    expect(r.status).toBe('skipped');
    expect(deps.events[0]?.outcome).toBe('failed');
    expect(deps.stateWrites).toEqual([]);
  });

  test('version-read failure surfaces as skipped; no state-write', async () => {
    const home = makeHome();
    const deps = makeDeps({ bundle: setupBundle(), versionThrows: new Error('bad pkg') });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    expect(r.status).toBe('skipped');
    expect(deps.stateWrites).toEqual([]);
    expect(deps.events.at(-1)?.outcome).toBe('failed');
  });

  test('writeTargetVersion failure → JSONL outcome:failed (not installed) so event log matches state file', async () => {
    const home = makeHome();
    mkdirSync(join(home, '.claude'), { recursive: true });
    const deps = makeDeps({
      bundle: setupBundle(),
      version: '1.2.3',
      stateWriteThrows: new Error('ENOSPC: no space left on device'),
    });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    expect(r.status).toBe('done');
    expect(deps.stateWrites).toEqual([]);
    const installed = deps.events.find((e) => e.outcome === 'installed');
    expect(installed).toBeUndefined();
    const failed = deps.events.find((e) => e.outcome === 'failed');
    expect(failed?.version).toBe('1.2.3');
    expect(failed?.reason ?? '').toContain('state-write-failed');
    expect(failed?.reason ?? '').toContain('ENOSPC');
  });
});

describe('reconcileUserGlobalSkillBundles — per-bundle opt-in gate', () => {
  const DISCOVERY_DIR = ['.claude', 'skills', 'openknowledge'] as const;

  function seedInstalled(home: string): void {
    seedSkill(join(home, ...DISCOVERY_DIR), OPENKNOWLEDGE_SKILL_MD('preexisting'));
  }

  test('FR1: fresh machine (no decision, nothing on disk) installs nothing', async () => {
    const home = makeHome();
    const deps = makeDeps({ bundle: setupBundle(), bundleDecision: null });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    expect(r.status).toBe('skipped');
    if (r.status === 'skipped') expect(r.reason).toBe('all-bundles-declined');
    expect(existsSync(join(home, ...DISCOVERY_DIR, 'SKILL.md'))).toBe(false);
    expect(deps.events.some((e) => e.outcome === 'installed')).toBe(false);
  });

  test('D3b: declining an installed bundle removes it and does not re-install', async () => {
    const home = makeHome();
    seedInstalled(home);
    const deps = makeDeps({ bundle: setupBundle(), bundleDecision: false });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    expect(r.status).toBe('skipped');
    if (r.status === 'skipped') expect(r.reason).toBe('all-bundles-declined');
    expect(deps.removals).toEqual(['discovery']);
    expect(deps.events.some((e) => e.outcome === 'installed')).toBe(false);
  });

  test('FR4: grandfather — installed with no decision is kept + records enabled', async () => {
    const home = makeHome();
    seedInstalled(home);
    const deps = makeDeps({ bundle: setupBundle(), version: '1.0.0', bundleDecision: null });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    expect(r.status).toBe('done');
    expect(existsSync(join(home, ...DISCOVERY_DIR, 'SKILL.md'))).toBe(true);
    expect(deps.decisionWrites).toEqual([{ bundleName: 'openknowledge', enabled: true }]);
    expect(deps.removals).toEqual([]);
  });

  test('an upgrade replaces the copy written under the retired name and keeps an unstamped one', async () => {
    const home = makeHome();
    const retired = join(home, '.claude', 'skills', 'open-knowledge');
    seedSkill(retired, RENDERED_RETIRED_COPY);
    const teamSkill = join(home, '.agents', 'skills', 'open-knowledge');
    seedSkill(teamSkill, '---\nname: open-knowledge\ndescription: team\n---\n# ours\n');
    const deps = makeDeps({ bundle: setupBundle(), version: '1.0.0', bundleDecision: null });

    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      env: {},
      deps,
    });

    expect(r.status).toBe('done');
    expect(existsSync(join(home, ...DISCOVERY_DIR, 'SKILL.md'))).toBe(true);
    expect(existsSync(retired)).toBe(false);
    expect(readFileSync(join(teamSkill, 'SKILL.md'), 'utf8')).toContain('# ours');
    expect(deps.decisionWrites).toEqual([{ bundleName: 'openknowledge', enabled: true }]);
  });

  test('a failed preference read during the rename installs nothing and records no choice', async () => {
    const home = makeHome();
    const retired = join(home, '.claude', 'skills', 'open-knowledge');
    seedSkill(retired, RENDERED_RETIRED_COPY);
    const deps = {
      ...makeDeps({ bundle: setupBundle(), version: '1.0.0' }),
      readBundleDecision: async () => {
        throw new Error('state file busy');
      },
    };

    await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      env: {},
      deps,
    });

    expect(deps.decisionWrites).toEqual([]);
    expect(existsSync(join(home, ...DISCOVERY_DIR, 'SKILL.md'))).toBe(false);
    expect(existsSync(join(retired, 'SKILL.md'))).toBe(true);
  });

  test('mixed decision: declined bundle is removed while the enabled bundle installs', async () => {
    const home = makeHome();
    seedSkill(
      join(home, '.claude', 'skills', 'openknowledge-write-skill'),
      OPENKNOWLEDGE_SKILL_MD('preexisting'),
    );
    const deps = {
      ...makeDeps({
        bundle: setupBundle(),
        version: '1.0.0',
        bundleDecision: {
          openknowledge: true,
          'openknowledge-write-skill': false,
        },
      }),
      userGlobalBundles: [
        { id: 'discovery', name: 'openknowledge' },
        { id: 'write-skill', name: 'openknowledge-write-skill' },
      ],
    };
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
    });
    expect(r.status).toBe('done');
    expect(deps.removals).toEqual(['write-skill']);
    const installed = deps.events.filter((e) => e.outcome === 'installed').map((e) => e.bundle);
    expect(installed).toEqual(['discovery']);
  });
});

test.each(['stable', 'oss'])('keeps OSS discovery static with %s first', async (first) => {
  const home = makeHome();
  mkdirSync(join(home, '.claude'));
  const bundle = join(import.meta.dirname, '../../../server/assets/skills/discovery');
  const run = (deps: FakeDeps, seed = true) =>
    reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
      seed,
    });
  const read = (name: string) =>
    readFileSync(join(home, '.claude', 'skills', name, 'SKILL.md'), 'utf8');
  try {
    for (const channel of [first, first === 'oss' ? 'stable' : 'oss']) {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      await run(makeDeps({ bundle }));
    }
    const vendor = read('openknowledge');
    const oss = read('openknowledge-oss');
    expect(vendor).toContain('openknowledge --brain');
    expect(oss).toContain('openknowledge-oss MCP');
    expect(oss).not.toContain(' --brain');
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    const declined = makeDeps({
      bundle,
      bundleDecision: { 'openknowledge-oss': false, openknowledge: true },
    });
    await run(declined, false);
    expect(declined.removals).toEqual([]);
    await run({
      ...declined,
      readBundleDecision: async () => {
        throw new Error('unreadable');
      },
    });
    expect(declined.removals).toEqual([]);
    expect(read('openknowledge-oss')).toBe(oss);
    seedSkill(join(home, '.claude', 'skills', 'openknowledge-oss'), oss + 'edited');
    await run(makeDeps({ bundle }));
    expect(read('openknowledge-oss')).toBe(oss + 'edited');
    await run(declined);
    expect(declined.removals).toEqual(['discovery']);
    expect(read('openknowledge')).toBe(vendor);
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('seed: false', () => {
  test('without consent nothing is installed or recorded', async () => {
    const home = makeHome();
    mkdirSync(join(home, '.claude'), { recursive: true });
    const deps = makeDeps({ bundle: setupBundle(), version: '1.0.0' });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'linux',
      executablePath: '/opt/OpenKnowledge/openknowledge',
      deps,
      seed: false,
    });
    expect(r.status).toBe('skipped');
    if (r.status === 'skipped') expect(r.reason).toBe('consent-required');
    expect(existsSync(join(home, '.claude', 'skills'))).toBe(false);
    expect(deps.stateWrites).toEqual([]);
    expect(deps.events).toEqual([]);
    expect(deps.decisionWrites).toEqual([]);
  });

  test('without consent an existing openknowledge folder is neither removed nor replaced, even when declined', async () => {
    const home = makeHome();
    const dir = join(home, '.claude', 'skills', 'openknowledge');
    seedSkill(dir, OPENKNOWLEDGE_SKILL_MD('preexisting'));
    const deps = makeDeps({ bundle: setupBundle(), bundleDecision: false });
    const r = await reconcileUserGlobalSkillBundles({
      home,
      isPackaged: true,
      platform: 'darwin',
      executablePath: EXE,
      deps,
      seed: false,
    });
    expect(r.status).toBe('skipped');
    if (r.status === 'skipped') expect(r.reason).toBe('consent-required');
    expect(deps.removals).toEqual([]);
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(OPENKNOWLEDGE_SKILL_MD('preexisting'));
  });
});
