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
import { join } from 'node:path';
import { buildProbeSnapshot } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createCliProbeResolver } from '../integrations/registry-probes.ts';
import { userMcpTarget } from './editors.ts';
import { removeOwnMcpEntry } from './mcp-config-removal.ts';
import { writeUserMcpConfigs } from './mcp-config-write.ts';
import { ensurePiBridge } from './pi-acp-bridge.ts';

const PI_USER_MCP = 'pi/mcp/user/config-entry';
const NOTES_SERVER = {
  command: 'uvx',
  args: ['notes-server'],
  env: { NOTES_KEY: 'from-the-user' },
};

let dir: string;
let home: string;
let project: string;
const mcpPath = () => join(home, '.pi', 'agent', 'mcp.json');
const readMcp = () => JSON.parse(readFileSync(mcpPath(), 'utf8')) as Record<string, unknown>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-user-mcp-')));
  home = join(dir, 'home');
  project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
  vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function seedOtherServer(): void {
  writeFileSync(mcpPath(), `${JSON.stringify({ mcpServers: { notes: NOTES_SERVER } }, null, 2)}\n`);
}

async function probePiUserMcp() {
  const snapshot = await buildProbeSnapshot({
    env: 'desktop',
    agentIds: ['pi'],
    resolve: createCliProbeResolver({ cwd: project, home }),
  });
  return snapshot.satisfiers[PI_USER_MCP];
}

const addPiGlobalMcp = () => writeUserMcpConfigs({ editors: ['pi'], home, replaceEntry: true });

describe.each([
  ['stable', 'openknowledge'],
  ['beta', 'openknowledge-beta'],
  ['cloud', 'openknowledge-cloud'],
] as const)("Pi's native global MCP on %s", (channel, serverName) => {
  beforeEach(() => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
  });

  test(`adding it writes an ${serverName} server into Pi's mcp.json and keeps its other servers`, async () => {
    seedOtherServer();

    const [result] = await addPiGlobalMcp();

    expect(result).toMatchObject({ editorId: 'pi', action: 'written', configPath: mcpPath() });
    const servers = readMcp().mcpServers as Record<string, Record<string, unknown>>;
    expect(Object.keys(servers)).toEqual(['notes', serverName]);
    expect(servers.notes).toEqual(NOTES_SERVER);
    expect(servers[serverName]).toMatchObject({ command: expect.any(String) });
    expect(servers[serverName]?.args).toEqual(expect.any(Array));
  });

  test('the registry reads it as installed at its path once added, and absent before', async () => {
    seedOtherServer();
    expect(await probePiUserMcp()).toEqual({ state: 'absent', path: '~/.pi/agent/mcp.json' });

    await addPiGlobalMcp();

    expect(await probePiUserMcp()).toMatchObject({
      state: 'satisfied',
      path: '~/.pi/agent/mcp.json',
    });
  });

  test('removing it deletes only that entry', async () => {
    seedOtherServer();
    await addPiGlobalMcp();

    expect(removeOwnMcpEntry(userMcpTarget('pi'), '', home)).toEqual({ kind: 'removed' });

    expect(readMcp()).toEqual({ mcpServers: { notes: NOTES_SERVER } });
    expect(await probePiUserMcp()).toEqual({ state: 'absent', path: '~/.pi/agent/mcp.json' });
  });

  test("removing an absent global entry never touches the project bridge's Pi trust", async () => {
    expect((await ensurePiBridge(project, { mode: 'published' }, home)).trust).toBe('added');
    const trustPath = join(home, '.pi', 'agent', 'trust.json');
    const trust = readFileSync(trustPath, 'utf8');
    expect(JSON.parse(trust)).toEqual({ [project]: true });

    expect(removeOwnMcpEntry(userMcpTarget('pi'), project, home)).toEqual({
      kind: 'not-present',
    });

    expect(readFileSync(trustPath, 'utf8')).toBe(trust);
  });

  test('writes nothing when Pi is not installed on this computer', async () => {
    rmSync(join(home, '.pi'), { recursive: true, force: true });

    const [result] = await addPiGlobalMcp();

    expect(result?.action).toBe('skipped-missing');
    expect(existsSync(join(home, '.pi'))).toBe(false);
  });
});
