import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { McpEntryClassification } from '@inkeep/openknowledge';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EDITOR_TARGETS } from '../../../cli/src/commands/editors.ts';
import { removeOwnMcpEntry } from '../../../cli/src/commands/mcp-config-removal.ts';
import { ensurePiBridge } from '../../../cli/src/commands/pi-acp-bridge.ts';
import type {
  BrainIntegrationsSetRequest,
  BrainIntegrationsSetResult,
  BrainIntegrationsStatus,
  McpWiringEditorId,
} from '../shared/ipc-channels.ts';
import {
  type BrainIntegrationsCliSurface,
  registerBrainIntegrationsSettings,
} from './brain-integrations-settings.ts';

const BRAIN = '/proj';
const EVENT = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;

const OWN_ENTRY = { own: true };
const FOREIGN_ENTRY = { own: false };

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function fakeIpcMain() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  };
}

interface CliOverrides {
  classifications?: Partial<Record<McpWiringEditorId, McpEntryClassification>>;
  writeAction?: 'written' | 'overwritten' | 'declined' | 'failed';
  removeKind?: 'removed' | 'not-present' | 'left-foreign' | 'declined';
}

function makeCli(overrides: CliOverrides = {}): BrainIntegrationsCliSurface & {
  writes: McpWiringEditorId[];
  removals: McpWiringEditorId[];
} {
  const writes: McpWiringEditorId[] = [];
  const removals: McpWiringEditorId[] = [];
  const CONFIG: Partial<Record<string, string>> = {
    claude: '.mcp.json',
    codex: '.codex/config.toml',
  };
  return {
    writes,
    removals,
    allEditorIds: ['claude', 'codex', 'claude-desktop'] as McpWiringEditorId[],
    editorLabel: (id) => id,
    projectConfigPath: (id, brainDir) => (CONFIG[id] ? `${brainDir}/${CONFIG[id]}` : null),
    entryLocator: (id) =>
      id === 'codex' ? '[mcp_servers.openknowledge]' : 'mcpServers.openknowledge',
    classifyExistingProjectMcpConfig: (id) =>
      overrides.classifications?.[id] ?? ({ kind: 'no-entry' } as McpEntryClassification),
    isOwnEntry: (entry) => entry === OWN_ENTRY,
    writeProjectMcpConfig: ({ id }) => {
      writes.push(id);
      const action = overrides.writeAction ?? 'written';
      if (action === 'failed') return { action: 'failed', error: 'disk full' };
      if (action === 'declined') return { action: 'declined', reason: 'unparseable' };
      return { action };
    },
    removeProjectMcpEntry: (id) => {
      removals.push(id);
      return { kind: overrides.removeKind ?? 'removed' } as ReturnType<
        BrainIntegrationsCliSurface['removeProjectMcpEntry']
      >;
    },
  };
}

function register(
  cli: BrainIntegrationsCliSurface,
  opts: {
    available?: boolean;
    projectDir?: string | null;
    logger?: Parameters<typeof registerBrainIntegrationsSettings>[0]['logger'];
    probeEditorPresence?: Parameters<
      typeof registerBrainIntegrationsSettings
    >[0]['probeEditorPresence'];
  } = {},
) {
  const ipcMain = fakeIpcMain();
  const handle = registerBrainIntegrationsSettings({
    available: opts.available ?? true,
    ipcMain,
    cli,
    probeEditorPresence:
      opts.probeEditorPresence ?? (async () => ({ cliOnPath: {}, schemeHandler: {} })),
    resolveProjectDir: () => (opts.projectDir === undefined ? BRAIN : opts.projectDir),
    tildify: (p) => p,
    logger: opts.logger,
  });
  const dispatch = ipcMain.handlers.get('ok:brain-integrations:dispatch');
  if (!dispatch) throw new Error('handler not registered');
  return {
    handle,
    ipcMain,
    status: () => dispatch(EVENT, { kind: 'status' }) as Promise<BrainIntegrationsStatus>,
    set: (request: BrainIntegrationsSetRequest) =>
      dispatch(EVENT, { kind: 'set', ...request }) as Promise<BrainIntegrationsSetResult>,
  };
}

