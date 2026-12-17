import { join } from 'node:path';
import { EMPTY_DETECTION_SNAPSHOT, EMPTY_PROBE_SNAPSHOT } from '@inkeep/openknowledge-core';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { writeUserMcpConfigs } from '../../../cli/src/commands/mcp-config-write.ts';
import type {
  AgentIntegrationsApplyRequest,
  AgentIntegrationsApplyResult,
  IntegrationsSetRequest,
  IntegrationsSetResult,
  IntegrationsStatus,
  McpWiringEditorId,
} from '../shared/ipc-channels.ts';
import {
  classifyEditorState,
  detectedEditorsFromProbes,
  type IntegrationsCliSurface,
  type IntegrationsPathSurface,
  type IntegrationsSkillsSurface,
  type RegisterIntegrationsSettingsOpts,
  registerIntegrationsSettings,
  testPinnedSchemeHandlers,
} from './integrations-settings.ts';
import type { McpStatusMarker, McpWiringFsOps } from './mcp-wiring.ts';

const HOME = '/test-home';
const MARKER_PATH = join(HOME, '.openknowledge', 'mcp-status.json');

function memFs(initial: Record<string, string> = {}): McpWiringFsOps & {
  files: Map<string, string>;
} {
  const files = new Map(Object.entries(initial));
  return {
    files,
    existsSync: (path) => files.has(path),
    readFileSync: (path) => {
      const content = files.get(path);
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return content;
    },
    writeFileSync: (path, content) => {
      files.set(path, content);
    },
    mkdirSync: () => {},
    renameSync: (oldPath, newPath) => {
      const content = files.get(oldPath);
      if (content === undefined) throw new Error(`ENOENT: ${oldPath}`);
      files.set(newPath, content);
      files.delete(oldPath);
    },
    unlinkSync: (path) => {
      files.delete(path);
    },
  };
}

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function fakeIpcMain() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    handle: (channel: string, handler: Handler) => {
      handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel);
    },
  };
}

const EVENT = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;

const OWN_ENTRY = { own: true };
const FOREIGN_ENTRY = { own: false };

interface CliOverrides {
  classifications?: Partial<
    Record<McpWiringEditorId, ReturnType<IntegrationsCliSurface['classifyExistingMcpEntry']>>
  >;
  writeAction?: 'written' | 'overwritten' | 'failed' | 'declined' | 'skipped-missing';
  writeError?: string;
  removeKind?: 'removed' | 'not-present' | 'left-foreign' | 'declined';
  detected?: McpWiringEditorId[];
}

function makeCli(overrides: CliOverrides = {}): IntegrationsCliSurface & {
  writes: McpWiringEditorId[][];
  removals: McpWiringEditorId[];
} {
  const writes: McpWiringEditorId[][] = [];
  const removals: McpWiringEditorId[] = [];
  return {
    writes,
    removals,
    allEditorIds: ['claude', 'cursor'] as McpWiringEditorId[],
    editorLabel: (id) => (id === 'claude' ? 'Claude' : 'Cursor'),
    classifyExistingMcpEntry: (id) =>
      overrides.classifications?.[id] ?? { kind: 'no-entry' as const },
    isOwnEntry: (entry) => entry === OWN_ENTRY,
    editorConfigPath: (id) => `~/.${id}.json`,
    editorEntryLocator: () => 'mcpServers.openknowledge',
    writeUserMcpConfigs: async (opts) => {
      writes.push([...opts.editors]);
      return opts.editors.map((editorId) => ({
        editorId,
        action: overrides.writeAction ?? ('written' as const),
        error: overrides.writeError,
      }));
    },
    removeUserMcpEntry: (id) => {
      removals.push(id);
      return { kind: overrides.removeKind ?? 'removed' };
    },
  };
}

function makePath(installed = false): IntegrationsPathSurface & { calls: string[] } {
  const calls: string[] = [];
  let isInstalled = installed;
  return {
    calls,
    computeStatus: () => ({
      shellDetected: true,
      rcFilesToTouch: ['~/.zshrc'],
      state: isInstalled ? ('installed' as const) : ('not-installed' as const),
    }),
    install: async () => {
      calls.push('install');
      isInstalled = true;
      return { ok: true };
    },
    uninstall: async () => {
      calls.push('uninstall');
      isInstalled = false;
      return { ok: true };
    },
  };
}

