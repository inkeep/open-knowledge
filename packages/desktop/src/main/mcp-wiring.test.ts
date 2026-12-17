import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildManagedServerEntry,
  type EditorMcpTarget,
  type McpEntryClassification,
} from '@inkeep/openknowledge';
import type { BackgroundHostIconPlace } from '@inkeep/openknowledge-core/desktop-bridge';
import type { StartAtLogin, StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { writeUserMcpConfigs } from '../../../cli/src/commands/mcp-config-write.ts';
import { classifyExistingMcpEntry } from '../../../cli/src/commands/mcp-entry-classification.ts';
import { createTomlConfigEngine } from '../../../cli/src/native/toml-config-engine.ts';
import type { McpWiringEditorId } from '../shared/ipc-channels.ts';
import {
  type McpStatusMarker,
  type McpWiringCliSurface,
  type McpWiringDispatchTarget,
  type McpWiringFsOps,
  type McpWiringPathInstallSurface,
  type McpWiringSkillsSurface,
  readMcpStatusMarker,
  runMcpWiringOnFirstLaunch,
  writeMcpStatusMarker,
} from './mcp-wiring.ts';

const NATIVE_TOML_AVAILABLE = createTomlConfigEngine().backend === 'native';

function memoryFs(
  initial: Record<string, string> = {},
): McpWiringFsOps & { files: Record<string, string> } {
  const files = { ...initial };
  return {
    files,
    existsSync: (path) => Object.hasOwn(files, path),
    readFileSync: (path) => files[path] ?? '',
    writeFileSync: (path, content) => {
      files[path] = content;
    },
    mkdirSync: () => {},
    renameSync: (from, to) => {
      files[to] = files[from] ?? '';
      delete files[from];
    },
    unlinkSync: (path) => {
      delete files[path];
    },
  };
}

const PACKAGED_EXE = '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge';

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function fakeTarget(id: McpWiringEditorId): EditorMcpTarget {
  return {
    id,
    label: id,
    format: 'json',
    topLevelKey: 'mcpServers',
    serverName: () => 'openknowledge',
    configPath: (_cwd, home) => `${home}/.config-for-${id}.json`,
    buildEntry: () => buildManagedServerEntry({ mode: 'published' }),
    scope: 'global',
  };
}

describe('MCP status marker', () => {
  const markerPath = join('/home/alice', '.openknowledge', 'mcp-status.json');
  const betaMarkerPath = join('/home/alice', '.openknowledge-beta', 'mcp-status.json');

  test('writes confirmed marker without cliPath', () => {
    const fs = memoryFs();
    const marker: McpStatusMarker = {
      configured: true,
      configuredAt: '2026-05-26T00:00:00.000Z',
      editors: ['claude'],
    };
    writeMcpStatusMarker('/home/alice', marker, fs);
    expect(JSON.parse(fs.files[markerPath])).toEqual(marker);
  });

  test("Beta keeps its own marker under ~/.openknowledge-beta and never reads Stable's", () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    try {
      const fs = memoryFs({
        [markerPath]: JSON.stringify({
          configured: true,
          configuredAt: '2026-05-26T00:00:00.000Z',
          editors: ['claude'],
        }),
      });
      expect(readMcpStatusMarker('/home/alice', fs)).toBeNull();
      const marker: McpStatusMarker = { configured: false, skippedAt: '2026-09-30T00:00:00.000Z' };
      writeMcpStatusMarker('/home/alice', marker, fs);
      expect(JSON.parse(fs.files[betaMarkerPath])).toEqual(marker);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('reader accepts legacy confirmed marker carrying cliPath', () => {
    const fs = memoryFs({
      [markerPath]: JSON.stringify({
        configured: true,
        configuredAt: '2026-05-26T00:00:00.000Z',
        editors: [],
        cliPath: '/old/path',
      }),
    });
    expect(readMcpStatusMarker('/home/alice', fs)).toEqual({
      configured: false,
      skippedAt: '2026-05-26T00:00:00.000Z',
    });
  });
});

type WiringOpts = Parameters<typeof runMcpWiringOnFirstLaunch>[0];

function stubIpcMain(): WiringOpts['ipcMain'] & {
  handlers: Map<string, (...args: unknown[]) => unknown>;
} {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  return {
    handlers,
    handle(channel: string, fn: (...args: unknown[]) => unknown) {
      handlers.set(channel, fn);
    },
    removeHandler(channel: string) {
      handlers.delete(channel);
    },
  } as unknown as WiringOpts['ipcMain'] & {
    handlers: Map<string, (...args: unknown[]) => unknown>;
  };
}

function fakeWebContents(
  id: number,
  opts: { failSend?: boolean } = {},
): McpWiringDispatchTarget & {
  sent: Array<{ channel: string; payload: unknown }>;
  destroyedListenerCount(): number;
  destroy(): void;
  close(): void;
} {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const destroyedListeners: Array<() => void> = [];
  const destroy = () => {
    for (const listener of destroyedListeners.splice(0)) listener();
  };
  return {
    id,
    sent,
    send(channel: string, payload?: unknown) {
      if (opts.failSend) throw new Error('WebContents was destroyed');
      sent.push({ channel, payload });
    },
    once(_event: 'destroyed', listener: () => void) {
      destroyedListeners.push(listener);
    },
    removeListener(_event: 'destroyed', listener: () => void) {
      const index = destroyedListeners.indexOf(listener);
      if (index !== -1) destroyedListeners.splice(index, 1);
    },
    destroyedListenerCount: () => destroyedListeners.length,
    destroy,
    close: destroy,
  };
}

function ackMount(ipcMain: ReturnType<typeof stubIpcMain>, sender: McpWiringDispatchTarget): void {
  ipcMain.handlers.get('ok:mcp-wiring:renderer-ready')?.({ sender });
}

function buildFirstLaunchCli(): { cli: McpWiringCliSurface; writes: McpWiringEditorId[][] } {
  const target = fakeTarget('claude' as McpWiringEditorId);
  const writes: McpWiringEditorId[][] = [];
  const cli: McpWiringCliSurface = {
    detectInstalledEditors: () => ['claude' as McpWiringEditorId],
    classifyExistingMcpEntry: () => ({ kind: 'absent' }) as McpEntryClassification,
    readExistingMcpEntry: () => null,
    allEditorIds: ['claude' as McpWiringEditorId],
    editorTargets: { claude: target } as Record<McpWiringEditorId, EditorMcpTarget>,
    writeUserMcpConfigs: async ({ editors }) => {
      writes.push([...editors]);
      return editors.map((editorId) => ({
        editorId,
        label: editorId,
        action: 'written' as const,
        configPath: target.configPath('', '/home/u'),
        serverName: 'openknowledge',
      }));
    },
  };
  return { cli, writes };
}

const SILENT_LOGGER = { info() {}, warn() {}, error() {}, event() {} };

const STUB_PATH_DESCRIPTOR = {
  shellDetected: true,
  rcFilesToTouch: ['~/.zshrc'],
  alreadyInstalled: false,
} as const;

function stubPathInstall(
  overrides: Partial<McpWiringPathInstallSurface> = {},
): McpWiringPathInstallSurface & { consentCalls: Array<'granted' | 'declined'> } {
  const consentCalls: Array<'granted' | 'declined'> = [];
  return {
    consentCalls,
    computeDescriptor: () => ({ ...STUB_PATH_DESCRIPTOR, rcFilesToTouch: ['~/.zshrc'] }),
    applyConsent: async (status) => {
      consentCalls.push(status);
      return { ok: true as const };
    },
    ...overrides,
  };
}

function stubSkills(
  descriptors: McpWiringSkillsSurface['descriptors'] = [],
  overrides: Partial<McpWiringSkillsSurface> = {},
): McpWiringSkillsSurface & { consentCalls: string[][] } {
  const consentCalls: string[][] = [];
  return {
    consentCalls,
    descriptors,
    applyConsent: (enabledIds) => {
      consentCalls.push([...enabledIds]);
      return { ok: true as const, kept: [] };
    },
    ...overrides,
  };
}

function buildWiringOpts(overrides: Partial<WiringOpts> = {}): WiringOpts {
  const { cli } = buildFirstLaunchCli();
  return {
    isPackaged: true,
    executablePath: PACKAGED_EXE,
    home: '/home/u',
    platform: 'darwin',
    ipcMain: stubIpcMain(),
    cli,
    pathInstall: stubPathInstall(),
    prepareSkills: () => stubSkills(),
    fs: memoryFs(),
    logger: SILENT_LOGGER,
    ...overrides,
  };
}

function setupWithBackground({
  iconStored = true,
  iconPlace = 'menu-bar',
  startAtLogin = async () => ({ chosen: 'background', system: 'registered' }),
}: {
  iconStored?: boolean;
  iconPlace?: BackgroundHostIconPlace;
  startAtLogin?: () => Promise<StartAtLogin>;
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ok-setup-start-at-login-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const applied: { part: string; setupRecorded: boolean }[] = [];
  const ipcMain = stubIpcMain();
  const sender = fakeWebContents(71);
  const opts = {
    ...buildWiringOpts({ fs: undefined, home, ipcMain }),
    showIconAndStartAtLogin: {
      hasIconProgram: true,
      iconPlace: async () => iconPlace,
      showIcon: async () => {
        applied.push({
          part: 'icon',
          setupRecorded: readMcpStatusMarker(home)?.firstRunVersion === 2,
        });
        if (!iconStored) throw new Error('The icon setting could not be stored.');
      },
      startAtLogin: async (chosen: StartAtLoginChoice) => {
        applied.push({
          part: `start-at-login ${chosen}`,
          setupRecorded: readMcpStatusMarker(home)?.firstRunVersion === 2,
        });
        return startAtLogin();
      },
    },
  };
  const handle = runMcpWiringOnFirstLaunch(opts);
  onTestFinished(() => handle.destroy());
  ackMount(ipcMain, sender);
  expect(sender.sent[0]?.payload).toMatchObject({
    origin: 'first-run',
    showIconAndStartAtLoginOffered: true,
  });
  const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
  if (confirm === undefined) throw new Error('The confirm handler was not registered.');
  return {
    confirm: (ticked: boolean) =>
      confirm({ sender }, { editorIds: [], ...(ticked ? { showIconAndStartAtLogin: true } : {}) }),
    applied,
    marker: () => readMcpStatusMarker(home),
    restart: () => runMcpWiringOnFirstLaunch({ ...opts, ipcMain: stubIpcMain() }),
  };
}

describe('editor consent', () => {
  test('an empty answer preserves a verified installation even without an earlier marker', async () => {
    const { cli, writes } = buildFirstLaunchCli();
    const fs = memoryFs();
    const home = '/home/u';
    const ipcMain = stubIpcMain();
    const sender = fakeWebContents(42);
    const existing = buildManagedServerEntry({ mode: 'published', platformName: 'darwin' });
    const read = vi.fn(() => existing);
    const wiring = runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        home,
        fs,
        ipcMain,
        immediateDispatchTarget: sender,
        cli: { ...cli, readExistingMcpEntry: read },
      }),
    );
    read.mockClear();
    const answer = await ipcMain.handlers.get('ok:mcp-wiring:confirm')?.(
      { sender },
      { editorIds: [] },
    );
    expect(answer).toEqual({ ok: true });
    expect(read).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(readMcpStatusMarker(home, fs)).toMatchObject({ configured: true, editors: ['claude'] });
    wiring.destroy();
  });

  test.each(['stable', 'beta', 'cloud', 'oss'])(
    '%s answers an empty choice without calling a writer or forgetting prior editors',
    async (channel) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const fs = memoryFs();
      const { cli, writes } = buildFirstLaunchCli();
      const home = '/home/u';
      const ipcMain = stubIpcMain();
      const sender = fakeWebContents(11);
      const opts = buildWiringOpts({ ipcMain, cli, fs, home, immediateDispatchTarget: sender });
      const confirm = () =>
        ipcMain.handlers.get('ok:mcp-wiring:confirm')?.({ sender }, { editorIds: [] });
      const first = runMcpWiringOnFirstLaunch(opts);
      expect(await confirm()).toEqual({ ok: true });
      expect(writes).toEqual([]);
      expect(readMcpStatusMarker(home, fs)).toMatchObject({
        configured: false,
        firstRunVersion: 2,
      });
      first.destroy();
      expect(runMcpWiringOnFirstLaunch(opts).armed).toBe(false);
      const prior = {
        configured: true,
        configuredAt: '2026-10-16T00:00:00.000Z',
        editors: ['claude'],
        firstRunVersion: 2,
      } as const;
      writeMcpStatusMarker(home, { ...prior, editors: [...prior.editors] }, fs);
      const again = runMcpWiringOnFirstLaunch({ ...opts, forceShow: true });
      expect(await confirm()).toEqual({ ok: true });
      expect(writes).toEqual([]);
      expect(readMcpStatusMarker(home, fs)).toEqual(prior);
      again.destroy();
    },
  );

  test.each([
    {},
    { editorIds: null },
    { editorIds: ['missing'] },
    { editorIds: ['claude', 'missing'] },
  ])('rejects invalid editor choices %j without treating them as an answer', async (request) => {
    const { cli, writes } = buildFirstLaunchCli();
    const fs = memoryFs();
    const ipcMain = stubIpcMain();
    const sender = fakeWebContents(11);
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({ cli, fs, ipcMain, immediateDispatchTarget: sender }),
    );
    expect(
      await ipcMain.handlers.get('ok:mcp-wiring:confirm')?.({ sender }, request),
    ).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    expect(readMcpStatusMarker('/home/u', fs)).toBeNull();
  });

  test('failed editor setup still applies PATH, skills and background choices', async () => {
    const fs = memoryFs();
    const { cli } = buildFirstLaunchCli();
    const ipcMain = stubIpcMain();
    const sender = fakeWebContents(11);
    const skills = stubSkills([{ id: 'discovery', name: 'Discovery', paths: ['skill'] }]);
    const pathInstall = stubPathInstall();
    const choices: string[] = [];
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        fs,
        immediateDispatchTarget: sender,
        pathInstall,
        prepareSkills: () => skills,
        cli: {
          ...cli,
          writeUserMcpConfigs: async () => [
            {
              editorId: 'claude',
              label: 'Claude',
              action: 'failed',
              configPath: '/config',
              serverName: 'openknowledge',
            },
          ],
        },
        showIconAndStartAtLogin: {
          hasIconProgram: true,
          iconPlace: async () => 'tray',
          showIcon: async () => {
            choices.push('icon');
          },
          startAtLogin: async (chosen) => {
            choices.push(chosen);
            return { chosen, system: 'registered' };
          },
        },
      }),
    );
    expect(
      await ipcMain.handlers.get('ok:mcp-wiring:confirm')?.(
        { sender },
        {
          editorIds: ['claude'],
          pathInstall: false,
          skills: ['discovery'],
          showIconAndStartAtLogin: true,
        },
      ),
    ).toMatchObject({ ok: false });
    expect(pathInstall.consentCalls).toEqual(['declined']);
    expect(skills.consentCalls).toEqual([['discovery']]);
    expect(choices).toEqual(['icon', 'background']);
    expect(readMcpStatusMarker('/home/u', fs)).toBeNull();
  });
});