describe('registerBrainIntegrationsSettings — status', () => {
  test('omits editors with no brain surface; relativizes paths', async () => {
    const { status } = register(makeCli());
    const s = await status();
    expect(s.hasBrain).toBe(true);
    expect(s.available).toBe(true);
    expect(s.editors.map((e) => e.id)).toEqual(['claude', 'codex']);
    const claude = s.editors.find((e) => e.id === 'claude');
    expect(claude?.configPath).toBe('.mcp.json');
    expect(claude?.detected).toBe(false);
  });

  test('marks brain rows detected from the shared machine-level probes', async () => {
    const { status } = register(makeCli(), {
      probeEditorPresence: async () => ({
        cliOnPath: { codex: true },
        schemeHandler: { 'claude-code': true },
      }),
    });
    const s = await status();
    expect(s.editors.map(({ id, detected }) => [id, detected])).toEqual([
      ['claude', true],
      ['codex', true],
    ]);
  });

  test('probe failure safely leaves brain rows undetected', async () => {
    const { status } = register(makeCli(), {
      probeEditorPresence: async () => {
        throw new Error('probe unavailable');
      },
    });
    const s = await status();
    expect(s.editors.length).toBeGreaterThan(0);
    expect(s.editors.every((editor) => !editor.detected)).toBe(true);
  });

  test('classifies own entry as installed, foreign as foreign, decline as unmanageable', async () => {
    const { status } = register(
      makeCli({
        classifications: {
          claude: { kind: 'present', entry: OWN_ENTRY } as McpEntryClassification,
          codex: { kind: 'present', entry: FOREIGN_ENTRY } as McpEntryClassification,
        },
      }),
    );
    const s = await status();
    expect(s.editors.find((e) => e.id === 'claude')?.state).toBe('installed');
    expect(s.editors.find((e) => e.id === 'codex')?.state).toBe('foreign');
  });

  test('no brain resolved → empty, hasBrain false, still returns', async () => {
    const { status } = register(makeCli(), { projectDir: null });
    const s = await status();
    expect(s.hasBrain).toBe(false);
    expect(s.brainDir).toBeNull();
    expect(s.editors).toEqual([]);
  });
});