function makeSkills(
  installedIds: string[] = [],
): IntegrationsSkillsSurface & { calls: Array<[string, boolean]> } {
  const calls: Array<[string, boolean]> = [];
  const installed = new Set(installedIds);
  return {
    calls,
    computeStatuses: () => [
      {
        id: 'discovery',
        name: 'open-knowledge-discovery',
        description: 'Recognize OpenKnowledge brains.',
        installed: installed.has('discovery'),
        paths: ['~/.agents/skills/open-knowledge-discovery'],
        sourceDir: '/bundles/open-knowledge-discovery',
        resolvedHosts: [{ editor: 'claude', skillsRoot: '.claude/skills', custom: false }],
      },
      {
        id: 'write-skill',
        name: 'openknowledge-write-skill',
        description: 'Author new Agent Skills.',
        installed: installed.has('write-skill'),
        paths: ['~/.agents/skills/openknowledge-write-skill'],
        sourceDir: '/bundles/openknowledge-write-skill',
        resolvedHosts: [{ editor: 'claude', skillsRoot: '.claude/skills', custom: false }],
      },
    ],
    setEnabled: async (bundleId, enabled) => {
      calls.push([bundleId, enabled]);
      if (enabled) installed.add(bundleId);
      else installed.delete(bundleId);
      return { ok: true };
    },
  };
}

function setup(overrides: Partial<RegisterIntegrationsSettingsOpts> = {}) {
  const ipcMain = fakeIpcMain();
  const cli = makeCli();
  const path = makePath();
  const skills = makeSkills();
  const fs = memFs();
  const handle = registerIntegrationsSettings({
    home: HOME,
    available: true,
    ipcMain,
    cli,
    path,
    skills,
    fs,
    probeEditorPresence: async () => ({ cliOnPath: { claude: true }, schemeHandler: {} }),
    now: () => new Date('2026-07-07T00:00:00.000Z'),
    logger: { warn: () => {}, error: () => {}, event: () => {} },
    ...overrides,
  });
  const dispatch = ipcMain.handlers.get('ok:integrations:dispatch');
  if (!dispatch) throw new Error('dispatch handler not registered');
  const status = () => dispatch(EVENT, { kind: 'status' }) as Promise<IntegrationsStatus>;
  const set = (request: IntegrationsSetRequest) =>
    dispatch(EVENT, { kind: 'set', ...request }) as Promise<IntegrationsSetResult>;
  const applyBatch = (intents: AgentIntegrationsApplyRequest['intents']) =>
    dispatch(EVENT, { kind: 'apply-batch', intents }) as Promise<AgentIntegrationsApplyResult>;
  return {
    ipcMain,
    cli,
    path,
    skills,
    fs,
    handle,
    status,
    set,
    applyBatch,
  };
}

describe('classifyEditorState', () => {
  const isOwn = (entry: unknown) => entry === OWN_ENTRY;

  test('maps every classification kind to its row state', () => {
    expect(classifyEditorState({ kind: 'absent' }, isOwn)).toBe('not-installed');
    expect(classifyEditorState({ kind: 'no-entry' }, isOwn)).toBe('not-installed');
    expect(classifyEditorState({ kind: 'decline' }, isOwn)).toBe('unmanageable');
    expect(classifyEditorState({ kind: 'present', entry: OWN_ENTRY }, isOwn)).toBe('installed');
    expect(classifyEditorState({ kind: 'present', entry: FOREIGN_ENTRY }, isOwn)).toBe('foreign');
  });
});

describe('testPinnedSchemeHandlers', () => {
  const smoke = { OK_DESKTOP_E2E_SMOKE: '1' };

  test('an empty pin under smoke reports every scheme handler absent', () => {
    expect(testPinnedSchemeHandlers({ ...smoke, OK_DESKTOP_TEST_SCHEME_HANDLERS: '' })).toEqual(
      new Set(),
    );
  });

  test('a pin lists the schemes reported present', () => {
    expect(
      testPinnedSchemeHandlers({ ...smoke, OK_DESKTOP_TEST_SCHEME_HANDLERS: ' codex, cursor ,' }),
    ).toEqual(new Set(['codex', 'cursor']));
  });

  test('an unset pin, or one outside smoke, leaves the real probe in charge', () => {
    expect(testPinnedSchemeHandlers(smoke)).toBeNull();
    expect(testPinnedSchemeHandlers({ OK_DESKTOP_TEST_SCHEME_HANDLERS: '' })).toBeNull();
  });
});