describe('first-run icon and Start at login choice', () => {
  test('a ticked Finish turns the icon on and then sets Start at login to menu bar only, after setup is recorded', async () => {
    const setup = setupWithBackground();
    expect(await setup.confirm(true)).toEqual({ ok: true });
    expect(setup.marker()).toMatchObject({ configured: false, firstRunVersion: 2 });
    expect(setup.applied).toEqual([
      { part: 'icon', setupRecorded: true },
      { part: 'start-at-login background', setupRecorded: true },
    ]);
  });

  test.for(['tray', 'none'] as const)(
    'where the icon lives in the %s place, a ticked Finish sets Start at login to the value that keeps the app running there',
    async (iconPlace) => {
      const setup = setupWithBackground({ iconPlace });
      expect(await setup.confirm(true)).toEqual({ ok: true });
      expect(setup.applied).toEqual([
        { part: 'icon', setupRecorded: true },
        {
          part: `start-at-login ${iconPlace === 'none' ? 'app' : 'background'}`,
          setupRecorded: true,
        },
      ]);
    },
  );

  test('an unticked Finish turns nothing on and changes nothing', async () => {
    const setup = setupWithBackground();
    expect(await setup.confirm(false)).toEqual({ ok: true });
    expect(setup.marker()).toMatchObject({ configured: false, firstRunVersion: 2 });
    expect(setup.applied).toEqual([]);
  });

  test('an icon that cannot be turned on is reported, keeps setup complete, and Start at login is not tried', async () => {
    const setup = setupWithBackground({ iconStored: false });
    expect(await setup.confirm(true)).toEqual({
      ok: true,
      showIconAndStartAtLoginNotApplied: 'icon',
    });
    expect(setup.marker()).toMatchObject({ configured: false, firstRunVersion: 2 });
    expect(setup.restart().armed).toBe(false);
    expect(setup.applied).toEqual([{ part: 'icon', setupRecorded: true }]);
  });

  test('a Start at login the system refuses after the icon is on is reported as that part and keeps setup complete', async () => {
    const setup = setupWithBackground({
      startAtLogin: async () => {
        throw new Error('The system did not change Start at login.');
      },
    });
    expect(await setup.confirm(true)).toEqual({
      ok: true,
      showIconAndStartAtLoginNotApplied: 'start-at-login',
    });
    expect(setup.marker()).toMatchObject({ configured: false, firstRunVersion: 2 });
    expect(setup.restart().armed).toBe(false);
    expect(setup.applied).toEqual([
      { part: 'icon', setupRecorded: true },
      { part: 'start-at-login background', setupRecorded: true },
    ]);
  });

  test('a Start at login macOS holds for approval is reported as held, with what the system confirmed and nothing left to apply later', async () => {
    const setup = setupWithBackground({
      startAtLogin: async () => ({ chosen: 'background', system: 'needs_approval' }),
    });
    expect(await setup.confirm(true)).toEqual({
      ok: true,
      showIconAndStartAtLoginNotApplied: 'start-at-login-held',
    });
    expect(setup.marker()).toMatchObject({ configured: false, firstRunVersion: 2 });
    expect(setup.applied).toEqual([
      { part: 'icon', setupRecorded: true },
      { part: 'start-at-login background', setupRecorded: true },
    ]);
  });
});

