import * as nodeFs from 'node:fs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deriveConnectionStatus, planProbes } from '@inkeep/openknowledge-core';
import { readBundleDecision, writeBundleDecision } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EDITOR_TARGETS } from '../../../cli/src/commands/editors.ts';
import { writeUserMcpConfigs } from '../../../cli/src/commands/mcp-config-write.ts';
import { createCliProbeResolver } from '../../../cli/src/integrations/registry-probes.ts';
import { removeUserGlobalSkillBundle } from '../../../cli/src/integrations/skill-teardown.ts';
import { collectDesktopHostSnapshot } from './agent-registry-probes.ts';
import { cliRouteEvidence } from './cli-reachability.ts';
import {
  computePathInstallStatus,
  ensureCliOnPath,
  pathInstallMarkerPath,
  removePathShimFromRcFiles,
} from './path-install.ts';
import { reconcileUserGlobalSkillBundles } from './skill-reclaim.ts';

vi.mock('../shared/desktop-variant.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/desktop-variant.ts')>();
  return { ...actual, DESKTOP_VARIANT: actual.DESKTOP_VARIANTS.cloud };
});

const CLOUD_EXE = '/Applications/OpenKnowledge Cloud.app/Contents/MacOS/OpenKnowledge Cloud';
const EARLIER_EXE =
  '/Users/tester/Downloads/OpenKnowledge Cloud.app/Contents/MacOS/OpenKnowledge Cloud';
const OUTDATED_CLOUD_LAUNCHER = {
  command: '/bin/sh',
  args: ['-l', '-c', '# ok-mcp-cloud-v5\nexec openknowledge-cloud mcp'],
};
const TODAYS_CLOUD_LAUNCHER = {
  command: '/bin/sh',
  args: ['-l', '-c', '# ok-mcp-cloud-v6\nexec open-knowledge-cloud mcp'],
};
const GRANTED = { status: 'granted', at: '2026-10-01T00:00:00.000Z' } as const;
const SILENT = { info() {}, warn() {}, error() {}, event() {} };

let root: string;
let home: string;
let brainDir: string;
let bundleDir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-startup-writes-')));
  home = join(root, 'home');
  brainDir = join(root, 'project');
  bundleDir = join(root, 'bundle');
  for (const dir of ['.claude', '.codex', '.cursor'])
    mkdirSync(join(home, dir), { recursive: true });
  mkdirSync(brainDir);
  writeFileSync(join(brainDir, 'README.md'), '# Notes\n');
  mkdirSync(bundleDir);
  writeFileSync(join(bundleDir, 'SKILL.md'), '---\nname: open-knowledge-discovery\n---\n');
  for (const name of [
    'PI_CODING_AGENT_DIR',
    'CODEX_HOME',
    'COPILOT_HOME',
    'XDG_CONFIG_HOME',
    'APPDATA',
    'LOCALAPPDATA',
  ])
    vi.stubEnv(name, undefined);
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function pathInstall(
  executablePath: string,
  consentDecision?: { status: 'granted' | 'declined'; at: string },
) {
  return ensureCliOnPath({
    executablePath,
    isPackaged: true,
    platform: 'darwin',
    home,
    bundleVersion: '0.90.0-cloud.0',
    env: { HOME: home, SHELL: '/bin/zsh' },
    spawn: async () => ({ code: 0, stdout: '/usr/bin:/bin', stderr: '' }),
    logger: SILENT,
    ...(consentDecision ? { consentDecision } : {}),
  });
}

async function launch(): Promise<void> {
  await pathInstall(CLOUD_EXE);
  await reconcileUserGlobalSkillBundles({
    home,
    isPackaged: true,
    platform: 'darwin',
    executablePath: CLOUD_EXE,
    seed: false,
    logger: SILENT,
    deps: {
      userGlobalBundles: [{ id: 'discovery', name: 'open-knowledge-discovery' }],
      resolveBundledSkillDir: () => bundleDir,
      readServerPackageVersion: async () => '0.90.0',
      writeTargetVersion: async () => {
        throw new Error('a reconcile-only pass records no installed version');
      },
      readBundleDecision: (target, name) => readBundleDecision(target, name),
      writeBundleDecision: (target, name, enabled) => writeBundleDecision(target, name, enabled),
      removeBundleFromDisk: () => removeUserGlobalSkillBundle(home, 'discovery'),
      recordSkillInstallEvent: async () => {},
    },
  });
}

function treeSnapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const stat = nodeFs.lstatSync(path);
    const body = stat.isSymbolicLink()
      ? `-> ${readlinkSync(path)}`
      : stat.isFile()
        ? readFileSync(path, 'utf8')
        : '';
    out[path] = `${stat.mode}:${stat.mtimeMs}:${body}`;
  }
  return out;
}

function seedMcpEntry(path: string, entry: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ mcpServers: { 'openknowledge-cloud': entry } }, null, 2));
}

function seedSkill(skillsRoot: string, name: string): void {
  mkdirSync(join(home, skillsRoot, name), { recursive: true });
  writeFileSync(join(home, skillsRoot, name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
}

function renamePathInstallToTodaysBuild(): void {
  const marker = JSON.parse(readFileSync(pathInstallMarkerPath(home), 'utf8'));
  for (const rcFile of marker.rcFiles as string[]) {
    writeFileSync(
      rcFile,
      readFileSync(rcFile, 'utf8').replaceAll(
        'openknowledge cloud cli',
        'open-knowledge cloud cli',
      ),
    );
  }
  const link = join(home, '.openknowledge-cloud', 'bin', 'openknowledge-cloud');
  const retiredWrapper = join(dirname(readlinkSync(link)), 'open-knowledge-cloud.sh');
  nodeFs.unlinkSync(link);
  nodeFs.symlinkSync(retiredWrapper, join(dirname(link), 'open-knowledge-cloud'));
  writeFileSync(
    pathInstallMarkerPath(home),
    JSON.stringify({ ...marker, bundleWrapperPath: retiredWrapper }),
  );
}

function seedTodaysClaudeEntry(): void {
  writeFileSync(
    EDITOR_TARGETS.claude.configPath('', home),
    JSON.stringify({ mcpServers: { 'open-knowledge-cloud': TODAYS_CLOUD_LAUNCHER } }, null, 2),
  );
}

function terminalCommandStatus() {
  return computePathInstallStatus({
    home,
    platform: 'darwin',
    env: { SHELL: '/bin/zsh' },
    executablePath: CLOUD_EXE,
    logger: SILENT,
  });
}

async function claudeUserMcpCell() {
  const item = planProbes().find(
    (candidate) => candidate.satisfierId === 'claude/mcp/user/config-entry',
  );
  if (item === undefined) throw new Error('no claude user MCP probe');
  return await createCliProbeResolver({ cwd: brainDir, home })(item);
}

describe('the Cloud app at launch', () => {
  test('a fresh install with no consent writes nothing at launch', async () => {
    const homeBefore = treeSnapshot(home);
    const brainBefore = treeSnapshot(brainDir);

    await launch();

    expect(treeSnapshot(home)).toEqual(homeBefore);
    expect(treeSnapshot(brainDir)).toEqual(brainBefore);
  });

  test('a consented profile with outdated entries stays byte-identical, and its agent still reads connected', async () => {
    const written = await writeUserMcpConfigs({ editors: ['claude'], home });
    expect(written.map((result) => result.action)).toEqual(['written']);
    seedMcpEntry(EDITOR_TARGETS.cursor.configPath('', home), OUTDATED_CLOUD_LAUNCHER);
    expect(
      (await pathInstall(EARLIER_EXE, { status: 'granted', at: '2026-10-01T00:00:00.000Z' }))
        .status,
    ).toBe('installed');
    seedSkill('.claude/skills', 'openknowledge');
    seedSkill('.claude/skills', 'open-knowledge-discovery');
    seedMcpEntry(join(brainDir, '.mcp.json'), OUTDATED_CLOUD_LAUNCHER);
    const homeBefore = treeSnapshot(home);
    const brainBefore = treeSnapshot(brainDir);

    await launch();

    expect(treeSnapshot(home)).toEqual(homeBefore);
    expect(treeSnapshot(brainDir)).toEqual(brainBefore);
    const snapshot = await collectDesktopHostSnapshot({
      resolve: createCliProbeResolver({
        cwd: brainDir,
        home,
        cliCommandEvidence: cliRouteEvidence(async () => 'not-reachable'),
      }),
      probeEditorPresence: async () => ({ cliOnPath: { claude: true }, schemeHandler: {} }),
    });
    expect(
      deriveConnectionStatus({
        agentId: 'claude',
        mode: 'external',
        snapshot,
      }),
    ).toBe('connected');
  });

  test('a Cloud discovery copy with no recorded choice causes no startup preference write', async () => {
    const folder = join(home, '.claude/skills/open-knowledge-discovery');
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'SKILL.md'),
      '---\nname: open-knowledge-discovery\nmetadata:\n  openknowledge-channel: cloud\n---\nowned\n',
    );
    const before = treeSnapshot(home);

    await launch();

    expect(treeSnapshot(home)).toEqual(before);
    expect(await readBundleDecision(home, 'open-knowledge-discovery')).toBeNull();
  });

  test('an editor entry from before the rename stays byte-identical at launch, reads Outdated, and Update moves it', async () => {
    seedTodaysClaudeEntry();
    const homeBefore = treeSnapshot(home);

    await launch();

    expect(treeSnapshot(home)).toEqual(homeBefore);
    expect((await claudeUserMcpCell())?.state).toBe('drifted');

    expect(
      (await writeUserMcpConfigs({ editors: ['claude'], home, replaceEntry: true }))[0]?.action,
    ).toBe('overwritten');

    expect((await claudeUserMcpCell())?.state).toBe('satisfied');
    const servers = JSON.parse(
      readFileSync(EDITOR_TARGETS.claude.configPath('', home), 'utf8'),
    ).mcpServers;
    expect(Object.keys(servers)).toEqual(['openknowledge-cloud']);
  });

  test.skipIf(process.platform === 'win32')(
    'a terminal command from before the rename stays byte-identical at launch, reads Outdated, and Update repairs it',
    async () => {
      expect((await pathInstall(EARLIER_EXE, GRANTED)).status).toBe('installed');
      renamePathInstallToTodaysBuild();
      const homeBefore = treeSnapshot(home);

      await launch();

      expect(treeSnapshot(home)).toEqual(homeBefore);
      expect(terminalCommandStatus()).toMatchObject({
        commandName: 'openknowledge-cloud',
        state: 'outdated',
      });

      expect((await pathInstall(CLOUD_EXE, GRANTED)).status).toBe('installed');

      const fixed = terminalCommandStatus();
      expect(fixed).toMatchObject({ state: 'installed' });
      expect(fixed).not.toHaveProperty('needsFix');
      expect(
        readdirSync(join(home, '.openknowledge-cloud', 'bin')).filter((name) =>
          name.includes('knowledge'),
        ),
      ).toEqual(['openknowledge-cloud']);
    },
  );

  test('a command link an earlier launch left without an rc block stays as it was', async () => {
    await pathInstall(EARLIER_EXE, { status: 'granted', at: '2026-10-01T00:00:00.000Z' });
    removePathShimFromRcFiles({
      home,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
      logger: SILENT,
    });
    const markerPath = pathInstallMarkerPath(home);
    const { consent: _withdrawn, ...undecided } = JSON.parse(readFileSync(markerPath, 'utf8'));
    writeFileSync(markerPath, JSON.stringify(undecided));
    const link = join(home, '.openknowledge-cloud', 'bin', 'openknowledge-cloud');
    expect(existsSync(dirname(link)) && readdirSync(dirname(link))).toContain(
      'openknowledge-cloud',
    );
    const homeBefore = treeSnapshot(home);

    await launch();

    expect(treeSnapshot(home)).toEqual(homeBefore);
  });
});