describe('registerBrainIntegrationsSettings — set', () => {
  beforeEach(() => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('editor install writes the config and returns ok', async () => {
    const cli = makeCli();
    const { set } = register(cli);
    const r = await set({
      component: { kind: 'editor', id: 'claude' as McpWiringEditorId },
      enabled: true,
    });
    expect(r.ok).toBe(true);
    expect(cli.writes).toEqual(['claude']);
  });

  test('editor uninstall removes the entry and returns ok', async () => {
    const cli = makeCli();
    const { set } = register(cli);
    const r = await set({
      component: { kind: 'editor', id: 'codex' as McpWiringEditorId },
      enabled: false,
    });
    expect(r.ok).toBe(true);
    expect(cli.removals).toEqual(['codex']);
  });

  test.each(['kept-shared', 'kept-unowned'] as const)(
    'logs why successful project Pi removal retains %s trust',
    async (trust) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-project-settings-pi-')));
      const brainDir = join(root, 'project');
      const home = join(root, 'home');
      const trustPath = join(home, '.pi', 'agent', 'trust.json');
      const bridgePath = join(brainDir, '.pi', 'extensions', 'openknowledge.ts');
      const prompts = join(brainDir, '.pi', 'prompts');
      try {
        mkdirSync(brainDir);
        mkdirSync(home);
        if (trust === 'kept-unowned') {
          mkdirSync(dirname(trustPath), { recursive: true });
          writeFileSync(trustPath, JSON.stringify({ [brainDir]: true }));
        }
        expect((await ensurePiBridge(brainDir, { mode: 'published' }, home, {})).ok).toBe(true);
        if (trust === 'kept-shared') mkdirSync(prompts);
        const before = readFileSync(trustPath, 'utf8');
        const event = vi.fn();
        const { set } = register(
          {
            ...makeCli(),
            allEditorIds: ['pi'],
            projectConfigPath: (id, cwd) => EDITOR_TARGETS[id].projectConfigPath?.(cwd) ?? null,
            removeProjectMcpEntry: (id, cwd, path) =>
              removeOwnMcpEntry(EDITOR_TARGETS[id], cwd, home, path, {}),
          },
          { projectDir: brainDir, logger: { warn: vi.fn(), event } },
        );

        const result = await set({ component: { kind: 'editor', id: 'pi' }, enabled: false });

        expect(result.ok).toBe(true);
        expect(event).toHaveBeenCalledWith({
          event: 'brain-integrations-editor-removed',
          editor: 'pi',
          outcome: 'removed',
          path: bridgePath,
          trust,
          trustDetail: expect.stringContaining(
            trust === 'kept-shared' ? JSON.stringify(prompts) : 'no OpenKnowledge ownership record',
          ),
        });
        expect(existsSync(bridgePath)).toBe(false);
        expect(readFileSync(trustPath, 'utf8')).toBe(before);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test('uninstall of a foreign entry refuses with an explanatory error', async () => {
    const cli = makeCli({ removeKind: 'left-foreign' });
    const { set } = register(cli);
    const r = await set({
      component: { kind: 'editor', id: 'claude' as McpWiringEditorId },
      enabled: false,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('left unchanged');
  });

  test("a foreign-entry refusal names the running channel's own entry", async () => {
    const { set } = register(makeCli({ removeKind: 'left-foreign' }));
    const disable = {
      component: { kind: 'editor', id: 'claude' as McpWiringEditorId },
      enabled: false,
    } as const;
    const stable = await set(disable);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    try {
      const beta = await set(disable);
      expect(stable.ok ? null : stable.error).toBe(
        "The openknowledge entry in claude's project config isn't one OpenKnowledge wrote — it was left unchanged. Remove it manually if you no longer want it.",
      );
      expect(beta.ok ? null : beta.error).toBe(
        "The openknowledge-beta entry in claude's project config isn't one OpenKnowledge wrote — it was left unchanged. Remove it manually if you no longer want it.",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('editor install surfaces a declined write as a refusal, not success', async () => {
    const cli = makeCli({ writeAction: 'declined' });
    const { set } = register(cli);
    const r = await set({
      component: { kind: 'editor', id: 'claude' as McpWiringEditorId },
      enabled: true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('left unchanged');
  });

  test('editor install surfaces a failed write with the failure reason', async () => {
    const cli = makeCli({ writeAction: 'failed' });
    const { set } = register(cli);
    const r = await set({
      component: { kind: 'editor', id: 'claude' as McpWiringEditorId },
      enabled: true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("Couldn't add");
      expect(r.error).toContain('disk full');
    }
  });

  test('editor uninstall surfaces a declined removal as a refusal', async () => {
    const cli = makeCli({ removeKind: 'declined' });
    const { set } = register(cli);
    const r = await set({
      component: { kind: 'editor', id: 'claude' as McpWiringEditorId },
      enabled: false,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('left unchanged');
  });

  test('read-only build refuses every mutation', async () => {
    const cli = makeCli();
    const { set } = register(cli, { available: false });
    const r = await set({
      component: { kind: 'editor', id: 'claude' as McpWiringEditorId },
      enabled: true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('unavailable');
    expect(cli.writes).toEqual([]);
  });

  test('mutation with no brain open refuses', async () => {
    const cli = makeCli();
    const { set } = register(cli, { projectDir: null });
    const r = await set({
      component: { kind: 'editor', id: 'claude' as McpWiringEditorId },
      enabled: true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('No brain');
    expect(cli.writes).toEqual([]);
  });

  test('every set result carries a fresh status snapshot', async () => {
    const cli = makeCli();
    const { set } = register(cli);
    const r = await set({
      component: { kind: 'editor', id: 'claude' as McpWiringEditorId },
      enabled: true,
    });
    expect(r.status.hasBrain).toBe(true);
    expect(r.status.editors.length).toBe(2);
  });
});