describe('first-run startup capability', () => {
  const offerFor = ({
    platform = 'darwin',
    isPackaged = true,
    forceShow = false,
    background = { hasIconProgram: true },
  }: {
    platform?: 'darwin' | 'win32' | 'linux';
    isPackaged?: boolean;
    forceShow?: boolean;
    background?: { hasIconProgram: boolean } | null;
  }) => {
    const target = fakeWebContents(71);
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        platform,
        isPackaged,
        executablePath:
          platform === 'win32'
            ? 'C:\\Users\\fixture\\AppData\\Local\\Programs\\OpenKnowledge\\OpenKnowledge.exe'
            : PACKAGED_EXE,
        forceShow,
        forceEnv: '1',
        ...(background === null
          ? {}
          : {
              showIconAndStartAtLogin: {
                ...background,
                iconPlace: async () => 'menu-bar' as const,
                showIcon: async () => {},
                startAtLogin: async () => ({ chosen: 'background', system: 'registered' }),
              },
            }),
        immediateDispatchTarget: target,
      }),
    );
    return target.sent[0]?.payload;
  };

  test.for(
    (['win32', 'linux', 'darwin'] as const).flatMap((platform) =>
      [false, true].map((isPackaged) => ({ platform, isPackaged })),
    ),
  )(
    'setup on $platform packaged=$isPackaged advertises startup only when packaged',
    ({ platform, isPackaged }) => {
      expect(offerFor({ platform, isPackaged })).toMatchObject({
        showIconAndStartAtLoginOffered: isPackaged,
      });
    },
  );

  test.for([
    { shown: 'reopened from Settings', forceShow: true, background: undefined },
    {
      shown: 'whose background process has no icon program',
      forceShow: false,
      background: { hasIconProgram: false },
    },
    { shown: 'with no background process', forceShow: false, background: null },
  ])('a packaged setup $shown advertises no startup', ({ forceShow, background }) => {
    expect(offerFor({ forceShow, background })).toMatchObject({
      showIconAndStartAtLoginOffered: false,
    });
  });
});

describe('runMcpWiringOnFirstLaunch — AppImage launch', () => {
  test('a packaged Linux AppImage launch shows nothing and registers no consent handlers', () => {
    const linuxLaunch = (executablePath: string, env: Record<string, string>) => {
      const ipcMain = stubIpcMain();
      const target = fakeWebContents(81);
      const handle = runMcpWiringOnFirstLaunch(
        buildWiringOpts({
          platform: 'linux',
          executablePath,
          env,
          ipcMain,
          immediateDispatchTarget: target,
        }),
      );
      return { handle, ipcMain, target };
    };

    const control = linuxLaunch('/opt/OpenKnowledge/openknowledge', {});
    expect(control.handle.armed).toBe(true);
    expect(control.target.sent.map((m) => m.channel)).toContain('ok:mcp-wiring:show');
    expect(control.ipcMain.handlers.size).toBeGreaterThan(0);

    const appImage = linuxLaunch('/tmp/.mount_OKAbc123/openknowledge', {
      APPIMAGE: '/home/u/Downloads/OpenKnowledge.AppImage',
      APPDIR: '/tmp/.mount_OKAbc123',
    });
    expect(appImage.handle.armed).toBe(false);
    expect(appImage.target.sent).toEqual([]);
    expect(appImage.ipcMain.handlers.size).toBe(0);
  });
});