describe('detectedEditorsFromProbes', () => {
  const none = { cliOnPath: {}, schemeHandler: {} };

  test('a CLI on PATH detects its editor', () => {
    const got = detectedEditorsFromProbes({ ...none, cliOnPath: { codex: true, pi: true } });
    expect([...got].sort()).toEqual(['codex', 'pi']);
  });

  test('the Claude desktop scheme detects both Claude rows', () => {
    const got = detectedEditorsFromProbes({ ...none, schemeHandler: { 'claude-code': true } });
    expect([...got].sort()).toEqual(['claude', 'claude-desktop']);
  });

  test('a false probe is not presence, and neither is a missing key', () => {
    expect([...detectedEditorsFromProbes(none)]).toEqual([]);
    expect([
      ...detectedEditorsFromProbes({
        cliOnPath: { claude: false, codex: false },
        schemeHandler: { 'claude-code': false },
      }),
    ]).toEqual([]);
  });

  test('the LM Studio scheme detects it; a CLI claim still does not', () => {
    expect([
      ...detectedEditorsFromProbes({ ...none, schemeHandler: { 'lm-studio': true } }),
    ]).toEqual(['lm-studio']);

    expect([
      ...detectedEditorsFromProbes({
        cliOnPath: { 'lm-studio': true } as Record<string, boolean>,
        schemeHandler: {},
      }),
    ]).toEqual([]);
  });

  test('a config directory cannot manufacture detection', () => {
    const got = detectedEditorsFromProbes({
      cliOnPath: { copilot: false },
      schemeHandler: {},
    });
    expect(got.has('copilot' as McpWiringEditorId)).toBe(false);
  });
});

describe('ok:integrations:dispatch — status', () => {
  test('returns per-editor state, detection, PATH and skill rows', async () => {
    const { status } = setup({
      cli: makeCli({
        classifications: { claude: { kind: 'present', entry: OWN_ENTRY } },
      }),
      skills: makeSkills(['discovery']),
    });
    const snapshot = await status();
    expect(snapshot.available).toBe(true);
    expect(snapshot.editors).toEqual([
      {
        id: 'claude',
        label: 'Claude',
        detected: true,
        state: 'installed',
        configPath: '~/.claude.json',
        entryLocator: 'mcpServers.openknowledge',
      },
      {
        id: 'cursor',
        label: 'Cursor',
        detected: false,
        state: 'not-installed',
        configPath: '~/.cursor.json',
        entryLocator: 'mcpServers.openknowledge',
      },
    ]);
    expect(snapshot.path).toEqual({
      shellDetected: true,
      rcFilesToTouch: ['~/.zshrc'],
      state: 'not-installed',
    });
    expect(snapshot.skills).toEqual([
      {
        id: 'discovery',
        name: 'open-knowledge-discovery',
        description: 'Recognize OpenKnowledge brains.',
        installed: true,
        paths: ['~/.agents/skills/open-knowledge-discovery'],
        sourceDir: '/bundles/open-knowledge-discovery',
        resolvedHosts: [{ editor: 'claude', skillsRoot: '.claude/skills', custom: false }],
      },
      {
        id: 'write-skill',
        name: 'openknowledge-write-skill',
        description: 'Author new Agent Skills.',
        installed: false,
        paths: ['~/.agents/skills/openknowledge-write-skill'],
        sourceDir: '/bundles/openknowledge-write-skill',
        resolvedHosts: [{ editor: 'claude', skillsRoot: '.claude/skills', custom: false }],
      },
    ]);
  });

  test('a throwing per-editor classify degrades that row to unmanageable, not the whole section', async () => {
    const cli = makeCli();
    cli.classifyExistingMcpEntry = (id) => {
      if (id === 'claude') throw new Error('EACCES');
      return { kind: 'no-entry' };
    };
    const { status } = setup({ cli });
    const snapshot = await status();
    expect(snapshot.editors[0]?.state).toBe('unmanageable');
    expect(snapshot.editors[1]?.state).toBe('not-installed');
  });

  test('throwing path/skill surfaces degrade to hidden rows', async () => {
    const path = makePath();
    path.computeStatus = () => {
      throw new Error('boom');
    };
    const skills = makeSkills();
    skills.computeStatuses = () => {
      throw new Error('boom');
    };
    const { status } = setup({ path, skills });
    const snapshot = await status();
    expect(snapshot.path).toEqual({
      shellDetected: false,
      rcFilesToTouch: [],
      state: 'not-installed',
    });
    expect(snapshot.skills).toEqual([]);
  });

  test('a throwing presence probe degrades to undetected, not to a dead section', async () => {
    const { status } = setup({
      probeEditorPresence: async () => {
        throw new Error('spawn failed');
      },
    });
    const snapshot = await status();
    expect(snapshot.detectedEditorIds).toEqual([]);
    expect(snapshot.editors.every((e) => e.detected === false)).toBe(true);
    expect(snapshot.editors.length).toBeGreaterThan(0);
    expect(snapshot.editors.map((e) => e.state)).not.toContain(undefined);
    expect(snapshot.path.state).toBe('not-installed');
    expect(snapshot.available).toBe(true);
  });

  test('one status pass probes presence exactly once', async () => {
    let probeCalls = 0;
    const { status } = setup({
      probeEditorPresence: async () => {
        probeCalls += 1;
        return { cliOnPath: { claude: true }, schemeHandler: {} };
      },
    });
    const snapshot = await status();
    expect(probeCalls).toBe(1);
    expect(snapshot.detectedEditorIds).toContain('claude');
    expect(snapshot.editors.find((e) => e.id === 'claude')?.detected).toBe(true);
  });
});

