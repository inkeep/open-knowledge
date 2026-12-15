import { AGENT_ASKS_USER } from '@inkeep/openknowledge-core/brain-discovery';
import type { StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import { type PlaceRef, PlaceRefSchema } from '@inkeep/openknowledge-core/names';
import { menuFolderSync, menuView } from '@inkeep/openknowledge-core/server';
import { CommanderError } from 'commander';
import { expect, test } from 'vitest';
import { cloudBackgroundCommands, type HostControl } from './host.ts';
import { brainInventory } from './host-control.ts';
import { leftoversText } from './host-ps.ts';
import { cloudPsJson, menuViewSchema, type PsView, renderCloudPs } from './ps.ts';

const NOW = Date.parse('2026-10-14T17:21:00Z');

const view: PsView = {
  mcp: { state: 'ready', localUrl: 'http://127.0.0.1:24819', agents: 1 },
  summary: '',
  reach: 'online',
  local: [
    {
      id: 'l1',
      name: 'harbor',
      detail: '~/.openknowledge/projects/harbor',
      status: 'In use',
      tone: 'active',
      serving: 'running',
    },
    {
      id: 'l2',
      name: 'cobalt',
      detail: '~/.openknowledge/projects/cobalt',
      status: 'Ready',
      tone: 'muted',
      serving: 'idle',
    },
  ],
  cloud: [
    {
      id: 'c1',
      name: 'mcp-design',
      detail: 'Folder ~/Documents/OpenKnowledge/mcp-design',
      status: 'Sign in to continue',
      tone: 'warning',
      sync: { phase: 'paused', pending: 0, lastSyncedAt: null, pauseReason: 'signed-out' },
      bound: true,
    },
    {
      id: 'c2',
      name: 'standups',
      detail: 'Not on this Mac',
      status: 'Cloud only',
      tone: 'muted',
      sync: null,
      bound: false,
    },
  ],
  agents: [
    {
      name: 'Claude Code',
      seen: 'active now',
      folder: '~/inkeep/agents-private',
      pid: 28503,
      inApp: false,
    },
  ],
};

const running = {
  version: '0.86.12',
  pid: 22642,
  url: 'http://127.0.0.1:24819',
  directUrls: 'enabled' as const,
  startedAt: '2026-10-14T16:50:00Z',
  view,
  servers: [{ name: 'harbor', pid: 27036, port: '56802' }],
  holds: [],
  icon: null,
  startAtLogin: null,
  lifetime: { state: 'serving' as const, waitEndsInMs: 0 },
};

test('ps lists the background process, flags a paused folder, and shows only the local brains that run', () => {
  const text = renderCloudPs(running, 'openknowledge', NOW);
  expect(text).toContain('Background process   running · 0.86.12 · pid 22642 · up 31 min');
  expect(text).toContain('MCP server   ready at http://127.0.0.1:24819 · 1 active agent');
  expect(text).toContain('1 synced folder needs attention.');
  expect(text).toMatch(
    /mcp-design {3}Folder ~\/Documents\/OpenKnowledge\/mcp-design {3}Sign in to continue/,
  );
  expect(text).toMatch(/harbor {3}running {3}pid 27036 {3}port 56802/);
  expect(text).not.toContain('cobalt');
  expect(text).not.toContain('In use');
  expect(text).toMatch(/Claude Code {3}~\/inkeep\/agents-private {3}pid 28503 {3}active now/);
  expect(text).toContain('1 Cloud brain runs nothing here');
  expect(text).toContain(
    `Stop every local brain's server OpenKnowledge runs: openknowledge stop all. ${AGENT_ASKS_USER}`,
  );
});

test('ps json carries the same rows with raw sync state', () => {
  expect(cloudPsJson(running)).toMatchObject({
    running: true,
    pid: 22642,
    cloud: 'online',
    folders: [{ name: 'mcp-design', attention: true, sync: { pauseReason: 'signed-out' } }],
    localBrains: [{ name: 'harbor', serving: 'running', pid: 27036, port: '56802' }],
    agents: [{ name: 'Claude Code', pid: 28503 }],
    cloudOnly: 1,
  });
});

function keptRunningBy(text: string): string[] {
  const lines = text.split('\n');
  const heading = lines.indexOf('Kept running by');
  if (heading < 0) throw new Error(`no Kept running by section in:\n${text}`);
  const rest = lines.slice(heading + 1);
  const end = rest.findIndex((line) => !line.startsWith('  '));
  return rest.slice(0, end < 0 ? rest.length : end).map((line) => line.trim());
}

test('ps names what keeps the process running: the app, the icon, each call in progress and each upload still transferring', () => {
  const held = {
    ...running,
    holds: [
      { kind: 'app' as const, count: 1 },
      { kind: 'icon' as const, count: 1 },
      { kind: 'call' as const, count: 2 },
      { kind: 'upload' as const, count: 1 },
    ],
  };
  expect(keptRunningBy(renderCloudPs(held, 'openknowledge', NOW, 'darwin'))).toEqual([
    'the app',
    'the menu bar icon',
    '2 calls in progress',
    'an upload still transferring',
  ]);
  const one = {
    ...running,
    holds: [
      { kind: 'icon' as const, count: 1 },
      { kind: 'call' as const, count: 1 },
      { kind: 'upload' as const, count: 3 },
    ],
  };
  for (const platform of ['linux', 'win32'] as const)
    expect(keptRunningBy(renderCloudPs(one, 'openknowledge', NOW, platform))).toEqual([
      'the tray icon',
      'a call in progress',
      '3 uploads still transferring',
    ]);
  expect(cloudPsJson(held)).toMatchObject({ holds: held.holds });
});

function iconLine(text: string): string | undefined {
  return text.split('\n').find((line) => /^\s*(Menu bar|Tray) icon\s/.test(line));
}

test('ps shows the icon setting as stored and whether its program shows the icon, on each system', () => {
  const at = (icon: { on: boolean; showing: boolean }, platform: NodeJS.Platform) =>
    iconLine(renderCloudPs({ ...running, icon }, 'openknowledge', NOW, platform))
      ?.trim()
      .split(/\s{2,}/);
  expect(at({ on: true, showing: true }, 'darwin')).toEqual(['Menu bar icon', 'on · showing']);
  expect(at({ on: true, showing: false }, 'darwin')).toEqual(['Menu bar icon', 'on · not showing']);
  expect(at({ on: false, showing: false }, 'darwin')).toEqual(['Menu bar icon', 'off']);
  expect(at({ on: false, showing: true }, 'darwin')).toEqual(['Menu bar icon', 'off · showing']);
  for (const platform of ['win32', 'linux'] as const)
    expect(at({ on: true, showing: true }, platform)).toEqual(['Tray icon', 'on · showing']);
  expect(iconLine(renderCloudPs(running, 'openknowledge', NOW, 'darwin'))).toBeUndefined();
  expect(cloudPsJson({ ...running, icon: { on: true, showing: false } })).toMatchObject({
    icon: { on: true, showing: false },
  });
});

function startAtLoginLine(text: string): string[] | undefined {
  return text
    .split('\n')
    .find((line) => /^\s*Start at login\s/.test(line))
    ?.trim()
    .split(/\s{2,}/);
}

test('ps shows Start at login as asked for and as the system reports, named for where the icon lives', () => {
  const at = (
    startAtLogin: { chosen: 'off' | 'background' | 'app'; system: string },
    platform: NodeJS.Platform,
  ) =>
    startAtLoginLine(renderCloudPs({ ...running, startAtLogin }, 'openknowledge', NOW, platform));
  expect(at({ chosen: 'background', system: 'registered' }, 'darwin')).toEqual([
    'Start at login',
    'menu bar only · registered',
  ]);
  expect(at({ chosen: 'background', system: 'registered' }, 'linux')).toEqual([
    'Start at login',
    'system tray only · registered',
  ]);
  expect(at({ chosen: 'app', system: 'needs_approval' }, 'darwin')).toEqual([
    'Start at login',
    'open the app · needs approval in System Settings',
  ]);
  expect(at({ chosen: 'off', system: 'registered' }, 'win32')).toEqual([
    'Start at login',
    'off · registered',
  ]);
  expect(at({ chosen: 'app', system: 'a-state-from-a-newer-host' }, 'linux')).toEqual([
    'Start at login',
    'open the app · system could not be read',
  ]);
  expect(startAtLoginLine(renderCloudPs(running, 'openknowledge', NOW))).toBeUndefined();
  expect(
    cloudPsJson({ ...running, startAtLogin: { chosen: 'app', system: 'needs_approval' } }),
  ).toMatchObject({ startAtLogin: { chosen: 'app', system: 'needs_approval' } });
});

test('with nothing running, ps shows the Start at login value asked for and says the system was not asked', async () => {
  const control = { inventory: async () => 'not-running' as const };
  const asked = async () => 'background' as const;
  const text = await runPs([], control, asked);
  expect(text.code).toBe(0);
  expect(text.out).toContain('is not running');
  expect(startAtLoginLine(text.out)).toEqual([
    'Start at login',
    `${process.platform === 'darwin' ? 'menu bar only' : 'system tray only'} · system not asked`,
  ]);
  const json = JSON.parse((await runPs(['--format', 'json'], control, asked)).out);
  expect(json).toMatchObject({
    running: false,
    startAtLogin: { chosen: 'background', system: null },
  });
  expect(startAtLoginLine((await runPs([], control)).out)).toBeUndefined();
});

test('ps says nothing keeps the process running when nothing holds it, as with a connector left quiet', () => {
  const text = renderCloudPs(running, 'openknowledge', NOW, 'darwin');
  expect(keptRunningBy(text)).toEqual(['nothing right now']);
  expect(cloudPsJson(running)).toMatchObject({ holds: [] });
});

test('ps names the wait after the last call or start beside the holds, and says when it is ending and why', () => {
  const waiting = (waitEndsInMs: number) => ({
    ...running,
    holds: [{ kind: 'call' as const, count: 1 }],
    lifetime: { state: 'serving' as const, waitEndsInMs },
  });
  expect(keptRunningBy(renderCloudPs(waiting(240_000), 'openknowledge', NOW))).toEqual([
    'a call in progress',
    'the wait after its last call or start, 4 min more',
  ]);
  expect(keptRunningBy(renderCloudPs(waiting(30_000), 'openknowledge', NOW))).toEqual([
    'a call in progress',
    'the wait after its last call or start, less than a minute more',
  ]);
  const ending = { ...running, lifetime: { state: 'ending' as const, reason: 'idle' } };
  const text = renderCloudPs(ending, 'openknowledge', NOW);
  expect(text).toContain(
    'Background process   ending · nothing was using it · 0.86.12 · pid 22642 · up 31 min',
  );
  expect(keptRunningBy(text)).toEqual(['nothing right now']);
  expect(cloudPsJson(ending)).toMatchObject({ lifetime: { state: 'ending', reason: 'idle' } });
});

test('ps leaves the MCP server line out while the process is ending, and json still carries its MCP state', () => {
  const ending = {
    ...running,
    holds: [{ kind: 'call' as const, count: 1 }],
    lifetime: { state: 'ending' as const, reason: 'bundle-replaced' },
  };
  const mcpLine = /^ {2}MCP server +ready at /m;
  expect(renderCloudPs(running, 'openknowledge', NOW)).toMatch(mcpLine);
  const text = renderCloudPs(ending, 'openknowledge', NOW);
  expect(text).toContain('Background process   ending · 0.86.12 · pid 22642 · up 31 min');
  expect(text).toMatch(/^ {2}Cloud +signed in · online$/m);
  expect(text).not.toMatch(mcpLine);
  expect(keptRunningBy(text)).toEqual(['a call in progress']);
  expect(cloudPsJson(ending)).toMatchObject({
    mcp: { state: 'ready', localUrl: 'http://127.0.0.1:24819', agents: 1 },
  });
});

test('ps reads a status answer holding a kind it does not know, names that kind by its identifier and keeps the known lines', async () => {
  const holds = [
    { kind: 'app', count: 1 },
    { kind: 'call', count: 2 },
    { kind: 'a-kind-from-a-newer-host', count: 3 },
  ];
  const status = {
    version: running.version,
    pid: running.pid,
    url: running.url,
    host: 'app',
    directUrls: 'enabled',
    agents: 1,
    children: [],
    holds,
    icon: null,
    lifetime: { state: 'serving', waitEndsInMs: 0 },
  };
  const control = {
    inventory: async () => brainInventory(status, view, []),
    ps: async () => processList,
  };
  const listed = await runPs([], control);
  expect(listed.code).toBe(0);
  expect(keptRunningBy(listed.out)).toEqual([
    'the app',
    '2 calls in progress',
    'a-kind-from-a-newer-host (3)',
  ]);
  const json = await runPs(['--format', 'json'], control);
  expect(JSON.parse(json.out).holds).toStrictEqual(holds);
});

test('ps lists everything a background process that does not report the icon runs, and still refuses an icon answer it cannot read', async () => {
  const status = {
    version: running.version,
    pid: running.pid,
    url: running.url,
    host: 'app',
    directUrls: 'enabled',
    agents: 1,
    children: [],
    holds: [{ kind: 'app', count: 1 }],
    lifetime: { state: 'serving', waitEndsInMs: 0 },
  };
  const control = (reply: Record<string, unknown>) => ({
    inventory: async () => brainInventory(reply, view, []),
    ps: async () => processList,
  });

  const listed = await runPs([], control(status));
  expect(listed.code).toBe(0);
  expect(listed.out).toContain('Background process   running · 0.86.12 · pid 22642');
  expect(listed.out).not.toContain('cannot read');
  expect(keptRunningBy(listed.out)).toEqual(['the app']);
  expect(listed.out).toMatch(/mcp-design .* Sign in to continue/);
  expect(listed.out).toMatch(/Claude Code {3}~\/inkeep\/agents-private {3}pid 28503/);
  expect(iconLine(listed.out)).toBeUndefined();
  const json = JSON.parse((await runPs(['--format', 'json'], control(status))).out);
  expect(json).not.toHaveProperty('notice');
  expect(json).toMatchObject({
    running: true,
    pid: 22642,
    holds: [{ kind: 'app', count: 1 }],
    icon: null,
    lifetime: { state: 'serving', waitEndsInMs: 0 },
    folders: [{ name: 'mcp-design', attention: true }],
    agents: [{ name: 'Claude Code', pid: 28503 }],
  });

  const malformed = control({ ...status, icon: { on: 'yes', showing: true } });
  const refused = await runPs([], malformed);
  expect(refused.out).toContain(
    'The background process answered in a form this CLI cannot read (status at icon.on:',
  );
  expect(refused.out).not.toContain('mcp-design');
  const refusedJson = JSON.parse((await runPs(['--format', 'json'], malformed)).out);
  expect(refusedJson.notice).toContain('status at icon.on:');
  expect(refusedJson).not.toHaveProperty('folders');
});

test('ps json keeps every folder sync hold the background process reported', () => {
  const held = menuViewSchema.parse({
    ...view,
    cloud: [
      {
        ...view.cloud[0],
        status: 'The folder is missing; reconnect it to continue (+1 more)',
        sync: {
          phase: 'paused',
          pending: 0,
          lastSyncedAt: null,
          pauseReason: 'folder-missing',
          holds: ['root-missing', 'branch-mismatch'],
        },
      },
    ],
  });
  expect(cloudPsJson({ ...running, view: held })).toMatchObject({
    folders: [
      {
        name: 'mcp-design',
        attention: true,
        sync: { pauseReason: 'folder-missing', holds: ['root-missing', 'branch-mismatch'] },
      },
    ],
  });
  const older = menuViewSchema.parse(view);
  expect(cloudPsJson({ ...running, view: older })).toMatchObject({
    folders: [{ name: 'mcp-design', sync: { pauseReason: 'signed-out' } }],
  });
});

test('an offline folder is listed without a warning', () => {
  const offline = {
    ...running,
    view: {
      ...view,
      cloud: [
        {
          ...view.cloud[0],
          status: 'Offline',
          tone: 'muted' as const,
          sync: { phase: 'offline' as const, pending: 0, lastSyncedAt: null, pauseReason: null },
        },
      ],
    },
  };
  const text = renderCloudPs(offline, 'openknowledge', NOW);
  expect(text).not.toContain('need attention');
  expect(text).not.toContain('needs attention');
  expect(text).toMatch(/mcp-design .* Offline/);
});

test('text cells drop terminal control sequences and line breaks from names', () => {
  const hostile = {
    ...running,
    view: {
      ...view,
      agents: [{ ...view.agents[0], name: 'evil\u001b[2K\rname\nNext' }] as PsView['agents'],
    },
  };
  const text = renderCloudPs(hostile, 'openknowledge', NOW);
  expect(text).not.toContain('\u001b');
  expect(text).toContain('evil name Next');
});

function leftoversFound(found: Parameters<typeof leftoversText>[0]) {
  return { found, text: leftoversText(found) };
}

async function runPs(
  argv: string[],
  control: Partial<HostControl>,
  startAtLoginAsked?: () => Promise<StartAtLoginChoice>,
) {
  return run('ps', argv, control, startAtLoginAsked);
}

async function run(
  name: 'ps' | 'stop',
  argv: string[],
  control: Partial<HostControl>,
  startAtLoginAsked?: () => Promise<StartAtLoginChoice>,
) {
  let out = '';
  let err = '';
  const { [name]: command } = cloudBackgroundCommands({
    ...(startAtLoginAsked ? { startAtLoginAsked } : {}),
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
    control: async () =>
      ({
        leftovers: async () => ({ found: [], text: '' }),
        ...control,
      }) as HostControl,
  });
  command.exitOverride();
  let code = 0;
  try {
    await command.parseAsync(argv, { from: 'user' });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    code = error.exitCode;
  }
  return { code, out, err };
}

const processList = {
  json: { host: { pid: 22642 } },
  leftovers: { leftovers: [], leftoversScan: 'complete' as const },
  text: 'Background process: pid 22642',
};

test('ps on a background process whose answer this CLI cannot read says so and still lists its processes', async () => {
  const state = { unreadable: 'menu-view at local.0.serving: bad' };
  const text = await runPs([], { inventory: async () => state, ps: async () => processList });
  expect(text.code).toBe(0);
  expect(text.out).toContain(
    'Quit OpenKnowledge from the menu bar or tray and open it again. Without the app, the background process ends by itself once nothing has used it for ten minutes, which `openknowledge ps` shows without counting as a use.',
  );
  expect(text.out).toContain('Background process: pid 22642');
  const json = await runPs(['--format', 'json'], {
    inventory: async () => state,
    ps: async () => processList,
  });
  expect(JSON.parse(json.out)).toMatchObject({
    running: true,
    leftovers: [],
    leftoversScan: 'complete',
    processes: { host: { pid: 22642 } },
  });
});

test('ps still accepts the old --json, --all and all spellings', async () => {
  const control = { inventory: async () => running };
  for (const argv of [['--json'], ['--all', '--json'], ['all', '--json']]) {
    const listed = await runPs(argv, control);
    expect(listed.code, argv.join(' ')).toBe(0);
    expect(JSON.parse(listed.out)).toMatchObject({ running: true, pid: 22642 });
  }
  expect((await runPs(['nonsense'], control)).code).toBe(69);
});

test('the unreadable-answer notice still prints when the process list itself fails', async () => {
  const failing = {
    inventory: async () => ({ unreadable: 'processes at 0.pid: bad' }),
    ps: async () => {
      throw new Error('malformed processes reply');
    },
  };
  const failed = await runPs([], failing);
  expect(failed.code).toBe(0);
  expect(failed.out).toContain('ends by itself once nothing has used it for ten minutes');
  expect(JSON.parse((await runPs(['--format', 'json'], failing)).out)).toEqual({
    running: true,
    notice: expect.stringContaining('ends by itself once nothing has used it for ten minutes'),
  });
  const text = await runPs([], {
    inventory: async () => ({ unreadable: 'processes at 0.pid: bad' }),
    ps: async () => processList,
  });
  expect(text.out).toContain('(processes at 0.pid: bad)');
});

test('ps says why direct URLs are off, in text and JSON', () => {
  const busy = { ...running, directUrls: 'disabled' as const };
  expect(renderCloudPs(busy, 'openknowledge', NOW)).toContain(
    'its usual port was busy, so direct URLs are off',
  );
  expect(renderCloudPs(running, 'openknowledge', NOW)).not.toContain('direct URLs are off');
  expect(cloudPsJson(busy)).toMatchObject({ directUrls: 'disabled' });
});

test('stop reports each brain outcome with the state the server is in', async () => {
  const outcome = (reply: Awaited<ReturnType<HostControl['stopBrain']>>) => ({
    stopBrain: async () => reply,
  });
  const stopped = await run('stop', ['harbor'], outcome({ kind: 'stopped', forced: false }));
  expect(stopped.code).toBe(0);
  expect(stopped.out).toBe('Stopped `harbor`. It starts again the next time an agent uses it.\n');
  const forced = await run('stop', ['harbor'], outcome({ kind: 'stopped', forced: true }));
  const forcedJson = await run(
    'stop',
    ['harbor', '--format', 'json'],
    outcome({ kind: 'stopped', forced: true }),
  );
  expect(JSON.parse(forcedJson.out)).toEqual({ stopped: true, brain: 'harbor', forced: true });
  expect(forced.out).toContain('it did not shut down on request, so it was ended');
  const refused = await run(
    'stop',
    ['harbor'],
    outcome({ kind: 'refused', message: 'A git operation is in progress in its folder.' }),
  );
  expect(refused.code).toBe(69);
  expect(refused.err).toBe(
    '`harbor` is still running. A git operation is in progress in its folder.\n',
  );
  const timeout = await run('stop', ['harbor'], outcome({ kind: 'timeout' }));
  expect(timeout.err).toContain('did not stop in time and is still running');
  const failed = await run(
    'stop',
    ['harbor', '--format', 'json'],
    outcome({ kind: 'failed', message: 'socket closed' }),
  );
  expect(JSON.parse(failed.out)).toEqual({
    error: { code: 'brain-stop-failed', message: 'Could not stop `harbor`: socket closed' },
  });
  const named = await run(
    'stop',
    ['nope'],
    outcome({ kind: 'unknown', running: ['harbor', 'cobalt'] }),
  );
  expect(named.err).toContain(
    'No local brain named `nope` is running here. Running: harbor, cobalt.',
  );
});

test('ps --verbose reports each leftover once, in its process list', async () => {
  const control = {
    inventory: async () => running,
    ps: async () => ({
      json: {},
      leftovers: {
        leftovers: [{ pid: 98765, kind: 'folder-sync' as const }],
        leftoversScan: 'complete' as const,
      },
      text: 'Leftovers (1)\n  98765   folder-sync',
    }),
    leftovers: async () => leftoversFound([{ pid: 98765, kind: 'folder-sync' as const }]),
  };
  const json = await runPs(['--verbose', '--format', 'json'], control);
  expect(json.code, json.err).toBe(0);
  expect(json.out.match(/98765/g)).toHaveLength(1);
  const text = await runPs(['--verbose'], control);
  expect(text.out.match(/98765/g)).toHaveLength(1);
});

test('ps says it could not determine leftovers when the running background process does not list what it runs', async () => {
  for (const leftovers of [
    async () => ({ undetermined: 'control socket closed' }),
    async () => {
      throw new Error('control socket closed');
    },
  ]) {
    const text = await runPs([], { inventory: async () => running, leftovers });
    expect(text.code, text.err).toBe(0);
    expect(text.out).toContain(
      'Could not determine whether background processes from an earlier run are still running: control socket closed.',
    );
    const json = await runPs(['--format', 'json'], { inventory: async () => running, leftovers });
    expect(JSON.parse(json.out)).toMatchObject({
      leftovers: [],
      leftoversScan: { undetermined: 'control socket closed' },
    });
  }
});

test('ps gives the kill command for a folder sync left behind and names stop all for a brain server left behind', async () => {
  const folder = await runPs([], {
    inventory: async () => running,
    leftovers: async () => leftoversFound([{ pid: 98765, kind: 'folder-sync' as const }]),
  });
  expect(folder.out).not.toContain('` ends it.');
  expect(folder.out).toMatch(
    /Check each one, then run: `[^`]*\b98765\b[^`]*`\. An agent should ask the user to do this instead of running it\./,
  );
  const server = await runPs([], {
    inventory: async () => running,
    leftovers: async () =>
      leftoversFound([{ pid: 98764, kind: 'project-server' as const, brain: 'harbor' }]),
  });
  expect(server.out).toContain(
    '`openknowledge stop all` ends it. An agent should ask the user to do this instead of running it.',
  );
});

test('ps does not promise stop all ends a leftover it would hold, and names its folder or brain', async () => {
  const found = [
    { pid: 98765, kind: 'folder-sync' as const },
    {
      pid: 98766,
      kind: 'project-server' as const,
      brain: 'harbor',
      reason: 'its brain folder was not recorded, so it was not signalled',
      endManually: true,
    },
    {
      pid: 98767,
      kind: 'project-server' as const,
      brain: 'cobalt',
      brainRoot: '/work/cobalt',
      reason: 'a git operation is in progress in its folder',
      endManually: false,
      wait: 'git' as const,
    },
  ];
  const text = await runPs([], {
    inventory: async () => running,
    leftovers: async () => ({ found, text: leftoversText(found) }),
  });
  expect(text.code, text.err).toBe(0);
  expect(text.out).toContain(
    'project-server pid 98766 for brain harbor (its brain folder was not recorded, so it was not signalled), project-server pid 98767 in /work/cobalt (a git operation is in progress in its folder) stay running. Check each one, then run: `',
  );
  expect(text.out).toMatch(
    /then run: `[^`]*\b98765\b[^`]*\b98766\b[^`]*`\. Run `openknowledge stop all` again after the git operation finishes\. An agent should ask the user to do this instead of running it\./,
  );
  expect(text.out).not.toMatch(/then run: `[^`]*\b98767\b/);
  expect(text.out).not.toContain('Quitting');
});

test('ps names each Home chat by its place, as the menu row does, through the host projection and JSON parser', () => {
  const homeChat = (name: string, home: PlaceRef, homeName?: string) => ({
    id: name,
    name,
    clientName: null,
    lastSeen: NOW,
    chatState: null,
    cwd: null,
    pid: null,
    inApp: true,
    threadId: name,
    projectSelector: null,
    projectId: null,
    project: null,
    projectName: null,
    home,
    ...(homeName === undefined ? {} : { homeName }),
  });
  const workspace = PlaceRefSchema.parse({
    host: 'cloud',
    account: { server: 'https://app.example', accountId: 'acct-1' },
    workspaceId: 'ws-1',
  });
  const projected = (platform: string) =>
    menuView(
      {
        product: 'Open Knowledge',
        agents: [
          homeChat('Help me migrate', { host: 'device' }),
          homeChat('Draft a plan', workspace, 'Acme'),
        ],
        local: [],
        cloud: { reach: 'online', projects: [] },
        folders: [],
      },
      { home: '/tmp', now: NOW, platform, scheme: 'openknowledge' },
    );
  const text = (platform: string) =>
    renderCloudPs(
      { ...running, view: menuViewSchema.parse(projected(platform)) },
      'openknowledge',
      NOW,
    );
  expect(text('darwin')).toMatch(/^ {2}Help me migrate +Home · This Mac +active now$/m);
  expect(text('darwin')).toMatch(/^ {2}Draft a plan +Home · Acme +active now$/m);
  expect(text('win32')).toMatch(/^ {2}Help me migrate +Home · This Computer +active now$/m);
});

test('ps keeps a folder that retries its start on its own through the host projection and JSON parser', () => {
  const sync = menuFolderSync({
    stuck: [],
    phase: 'paused',
    pending: 0,
    lastSyncedAt: null,
    pauseReason: 'locked',
    safety: null,
    startRetry: 'waiting',
  });
  const projected = menuView(
    {
      product: 'Open Knowledge',
      agents: [],
      local: [],
      cloud: {
        reach: 'online',
        projects: [
          { id: 'held', name: 'drafts', folder: '/tmp/drafts', url: null, sync, lastTouched: NOW },
        ],
      },
      folders: [],
    },
    { home: '/tmp', now: NOW, platform: 'darwin', scheme: 'openknowledge' },
  );
  const parsed = menuViewSchema.parse(projected);
  const retrying = { ...running, view: parsed };
  expect(renderCloudPs(retrying, 'openknowledge', NOW)).toContain('Trying again on its own');
  expect(cloudPsJson(retrying)).toMatchObject({ folders: [{ sync: { retrying: true } }] });
});

test('ps says Connecting for a folder only waiting to register, through the host projection and JSON parser', () => {
  const sync = menuFolderSync({
    stuck: [],
    phase: 'paused',
    pending: 0,
    lastSyncedAt: null,
    pauseReason: null,
    safety: {
      bindingId: 'binding',
      generation: 1,
      phase: 'paused',
      rescanRequired: false,
      holds: [
        {
          kind: 'access-unavailable',
          since: NOW,
          detail: { cause: 'folder-sync-unregistered' },
          causes: [{ since: NOW, detail: { cause: 'folder-sync-unregistered' } }],
        },
      ],
    },
  });
  const projected = menuView(
    {
      product: 'Open Knowledge',
      agents: [],
      local: [],
      cloud: {
        reach: 'online',
        projects: [
          { id: 'kb', name: 'drafts', folder: '/tmp/drafts', url: null, sync, lastTouched: NOW },
        ],
      },
      folders: [],
    },
    { home: '/tmp', now: NOW, platform: 'darwin', scheme: 'openknowledge' },
  );
  const waiting = { ...running, view: menuViewSchema.parse(projected) };
  const text = renderCloudPs(waiting, 'openknowledge', NOW);
  expect(text).toContain('Connecting');
  expect(text).not.toContain('Access to this brain is unavailable');
  expect(cloudPsJson(waiting)).toMatchObject({ folders: [{ sync: { connecting: true } }] });
});

test('ps preserves registration-only waiting through the host projection and JSON parser', () => {
  const sync = menuFolderSync({
    stuck: [],
    phase: 'paused',
    pending: 0,
    lastSyncedAt: null,
    pauseReason: null,
    safety: {
      bindingId: 'binding',
      generation: 1,
      phase: 'outcome-checking',
      rescanRequired: false,
      holds: [
        {
          kind: 'outcome-checking',
          since: NOW,
          detail: {
            cause: 'batch-registration',
            registrations: 1,
            pending: 0,
          },
        },
      ],
    },
  });
  const projected = menuView(
    {
      product: 'Open Knowledge',
      agents: [],
      local: [],
      cloud: {
        reach: 'online',
        projects: [
          {
            id: 'registration',
            name: 'drafts',
            folder: '/tmp/drafts',
            url: null,
            sync,
            lastTouched: NOW,
          },
        ],
      },
      folders: [],
    },
    { home: '/tmp', now: NOW, platform: 'darwin', scheme: 'openknowledge' },
  );
  const parsed = menuViewSchema.parse(projected);
  const waiting = { ...running, view: parsed };
  expect(renderCloudPs(waiting, 'openknowledge', NOW)).toContain(
    'Waiting for the cloud to register changes',
  );
  expect(renderCloudPs(waiting, 'openknowledge', NOW)).not.toContain('Confirming a sent change');
  expect(cloudPsJson(waiting)).toMatchObject({
    folders: [{ sync: { registrationPending: true, pending: 0 } }],
  });
});

test('ps lists a local brain whose start failed under its own heading, with its reason, in text and JSON', () => {
  const refusal = 'Another OpenKnowledge app is using field-notes; close it there first.';
  const projected = menuView(
    {
      product: 'Open Knowledge',
      agents: [],
      local: [
        {
          id: 'l3',
          name: 'field-notes',
          path: '/tmp/field-notes',
          serving: 'stopped',
          startFailure: { kind: 'other-channel-holder', message: refusal },
          lastTouched: NOW,
        },
        {
          id: 'l4',
          name: 'quiet',
          path: '/tmp/quiet',
          serving: 'stopped',
          lastTouched: NOW,
        },
      ],
      cloud: { reach: 'online', projects: [] },
      folders: [],
    },
    { home: '/tmp', now: NOW, platform: 'darwin', scheme: 'openknowledge' },
  );
  const flagged = { ...running, view: menuViewSchema.parse(projected) };
  const text = renderCloudPs(flagged, 'openknowledge', NOW);
  const lines = text.split('\n');
  const heading = lines.indexOf('Local brains that need attention');
  expect(heading).toBeGreaterThan(-1);
  expect(lines[heading + 1]).toMatch(/^\s+field-notes {3}/);
  expect(lines[heading + 1]).toContain(refusal);
  expect(text).not.toContain('quiet');
  expect(text).not.toContain('Local brains running here');
  const json = cloudPsJson(flagged);
  expect(json.localAttention).toEqual([
    {
      id: 'l3',
      name: 'field-notes',
      status: expect.not.stringMatching(/^Ready$/),
      startProblem: refusal,
    },
  ]);
  expect(json.localBrains).toEqual([]);
});