describe('runMcpWiringOnFirstLaunch — dev channel', () => {
  test('a dev build reports why it wrote no user-level config and leaves the marker unwritten', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'dev');
    try {
      const ipcMain = stubIpcMain();
      const wc = fakeWebContents(11);
      const fs = memoryFs();
      const { cli } = buildFirstLaunchCli();
      runMcpWiringOnFirstLaunch(
        buildWiringOpts({
          ipcMain,
          cli: { ...cli, writeUserMcpConfigs: (opts) => writeUserMcpConfigs(opts) },
          fs,
          immediateDispatchTarget: wc,
        }),
      );

      const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
      const result = await confirm?.({ sender: { id: 11 } }, { editorIds: ['claude'] });
      expect(result).toMatchObject({ ok: false });
      expect((result as { error: string }).error).toContain(
        "Couldn't add MCP to claude: A dev build registers no OpenKnowledge MCP entry in user-level editor config. To use this checkout, point your AI tool at `node <checkout>/packages/cli/dist/cli.mjs mcp` with OPENKNOWLEDGE_CHANNEL=dev in its environment, or set OPENKNOWLEDGE_CHANNEL=stable. The dialog will reappear on next launch so you can retry.",
      );
      expect(readMcpStatusMarker('/home/u', fs)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('runMcpWiringOnFirstLaunch — skills consent leg', () => {
  const TWO_SKILLS = [
    {
      id: 'discovery',
      name: 'open-knowledge-discovery',
      installed: false,
      skipped: [],
      paths: ['~/.claude/skills/open-knowledge-discovery'],
    },
    {
      id: 'write-skill',
      name: 'openknowledge-write-skill',
      installed: false,
      skipped: [],
      paths: ['~/.claude/skills/openknowledge-write-skill'],
    },
  ];

  test('confirm applies the checked skill subset and emits per-bundle telemetry', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const { cli } = buildFirstLaunchCli();
    const skills = stubSkills(TWO_SKILLS);
    const events: Array<Record<string, unknown>> = [];
    const logger = {
      info: () => {},
      warn: () => {},
      error: () => {},
      event: (p: { event: string; [k: string]: unknown }) => events.push(p),
    };
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        cli,
        fs,
        prepareSkills: () => skills,
        logger,
        immediateDispatchTarget: wc,
      }),
    );

    expect(wc.sent[0]?.payload).toMatchObject({ globalSkills: TWO_SKILLS });

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = await confirm?.(
      { sender: { id: 11 } },
      { editorIds: ['claude'], skills: ['discovery'] },
    );
    expect(result).toEqual({ ok: true });
    expect(skills.consentCalls).toEqual([['discovery']]);
    expect(events).toContainEqual({
      event: 'mcp-wiring-skill-consent-granted',
      severity: 'info',
      bundle: 'discovery',
    });
    expect(events).toContainEqual({
      event: 'mcp-wiring-skill-consent-declined',
      severity: 'info',
      bundle: 'write-skill',
    });
  });

  test('an omitted skills field records no decision and leaves installs standing', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const { cli } = buildFirstLaunchCli();
    const skills = stubSkills(TWO_SKILLS);
    const events: Array<Record<string, unknown>> = [];
    const logger = {
      info: () => {},
      warn: () => {},
      error: () => {},
      event: (p: { event: string; [k: string]: unknown }) => events.push(p),
    };
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        cli,
        fs,
        prepareSkills: () => skills,
        logger,
        immediateDispatchTarget: wc,
      }),
    );

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = await confirm?.({ sender: { id: 11 } }, { editorIds: [] });
    expect(result).toEqual({ ok: true });
    expect(skills.consentCalls).toEqual([]);
    expect(events.filter((e) => String(e.event).startsWith('mcp-wiring-skill-consent'))).toEqual(
      [],
    );
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({
      configured: false,
      firstRunVersion: 2,
    });
  });

  test('an explicit empty skills array still declines every offered bundle', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const { cli } = buildFirstLaunchCli();
    const skills = stubSkills(TWO_SKILLS);
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        cli,
        fs,
        prepareSkills: () => skills,
        immediateDispatchTarget: wc,
      }),
    );

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    await confirm?.({ sender: { id: 11 } }, { editorIds: [], skills: [] });
    expect(skills.consentCalls).toEqual([[]]);
  });

  test('a failed skills leg defers the marker so the dialog re-fires', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const { cli } = buildFirstLaunchCli();
    const skills = stubSkills(TWO_SKILLS, {
      applyConsent: () => ({ ok: false as const, error: 'disk full' }),
    });
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        cli,
        fs,
        prepareSkills: () => skills,
        immediateDispatchTarget: wc,
      }),
    );

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = await confirm?.(
      { sender: { id: 11 } },
      { editorIds: ['claude'], skills: ['discovery'] },
    );
    expect(result?.ok).toBe(false);
    expect(readMcpStatusMarker('/home/u', fs)).toBeNull();
  });
});