describe('ok:integrations:dispatch — set editor', () => {
  beforeEach(() => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('enable writes the one editor and returns ok with a fresh snapshot', async () => {
    const cli = makeCli();
    const { set } = setup({ cli });
    const result = await set({ component: { kind: 'editor', id: 'claude' }, enabled: true });
    expect(result.ok).toBe(true);
    expect(cli.writes).toEqual([['claude']]);
  });

  test('disable removes the entry; a foreign entry is refused with the config untouched', async () => {
    const cli = makeCli({ removeKind: 'left-foreign' });
    const { set } = setup({ cli });
    const result = await set({ component: { kind: 'editor', id: 'claude' }, enabled: false });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("isn't one OpenKnowledge wrote");
    expect(cli.removals).toEqual(['claude']);
  });

  test("a foreign-entry refusal names the running channel's own entry", async () => {
    const { set } = setup({ cli: makeCli({ removeKind: 'left-foreign' }) });
    const disable = { component: { kind: 'editor', id: 'claude' }, enabled: false } as const;
    const stable = await set(disable);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    try {
      const beta = await set(disable);
      expect(stable.ok ? null : stable.error).toBe(
        "The openknowledge entry in Claude isn't one OpenKnowledge wrote — it was left unchanged. Remove it manually if you no longer want it.",
      );
      expect(beta.ok ? null : beta.error).toBe(
        "The openknowledge-beta entry in Claude isn't one OpenKnowledge wrote — it was left unchanged. Remove it manually if you no longer want it.",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('a declined write surfaces the left-unchanged error', async () => {
    const { set } = setup({ cli: makeCli({ writeAction: 'declined' }) });
    const result = await set({ component: { kind: 'editor', id: 'cursor' }, enabled: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Couldn't safely edit Cursor's config");
  });

  test('an undetected self-probing editor says the tool is missing, not that OK failed', async () => {
    const { set } = setup({ cli: makeCli({ writeAction: 'skipped-missing' }) });
    const result = await set({ component: { kind: 'editor', id: 'cursor' }, enabled: true });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Cursor wasn't found on this machine");
      expect(result.error).not.toContain("Couldn't add OpenKnowledge");
      expect(result.error).not.toContain('()');
    }
  });

  test('a dev build says why it adds nothing to user-level editor config', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'dev');
    try {
      const cli = {
        ...makeCli(),
        writeUserMcpConfigs: (opts: { editors: McpWiringEditorId[]; home?: string }) =>
          writeUserMcpConfigs(opts),
      };
      const { set } = setup({ cli });
      const result = await set({ component: { kind: 'editor', id: 'claude' }, enabled: true });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe(
          "Couldn't add OpenKnowledge to Claude (A dev build registers no OpenKnowledge MCP entry in user-level editor config. To use this checkout, point your AI tool at `node <checkout>/packages/cli/dist/cli.mjs mcp` with OPENKNOWLEDGE_CHANNEL=dev in its environment, or set OPENKNOWLEDGE_CHANNEL=stable).",
        );
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('a failed write surfaces its error', async () => {
    const { set } = setup({ cli: makeCli({ writeAction: 'failed', writeError: 'EROFS' }) });
    const result = await set({ component: { kind: 'editor', id: 'claude' }, enabled: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('EROFS');
  });

  test('unknown editor id is refused', async () => {
    const { set } = setup();
    const result = await set({
      component: { kind: 'editor', id: 'not-an-editor' as McpWiringEditorId },
      enabled: true,
    });
    expect(result.ok).toBe(false);
  });

  test('an existing marker is refreshed to the installed set; an absent marker is never created', async () => {
    const priorMarker: McpStatusMarker = {
      configured: true,
      configuredAt: '2026-01-01T00:00:00.000Z',
      editors: ['claude'],
    };
    const markerFs = memFs({ [MARKER_PATH]: JSON.stringify(priorMarker) });
    const withMarker = setup({
      fs: markerFs,
      cli: makeCli({
        classifications: {
          claude: { kind: 'present', entry: OWN_ENTRY },
          cursor: { kind: 'present', entry: OWN_ENTRY },
        },
      }),
    });
    await withMarker.set({ component: { kind: 'editor', id: 'cursor' }, enabled: true });
    const marker = JSON.parse(markerFs.files.get(MARKER_PATH) ?? 'null');
    expect(marker.configured).toBe(true);
    expect(marker.editors).toEqual(['claude', 'cursor']);
    expect(marker.configuredAt).toBe('2026-01-01T00:00:00.000Z');

    const withoutMarker = setup();
    await withoutMarker.set({ component: { kind: 'editor', id: 'claude' }, enabled: true });
    expect(withoutMarker.fs.files.has(MARKER_PATH)).toBe(false);
  });

  test('the last disconnect clears connected status and an unreadable editor preserves its record', async () => {
    const prior = {
      configured: true,
      configuredAt: '2026-01-01T00:00:00.000Z',
      editors: ['claude', 'cursor'],
      firstRunVersion: 2,
    };
    const fs = memFs({ [MARKER_PATH]: JSON.stringify(prior) });
    const first = setup({ fs, cli: makeCli({ classifications: { cursor: { kind: 'decline' } } }) });
    expect(
      (await first.set({ component: { kind: 'editor', id: 'claude' }, enabled: false })).ok,
    ).toBe(true);
    expect(JSON.parse(fs.files.get(MARKER_PATH) ?? 'null')).toMatchObject({
      configured: true,
      editors: ['cursor'],
    });
    const last = setup({ fs, cli: makeCli() });
    expect(
      (await last.set({ component: { kind: 'editor', id: 'cursor' }, enabled: false })).ok,
    ).toBe(true);
    expect(JSON.parse(fs.files.get(MARKER_PATH) ?? 'null')).toMatchObject({
      configured: false,
      firstRunVersion: 2,
    });
  });

  test('refreshing the marker keeps which first run it answered', async () => {
    const priorMarker: McpStatusMarker = {
      configured: false,
      skippedAt: '2026-10-16T00:00:00.000Z',
      firstRunVersion: 2,
    };
    const markerFs = memFs({ [MARKER_PATH]: JSON.stringify(priorMarker) });
    const { set } = setup({
      fs: markerFs,
      cli: makeCli({ classifications: { cursor: { kind: 'present', entry: OWN_ENTRY } } }),
    });

    await set({ component: { kind: 'editor', id: 'cursor' }, enabled: true });

    const marker = JSON.parse(markerFs.files.get(MARKER_PATH) ?? 'null');
    expect(marker.editors).toEqual(['cursor']);
    expect(marker.firstRunVersion).toBe(priorMarker.firstRunVersion);
  });
});

describe('ok:integrations:dispatch — set path / skill', () => {
  test('path toggles route to install/uninstall and the snapshot reflects the new state', async () => {
    const path = makePath(false);
    const { set } = setup({ path });
    const enabled = await set({ component: { kind: 'path' }, enabled: true });
    expect(enabled.ok).toBe(true);
    expect(enabled.status.path.state).toBe('installed');
    const disabled = await set({ component: { kind: 'path' }, enabled: false });
    expect(disabled.ok).toBe(true);
    expect(disabled.status.path.state).toBe('not-installed');
    expect(path.calls).toEqual(['install', 'uninstall']);
  });

  test('skill toggles route with the enabled flag; unknown ids are refused', async () => {
    const skills = makeSkills(['discovery']);
    const { set } = setup({ skills });
    const off = await set({ component: { kind: 'skill', id: 'discovery' }, enabled: false });
    expect(off.ok).toBe(true);
    expect(off.status.skills.find((s) => s.id === 'discovery')?.installed).toBe(false);
    expect(skills.calls).toEqual([['discovery', false]]);

    const unknown = await set({ component: { kind: 'skill', id: 'nope' }, enabled: true });
    expect(unknown.ok).toBe(false);
  });
});

describe('ok:integrations:dispatch — gates and serialization', () => {
  test('available: false refuses mutations but still reports status', async () => {
    const cli = makeCli();
    const { set, status } = setup({ available: false, cli });
    const snapshot = await status();
    expect(snapshot.available).toBe(false);
    const result = await set({ component: { kind: 'editor', id: 'claude' }, enabled: true });
    expect(result.ok).toBe(false);
    expect(cli.writes).toEqual([]);
  });

  test('concurrent mutations serialize in arrival order', async () => {
    const order: string[] = [];
    const path = makePath();
    let releaseFirst: () => void = () => {};
    path.install = async () => {
      order.push('install-start');
      const { promise, resolve } = Promise.withResolvers<void>();
      releaseFirst = resolve;
      await promise;
      order.push('install-end');
      return { ok: true };
    };
    path.uninstall = async () => {
      order.push('uninstall');
      return { ok: true };
    };
    const { set } = setup({ path });
    const first = set({ component: { kind: 'path' }, enabled: true });
    const second = set({ component: { kind: 'path' }, enabled: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['install-start', 'install-end', 'uninstall']);
  });

  test('a failed mutation still leaves the chain usable for the next one', async () => {
    const path = makePath();
    path.install = async () => {
      throw new Error('boom');
    };
    const { set } = setup({ path });
    const failed = await set({ component: { kind: 'path' }, enabled: true });
    expect(failed.ok).toBe(false);
    const next = await set({ component: { kind: 'path' }, enabled: false });
    expect(next.ok).toBe(true);
  });

  test('a batch and a single toggle queue on one chain, never interleaved', async () => {
    const order: string[] = [];
    const path = makePath();
    let releaseInstall: () => void = () => {};
    path.install = async () => {
      order.push('toggle-start');
      const { promise, resolve } = Promise.withResolvers<void>();
      releaseInstall = resolve;
      await promise;
      order.push('toggle-end');
      return { ok: true };
    };
    const { set, applyBatch } = setup({
      path,
      applyBatch: async () => {
        order.push('batch');
        return {
          ok: true,
          report: { actions: [], conflicts: [], withheld: [] },
          snapshot: { probes: EMPTY_PROBE_SNAPSHOT, detection: EMPTY_DETECTION_SNAPSHOT },
        };
      },
    });

    const toggle = set({ component: { kind: 'path' }, enabled: true });
    const batch = applyBatch([]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseInstall();
    await Promise.all([toggle, batch]);

    expect(order).toEqual(['toggle-start', 'toggle-end', 'batch']);
  });

  test('a build with no batch writer wired refuses rather than crashing', async () => {
    const { applyBatch } = setup();
    const result = await applyBatch([{ satisfierId: 'claude/mcp/user/config-entry' }]);
    expect(result.ok).toBe(false);
    expect(result.report.actions).toEqual([]);
  });

  test('destroy removes the handler; a second destroy is a no-op', () => {
    const { ipcMain, handle } = setup();
    expect(ipcMain.handlers.has('ok:integrations:dispatch')).toBe(true);
    handle.destroy();
    expect(ipcMain.handlers.has('ok:integrations:dispatch')).toBe(false);
    handle.destroy();
  });
});