describe('runMcpWiringOnFirstLaunch — mid-session immediate dispatch', () => {
  test('show dispatches to the provided target and binds confirm to its sender', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const { cli, writes } = buildFirstLaunchCli();
    const handle = runMcpWiringOnFirstLaunch(
      buildWiringOpts({ ipcMain, cli, fs, immediateDispatchTarget: wc }),
    );

    expect(handle.armed).toBe(true);
    expect(wc.sent).toEqual([
      {
        channel: 'ok:mcp-wiring:show',
        payload: {
          origin: 'first-run',
          showIconAndStartAtLoginOffered: false,
          detectedEditors: [
            {
              id: 'claude',
              label: 'claude',
              detected: true,
              willReplace: false,
              configPath: '~/.config-for-claude.json',
              entryLocator: 'mcpServers.openknowledge',
            },
          ],
          pathInstall: {
            shellDetected: true,
            rcFilesToTouch: ['~/.zshrc'],
            alreadyInstalled: false,
          },
          globalSkills: [],
        },
      },
    ]);
    const otherWindow = fakeWebContents(12);
    ackMount(ipcMain, otherWindow);
    expect(otherWindow.sent).toEqual([]);

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    expect(confirm).toBeDefined();
    const result = await confirm?.({ sender: { id: 11 } }, { editorIds: ['claude'] });
    expect(result).toEqual({ ok: true });
    expect(writes).toEqual([['claude' as McpWiringEditorId]]);
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({
      configured: true,
      editors: ['claude'],
    });
  });

  test('a declined editor is not recorded as configured and emits the decline signal', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const events: Array<Record<string, unknown>> = [];
    const claude = fakeTarget('claude' as McpWiringEditorId);
    const cursor = fakeTarget('cursor' as McpWiringEditorId);
    const cli: McpWiringCliSurface = {
      detectInstalledEditors: () => ['claude' as McpWiringEditorId, 'cursor' as McpWiringEditorId],
      classifyExistingMcpEntry: () => ({ kind: 'absent' }) as McpEntryClassification,
      readExistingMcpEntry: () => null,
      allEditorIds: ['claude' as McpWiringEditorId, 'cursor' as McpWiringEditorId],
      editorTargets: { claude, cursor } as Record<McpWiringEditorId, EditorMcpTarget>,
      writeUserMcpConfigs: async ({ editors }) =>
        editors.map((editorId) =>
          editorId === 'cursor'
            ? {
                editorId,
                label: editorId,
                action: 'declined' as const,
                configPath: '/home/u/.cursor/mcp.json',
                serverName: 'openknowledge',
                declineReason: 'unparseable' as const,
              }
            : {
                editorId,
                label: editorId,
                action: 'written' as const,
                configPath: '/home/u/.claude.json',
                serverName: 'openknowledge',
              },
        ),
    };
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        cli,
        fs,
        immediateDispatchTarget: wc,
        logger: { info() {}, warn() {}, error() {}, event: (e) => events.push(e) },
      }),
    );

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = await confirm?.({ sender: { id: 11 } }, { editorIds: ['claude', 'cursor'] });
    expect(result).toEqual({ ok: true });

    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({
      configured: true,
      editors: ['claude'],
    });

    const decline = events.find((e) => e.event === 'mcp-config-decline');
    expect(decline).toMatchObject({
      event: 'mcp-config-decline',
      scope: 'user',
      surface: 'desktop-firstlaunch',
      editorId: 'cursor',
      reason: 'unparseable',
    });
    expect(decline).not.toHaveProperty('configPath');
  });

  test('confirm from a window other than the dispatch target is rejected', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const { cli, writes } = buildFirstLaunchCli();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, cli, immediateDispatchTarget: wc }));

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = (await confirm?.({ sender: { id: 99 } }, { editorIds: ['claude'] })) as {
      ok: boolean;
    };
    expect(result.ok).toBe(false);
    expect(writes).toEqual([]);
  });

  test('skip from the dispatch target writes the skip marker without touching configs', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const { cli, writes } = buildFirstLaunchCli();
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        cli,
        fs,
        immediateDispatchTarget: wc,
        now: () => new Date('2026-06-10T00:00:00.000Z'),
      }),
    );

    const skip = ipcMain.handlers.get('ok:mcp-wiring:skip');
    expect(skip).toBeDefined();
    const result = await skip?.({ sender: { id: 11 } });
    expect(result).toEqual({ ok: true });
    expect(writes).toEqual([]);
    expect(readMcpStatusMarker('/home/u', fs)).toEqual({
      configured: false,
      skippedAt: '2026-06-10T00:00:00.000Z',
      firstRunVersion: 2,
    });
  });

  test('skip from a window other than the dispatch target is rejected', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs, immediateDispatchTarget: wc }));

    const skip = ipcMain.handlers.get('ok:mcp-wiring:skip');
    const result = (await skip?.({ sender: { id: 99 } })) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(readMcpStatusMarker('/home/u', fs)).toBeNull();
  });

  test('forceShow + immediate target re-fires the dialog over a prior skip marker', () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(7);
    const fs = memoryFs({
      '/home/u/.openknowledge/mcp-status.json': JSON.stringify({
        configured: false,
        skippedAt: '2026-05-26T00:00:00.000Z',
      }),
    });
    const handle = runMcpWiringOnFirstLaunch(
      buildWiringOpts({ ipcMain, fs, forceShow: true, immediateDispatchTarget: wc }),
    );
    expect(handle.armed).toBe(true);
    expect(wc.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    const otherWindow = fakeWebContents(8);
    ackMount(ipcMain, otherWindow);
    expect(otherWindow.sent).toEqual([]);
  });

  test('failed immediate dispatch leaves the mount-ack fallback armed', async () => {
    const ipcMain = stubIpcMain();
    const broken = fakeWebContents(11, { failSend: true });
    const fs = memoryFs();
    const { cli, writes } = buildFirstLaunchCli();
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({ ipcMain, cli, fs, immediateDispatchTarget: broken }),
    );

    const ready = ipcMain.handlers.get('ok:mcp-wiring:renderer-ready');
    expect(ready).toBeDefined();

    const wc2 = fakeWebContents(22);
    ready?.({ sender: wc2 });
    expect(wc2.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    const otherWindow = fakeWebContents(23);
    ackMount(ipcMain, otherWindow);
    expect(otherWindow.sent).toEqual([]);

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = await confirm?.({ sender: { id: 22 } }, { editorIds: ['claude'] });
    expect(result).toEqual({ ok: true });
    expect(writes).toEqual([['claude' as McpWiringEditorId]]);
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({
      configured: true,
      editors: ['claude'],
    });
  });

  test('forceShow marks the payload as user-initiated, the boot path as first-run', () => {
    const forced = fakeWebContents(31);
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain: stubIpcMain(),
        fs: memoryFs(),
        forceShow: true,
        immediateDispatchTarget: forced,
      }),
    );
    expect(forced.sent[0]?.payload).toMatchObject({ origin: 'reconfigure' });

    const booted = fakeWebContents(32);
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain: stubIpcMain(),
        fs: memoryFs(),
        immediateDispatchTarget: booted,
      }),
    );
    expect(booted.sent[0]?.payload).toMatchObject({ origin: 'first-run' });
  });

  test('a window that took the dialog and closed hands it to a window that acked meanwhile', async () => {
    const ipcMain = stubIpcMain();
    const fs = memoryFs();
    const { cli, writes } = buildFirstLaunchCli();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, cli, fs }));

    const navigator = fakeWebContents(1);
    const editor = fakeWebContents(2);
    ackMount(ipcMain, navigator);
    ackMount(ipcMain, editor);
    expect(navigator.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    expect(editor.sent).toEqual([]);

    navigator.destroy();
    expect(editor.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    expect(await confirm?.({ sender: { id: 1 } }, { editorIds: ['claude'] })).toMatchObject({
      ok: false,
    });
    expect(await confirm?.({ sender: { id: 2 } }, { editorIds: ['claude'] })).toEqual({
      ok: true,
    });
    expect(writes).toEqual([['claude' as McpWiringEditorId]]);
  });

  test('a window that took the dialog and closed hands it to the next window that acks', () => {
    const ipcMain = stubIpcMain();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs: memoryFs() }));

    const navigator = fakeWebContents(1);
    ackMount(ipcMain, navigator);
    navigator.destroy();

    const editor = fakeWebContents(2);
    ackMount(ipcMain, editor);
    expect(editor.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
  });

  test('a window closing after consent does not re-show the dialog elsewhere', async () => {
    const ipcMain = stubIpcMain();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs: memoryFs() }));

    const navigator = fakeWebContents(1);
    const editor = fakeWebContents(2);
    ackMount(ipcMain, navigator);
    ackMount(ipcMain, editor);
    await ipcMain.handlers.get('ok:mcp-wiring:skip')?.({ sender: { id: 1 } });
    navigator.destroy();
    const late = fakeWebContents(3);
    ackMount(ipcMain, late);

    expect(editor.sent).toEqual([]);
    expect(late.sent).toEqual([]);
  });

  test('the window holding the dialog re-receives it when its renderer re-acks', () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(4);
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, immediateDispatchTarget: wc }));

    ackMount(ipcMain, wc);
    expect(wc.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show', 'ok:mcp-wiring:show']);
  });

  test('a window closing that does not hold the dialog leaves the holder undisturbed', async () => {
    const ipcMain = stubIpcMain();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs: memoryFs() }));

    const navigator = fakeWebContents(1);
    const editor = fakeWebContents(2);
    ackMount(ipcMain, navigator);
    ackMount(ipcMain, editor);
    editor.destroy();

    expect(navigator.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    expect(await confirm?.({ sender: { id: 1 } }, { editorIds: ['claude'] })).toEqual({
      ok: true,
    });
  });

  test('an immediately dispatched dialog whose window closes moves to a window that acked', async () => {
    const ipcMain = stubIpcMain();
    const navigator = fakeWebContents(1);
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({ ipcMain, fs: memoryFs(), immediateDispatchTarget: navigator }),
    );

    const editor = fakeWebContents(2);
    ackMount(ipcMain, editor);
    navigator.destroy();

    expect(editor.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    expect(await confirm?.({ sender: { id: 2 } }, { editorIds: ['claude'] })).toEqual({
      ok: true,
    });
  });

  test('a closed dialog skips a window that cannot receive it and goes to the next one', async () => {
    const ipcMain = stubIpcMain();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs: memoryFs() }));

    const navigator = fakeWebContents(1);
    const closing = fakeWebContents(2, { failSend: true });
    const editor = fakeWebContents(3);
    ackMount(ipcMain, navigator);
    ackMount(ipcMain, closing);
    ackMount(ipcMain, editor);
    navigator.destroy();

    expect(closing.sent).toEqual([]);
    expect(editor.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    expect(await confirm?.({ sender: { id: 3 } }, { editorIds: ['claude'] })).toEqual({
      ok: true,
    });
  });

  test('a reconfigure dialog is shown once and does not follow the user to other windows', () => {
    const ipcMain = stubIpcMain();
    const settings = fakeWebContents(41);
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        fs: memoryFs(),
        forceShow: true,
        immediateDispatchTarget: settings,
      }),
    );

    const editor = fakeWebContents(42);
    ackMount(ipcMain, editor);
    ackMount(ipcMain, settings);
    settings.destroy();
    const late = fakeWebContents(43);
    ackMount(ipcMain, late);

    expect(settings.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    expect(editor.sent).toEqual([]);
    expect(late.sent).toEqual([]);
  });

  test('a reconfigure dialog with no loaded window goes once to the first window that acks', async () => {
    const ipcMain = stubIpcMain();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs: memoryFs(), forceShow: true }));

    const first = fakeWebContents(51);
    const second = fakeWebContents(52);
    ackMount(ipcMain, first);
    ackMount(ipcMain, second);
    ackMount(ipcMain, first);

    expect(first.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    expect(first.sent[0]?.payload).toMatchObject({ origin: 'reconfigure' });
    expect(second.sent).toEqual([]);
    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    expect(await confirm?.({ sender: { id: 51 } }, { editorIds: ['claude'] })).toEqual({
      ok: true,
    });
  });

  test('a failed attempt from a window that is still open leaves the dialog where it is', async () => {
    const ipcMain = stubIpcMain();
    const { cli } = buildFirstLaunchCli();
    const failingCli: McpWiringCliSurface = {
      ...cli,
      writeUserMcpConfigs: async ({ editors }) =>
        editors.map((editorId) => ({
          editorId,
          label: editorId,
          action: 'failed' as const,
          configPath: '/home/u/.claude.json',
          serverName: 'openknowledge',
          error: 'EACCES',
        })),
    };
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, cli: failingCli, fs: memoryFs() }));

    const navigator = fakeWebContents(1);
    const editor = fakeWebContents(2);
    ackMount(ipcMain, navigator);
    ackMount(ipcMain, editor);
    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    expect(await confirm?.({ sender: { id: 1 } }, { editorIds: ['claude'] })).toMatchObject({
      ok: false,
    });

    expect(navigator.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    expect(editor.sent).toEqual([]);
  });

  test('a destroyed handle keeps no window subscription and shows nothing when its window closes', () => {
    const ipcMain = stubIpcMain();
    const handle = runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs: memoryFs() }));

    const navigator = fakeWebContents(1);
    const editor = fakeWebContents(2);
    ackMount(ipcMain, navigator);
    ackMount(ipcMain, editor);
    expect(navigator.destroyedListenerCount()).toBe(1);
    expect(editor.destroyedListenerCount()).toBe(1);

    handle.destroy();
    expect(navigator.destroyedListenerCount()).toBe(0);
    expect(editor.destroyedListenerCount()).toBe(0);

    navigator.destroy();
    expect(navigator.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    expect(editor.sent).toEqual([]);
  });

  test('a window that closes while its consent attempt fails hands the dialog on', async () => {
    const ipcMain = stubIpcMain();
    const fs = memoryFs();
    const { cli } = buildFirstLaunchCli();
    let failFirstWrite: ((err: Error) => void) | undefined;
    const pendingCli: McpWiringCliSurface = {
      ...cli,
      writeUserMcpConfigs: (args) => {
        if (failFirstWrite !== undefined) return cli.writeUserMcpConfigs(args);
        const { promise, reject } =
          Promise.withResolvers<Awaited<ReturnType<McpWiringCliSurface['writeUserMcpConfigs']>>>();
        failFirstWrite = reject;
        return promise;
      },
    };
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, cli: pendingCli, fs }));

    const navigator = fakeWebContents(1);
    ackMount(ipcMain, navigator);
    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const attempt = confirm?.({ sender: { id: 1 } }, { editorIds: ['claude'] });
    const editor = fakeWebContents(2);
    ackMount(ipcMain, editor);
    navigator.destroy();
    expect(editor.sent).toEqual([]);

    failFirstWrite?.(new Error('EACCES'));
    expect(await attempt).toMatchObject({ ok: false });
    expect(editor.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    expect(await confirm?.({ sender: { id: 2 } }, { editorIds: ['claude'] })).toEqual({
      ok: true,
    });
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({ configured: true });
  });

  test('an accepted setup finishes after its window closes and is not offered again', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-setup-window-closed-'));
    const ipcMain = stubIpcMain();
    const { cli } = buildFirstLaunchCli();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pendingCli: McpWiringCliSurface = {
      ...cli,
      writeUserMcpConfigs: async (args) => {
        started.resolve();
        await release.promise;
        return cli.writeUserMcpConfigs(args);
      },
    };
    const startupChoices: { part: string; setupRecorded: boolean }[] = [];
    const record = (part: string) => async () => {
      startupChoices.push({ part, setupRecorded: readMcpStatusMarker(home)?.configured === true });
    };
    const opts = {
      ...buildWiringOpts({ home, ipcMain, cli: pendingCli, fs: undefined }),
      showIconAndStartAtLogin: {
        hasIconProgram: true,
        iconPlace: async () => 'menu-bar' as const,
        showIcon: record('icon'),
        startAtLogin: async () => {
          await record('start-at-login')();
          return { chosen: 'background' as const, system: 'registered' as const };
        },
      },
    };
    const handle = runMcpWiringOnFirstLaunch(opts);
    let attempt: unknown;
    onTestFinished(async () => {
      release.resolve();
      await attempt;
      handle.destroy();
      rmSync(home, { recursive: true, force: true });
    });

    const holder = fakeWebContents(1);
    const other = fakeWebContents(2);
    ackMount(ipcMain, holder);
    ackMount(ipcMain, other);
    expect(holder.sent.map((message) => message.channel)).toEqual(['ok:mcp-wiring:show']);
    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    if (confirm === undefined) throw new Error('The confirm handler was not registered.');
    attempt = confirm(
      { sender: { id: holder.id } },
      { editorIds: ['claude'], showIconAndStartAtLogin: true },
    );
    await started.promise;
    expect(readMcpStatusMarker(home)).toBeNull();
    expect(holder.destroyedListenerCount()).toBe(1);

    holder.destroy();

    expect(other.sent).toEqual([]);
    release.resolve();
    expect(await attempt).toEqual({ ok: true });
    expect(readMcpStatusMarker(home)).toMatchObject({ configured: true, editors: ['claude'] });
    expect(startupChoices).toEqual([
      { part: 'icon', setupRecorded: true },
      { part: 'start-at-login', setupRecorded: true },
    ]);
    ackMount(ipcMain, other);
    const later = fakeWebContents(3);
    ackMount(ipcMain, later);
    expect(other.sent).toEqual([]);
    expect(later.sent).toEqual([]);
  });

  test('a consent attempt that fails after the handle is destroyed shows nothing', async () => {
    const ipcMain = stubIpcMain();
    const { cli } = buildFirstLaunchCli();
    let failWrite: ((err: Error) => void) | undefined;
    const pendingCli: McpWiringCliSurface = {
      ...cli,
      writeUserMcpConfigs: () => {
        const { promise, reject } =
          Promise.withResolvers<Awaited<ReturnType<McpWiringCliSurface['writeUserMcpConfigs']>>>();
        failWrite = reject;
        return promise;
      },
    };
    const handle = runMcpWiringOnFirstLaunch(
      buildWiringOpts({ ipcMain, cli: pendingCli, fs: memoryFs() }),
    );

    const navigator = fakeWebContents(1);
    ackMount(ipcMain, navigator);
    const attempt = ipcMain.handlers.get('ok:mcp-wiring:confirm')?.(
      { sender: { id: 1 } },
      { editorIds: ['claude'] },
    );
    const editor = fakeWebContents(2);
    ackMount(ipcMain, editor);
    navigator.destroy();
    handle.destroy();

    failWrite?.(new Error('EACCES'));
    expect(await attempt).toMatchObject({ ok: false });
    expect(editor.sent).toEqual([]);
  });

  test('no immediate target preserves the boot-path mount-ack behavior', () => {
    const ipcMain = stubIpcMain();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain }));

    expect(ipcMain.handlers.has('ok:mcp-wiring:renderer-ready')).toBe(true);
    const wc = fakeWebContents(5);
    ipcMain.handlers.get('ok:mcp-wiring:renderer-ready')?.({ sender: wc });
    expect(wc.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
  });
});

describe('runMcpWiringOnFirstLaunch: a window that closes before the consent is answered', () => {
  test('a transient window that took the dialog hands it to the window already waiting', async () => {
    const ipcMain = stubIpcMain();
    const fs = memoryFs();
    const { cli, writes } = buildFirstLaunchCli();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, cli, fs }));
    const ready = (sender: ReturnType<typeof fakeWebContents>) =>
      ipcMain.handlers.get('ok:mcp-wiring:renderer-ready')?.({ sender });
    const navigator = fakeWebContents(1);
    const editor = fakeWebContents(2);

    ready(navigator);
    ready(editor);
    expect(navigator.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    expect(editor.sent).toEqual([]);

    navigator.close();
    expect(editor.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    expect(editor.sent[0]?.payload).toEqual(navigator.sent[0]?.payload);

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    expect(await confirm?.({ sender: { id: 1 } }, { editorIds: ['claude'] })).toMatchObject({
      ok: false,
    });
    expect(await confirm?.({ sender: { id: 2 } }, { editorIds: ['claude'] })).toEqual({ ok: true });
    expect(writes).toEqual([['claude' as McpWiringEditorId]]);
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({ configured: true });
  });

  test('with no window waiting, the next window to load receives the dialog', () => {
    const ipcMain = stubIpcMain();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs: memoryFs() }));
    const ready = (sender: ReturnType<typeof fakeWebContents>) =>
      ipcMain.handlers.get('ok:mcp-wiring:renderer-ready')?.({ sender });
    const navigator = fakeWebContents(1);
    ready(navigator);
    navigator.close();

    const editor = fakeWebContents(2);
    ready(editor);
    expect(editor.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
  });

  test('a waiting window that closed first is skipped for the next live one', () => {
    const ipcMain = stubIpcMain();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs: memoryFs() }));
    const ready = (sender: ReturnType<typeof fakeWebContents>) =>
      ipcMain.handlers.get('ok:mcp-wiring:renderer-ready')?.({ sender });
    const navigator = fakeWebContents(1);
    const editor = fakeWebContents(2);
    const note = fakeWebContents(3);
    ready(navigator);
    ready(editor);
    ready(note);
    note.close();

    navigator.close();
    expect(note.sent).toEqual([]);
    expect(editor.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
  });

  test('an answered dialog is not shown again when its window closes', async () => {
    const ipcMain = stubIpcMain();
    const fs = memoryFs();
    runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs }));
    const ready = (sender: ReturnType<typeof fakeWebContents>) =>
      ipcMain.handlers.get('ok:mcp-wiring:renderer-ready')?.({ sender });
    const navigator = fakeWebContents(1);
    const editor = fakeWebContents(2);
    ready(navigator);
    ready(editor);

    const skip = ipcMain.handlers.get('ok:mcp-wiring:skip');
    expect(await skip?.({ sender: { id: 1 } })).toEqual({ ok: true });
    navigator.close();
    ready(fakeWebContents(4));
    expect(editor.sent).toEqual([]);
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({ configured: false });
  });

  test('a reconfigure request is not shown again once its window closes', () => {
    const ipcMain = stubIpcMain();
    const settingsWindow = fakeWebContents(1);
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        fs: memoryFs(),
        forceShow: true,
        immediateDispatchTarget: settingsWindow,
      }),
    );
    expect(settingsWindow.sent.map((s) => s.channel)).toEqual(['ok:mcp-wiring:show']);
    const later = fakeWebContents(2);
    ipcMain.handlers.get('ok:mcp-wiring:renderer-ready')?.({ sender: later });
    settingsWindow.close();
    const afterClose = fakeWebContents(3);
    ipcMain.handlers.get('ok:mcp-wiring:renderer-ready')?.({ sender: afterClose });
    expect(later.sent).toEqual([]);
    expect(afterClose.sent).toEqual([]);
  });

  test('a destroyed handle does not show the dialog again', () => {
    const ipcMain = stubIpcMain();
    const handle = runMcpWiringOnFirstLaunch(buildWiringOpts({ ipcMain, fs: memoryFs() }));
    const ready = (sender: ReturnType<typeof fakeWebContents>) =>
      ipcMain.handlers.get('ok:mcp-wiring:renderer-ready')?.({ sender });
    const navigator = fakeWebContents(1);
    const editor = fakeWebContents(2);
    ready(navigator);
    ready(editor);

    handle.destroy();
    navigator.close();
    expect(editor.sent).toEqual([]);
  });
});

describe('runMcpWiringOnFirstLaunch — PATH consent leg', () => {
  test('confirm with pathInstall:true applies granted consent and writes the marker', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const pathInstall = stubPathInstall();
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({ ipcMain, fs, pathInstall, immediateDispatchTarget: wc }),
    );

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = await confirm?.(
      { sender: { id: 11 } },
      { editorIds: ['claude'], pathInstall: true },
    );
    expect(result).toEqual({ ok: true });
    expect(pathInstall.consentCalls).toEqual(['granted']);
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({ configured: true });
  });

  test('confirm with pathInstall:false records the decline (and still wires editors)', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const pathInstall = stubPathInstall();
    const { cli, writes } = buildFirstLaunchCli();
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({ ipcMain, cli, fs, pathInstall, immediateDispatchTarget: wc }),
    );

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = await confirm?.(
      { sender: { id: 11 } },
      { editorIds: ['claude'], pathInstall: false },
    );
    expect(result).toEqual({ ok: true });
    expect(pathInstall.consentCalls).toEqual(['declined']);
    expect(writes).toEqual([['claude' as McpWiringEditorId]]);
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({ configured: true });
  });

  test('a reconfigure Finish with nothing ticked writes no MCP entry and records no PATH or skill decision', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const { cli, writes } = buildFirstLaunchCli();
    const pathInstall = stubPathInstall({
      computeDescriptor: () => ({ ...STUB_PATH_DESCRIPTOR, alreadyInstalled: true }),
    });
    const skills = stubSkills([
      {
        id: 'discovery',
        name: 'open-knowledge-discovery',
        installed: false,
        skipped: [],
        paths: ['~/.claude/skills/open-knowledge-discovery'],
      },
    ]);
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        cli,
        fs,
        pathInstall,
        prepareSkills: () => skills,
        forceShow: true,
        immediateDispatchTarget: wc,
      }),
    );
    expect(wc.sent[0]?.payload).toMatchObject({ origin: 'reconfigure' });

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = await confirm?.(
      { sender: { id: 11 } },
      { editorIds: [], pathInstall: undefined, skills: undefined },
    );
    expect(result).toEqual({ ok: true });
    expect(writes).toEqual([]);
    expect(pathInstall.consentCalls).toEqual([]);
    expect(skills.consentCalls).toEqual([]);
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({
      configured: false,
      firstRunVersion: 2,
    });
  });

  test('confirm without pathInstall leaves the PATH surface untouched (no decision solicited)', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const pathInstall = stubPathInstall();
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({ ipcMain, fs, pathInstall, immediateDispatchTarget: wc }),
    );

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = await confirm?.({ sender: { id: 11 } }, { editorIds: ['claude'] });
    expect(result).toEqual({ ok: true });
    expect(pathInstall.consentCalls).toEqual([]);
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({ configured: true });
  });

  test('a failed PATH leg defers the marker and allows a same-boot retry (deferred-marker mirror)', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const events: Array<Record<string, unknown>> = [];
    const outcomes = [
      { ok: false as const, error: 'EACCES: /home/u/.zshrc' },
      { ok: true as const },
    ];
    const consentCalls: Array<'granted' | 'declined'> = [];
    const pathInstall: McpWiringPathInstallSurface = {
      computeDescriptor: () => ({ ...STUB_PATH_DESCRIPTOR, rcFilesToTouch: ['~/.zshrc'] }),
      applyConsent: async (status) => {
        consentCalls.push(status);
        return outcomes.shift() ?? { ok: true as const };
      },
    };
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        fs,
        pathInstall,
        immediateDispatchTarget: wc,
        logger: { info() {}, warn() {}, error() {}, event: (e) => events.push(e) },
      }),
    );

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const first = (await confirm?.(
      { sender: { id: 11 } },
      { editorIds: ['claude'], pathInstall: true },
    )) as { ok: boolean; error?: string };
    expect(first.ok).toBe(false);
    expect(first.error).toContain(
      "Couldn't add openknowledge to your PATH (EACCES: /home/u/.zshrc).",
    );
    expect(readMcpStatusMarker('/home/u', fs)).toBeNull();
    expect(events.find((e) => e.event === 'mcp-wiring-path-consent-failed')).toMatchObject({
      decision: 'granted',
    });

    const second = await confirm?.(
      { sender: { id: 11 } },
      { editorIds: ['claude'], pathInstall: true },
    );
    expect(second).toEqual({ ok: true });
    expect(consentCalls).toEqual(['granted', 'granted']);
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({ configured: true });
  });

  test('a partial PATH leg fails the dialog before the skills apply, so it shows again', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const partial =
      "Couldn't update ~/.bash_profile. Check its permissions. openknowledge is on your PATH through the managed block in ~/.zshrc. Fix the file's permissions, then try again.";
    const pathInstall: McpWiringPathInstallSurface = {
      computeDescriptor: () => ({ ...STUB_PATH_DESCRIPTOR, rcFilesToTouch: ['~/.zshrc'] }),
      applyConsent: async () => ({ ok: false as const, error: partial, partial: true as const }),
    };
    const skills = stubSkills([
      {
        id: 'discovery',
        name: 'open-knowledge-discovery',
        installed: false,
        skipped: [],
        paths: [],
      },
    ]);
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        fs,
        pathInstall,
        prepareSkills: () => skills,
        immediateDispatchTarget: wc,
      }),
    );

    const confirm = ipcMain.handlers.get('ok:mcp-wiring:confirm');
    const result = await confirm?.(
      { sender: { id: 11 } },
      { editorIds: ['claude'], pathInstall: true, skills: ['discovery'] },
    );

    expect(result).toEqual({
      ok: false,
      error: `Couldn't add openknowledge to your PATH (${partial}). The dialog will reappear on next launch so you can retry.`,
    });
    expect(skills.consentCalls).toEqual([]);
    expect(readMcpStatusMarker('/home/u', fs)).toBeNull();
  });

  test('a throwing descriptor degrades to a hidden PATH row instead of killing the dialog', () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const events: Array<Record<string, unknown>> = [];
    const pathInstall = stubPathInstall({
      computeDescriptor: () => {
        throw new Error('marker unreadable');
      },
    });
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        pathInstall,
        immediateDispatchTarget: wc,
        logger: { info() {}, warn() {}, error() {}, event: (e) => events.push(e) },
      }),
    );

    expect(wc.sent).toHaveLength(1);
    expect((wc.sent[0]?.payload as { pathInstall: unknown } | undefined)?.pathInstall).toEqual({
      shellDetected: false,
      rcFilesToTouch: [],
      alreadyInstalled: false,
    });
    expect(events.some((e) => e.event === 'mcp-wiring-path-descriptor-failed')).toBe(true);
  });

  test('a throwing skills descriptor degrades to no skill rows instead of killing the dialog', () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const events: Array<Record<string, unknown>> = [];
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({
        ipcMain,
        prepareSkills: () => {
          throw new Error('bundle dir unreadable');
        },
        logger: { info() {}, warn() {}, error() {}, event: (e) => events.push(e) },
        immediateDispatchTarget: wc,
      }),
    );

    expect(wc.sent).toHaveLength(1);
    expect((wc.sent[0]?.payload as { globalSkills: unknown } | undefined)?.globalSkills).toEqual(
      [],
    );
    expect(events.some((e) => e.event === 'mcp-wiring-skill-descriptors-failed')).toBe(true);
    expect(ipcMain.handlers.has('ok:mcp-wiring:confirm')).toBe(true);
  });

  test('skip never touches the PATH surface', async () => {
    const ipcMain = stubIpcMain();
    const wc = fakeWebContents(11);
    const fs = memoryFs();
    const pathInstall = stubPathInstall();
    runMcpWiringOnFirstLaunch(
      buildWiringOpts({ ipcMain, fs, pathInstall, immediateDispatchTarget: wc }),
    );

    const skip = ipcMain.handlers.get('ok:mcp-wiring:skip');
    const result = await skip?.({ sender: { id: 11 } });
    expect(result).toEqual({ ok: true });
    expect(pathInstall.consentCalls).toEqual([]);
    expect(readMcpStatusMarker('/home/u', fs)).toMatchObject({ configured: false });
  });
});

describe('native TOML classification', () => {
  test.skipIf(!NATIVE_TOML_AVAILABLE)(
    'a valid i64 Codex config reads as having no OpenKnowledge entry and stays byte-unchanged',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'ok-native-toml-i64-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const tomlPath = join(dir, 'config.toml');
      const original = [
        '# my codex config — keep my comments!',
        'model = "gpt-5"',
        '',
        '[mcp_servers.other]',
        'command = "node"',
        'startup_timeout_ms = 9223372036854775807',
        '',
      ].join('\n');
      writeFileSync(tomlPath, original);
      const target: EditorMcpTarget = {
        id: 'codex' as McpWiringEditorId,
        label: 'Codex',
        format: 'toml',
        topLevelKey: 'mcp_servers',
        serverName: () => 'openknowledge',
        configPath: () => tomlPath,
        buildEntry: () => buildManagedServerEntry({ mode: 'published' }),
        scope: 'global',
      };

      expect(classifyExistingMcpEntry(target, '', undefined, tomlPath)).toEqual({
        kind: 'no-entry',
      });
      expect(readFileSync(tomlPath, 'utf8')).toBe(original);
      expect(readdirSync(dir).some((name) => name.includes('.broken-'))).toBe(false);
    },
  );
});
