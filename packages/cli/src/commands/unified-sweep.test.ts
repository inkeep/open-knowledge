import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHAIN_V2,
  CHAIN_V7,
  resolveClaudeCodeConfigPath,
  resolveCursorConfigPath,
} from './editors.ts';
import { repairMcpConfigs } from './repair-mcp-configs.ts';

const V2 = { command: '/bin/sh', args: ['-l', '-c', CHAIN_V2] };
const EARLY_CLOUD = {
  command: '/bin/sh',
  args: ['-l', '-c', '# ok-mcp-cloud-v1\nexec ok mcp --sqlite'],
};
const CURRENT = { command: '/bin/sh', args: ['-l', '-c', CHAIN_V7] };

describe('openknowledge start sweep after the takeover', () => {
  let root: string;
  let home: string;
  let brainDir: string;
  const originalPlatform = process.platform;

  beforeEach(() => {
    root = join(tmpdir(), `ok-unified-sweep-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    home = join(root, 'home');
    brainDir = join(root, 'project');
    mkdirSync(brainDir, { recursive: true });
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    rmSync(root, { recursive: true, force: true });
  });

  function seed(path: string, entry: Record<string, unknown>): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({ mcpServers: { openknowledge: entry, other: { command: 'x' } } }, null, 2),
    );
    return path;
  }

  const entryAt = (path: string) =>
    JSON.parse(readFileSync(path, 'utf-8')).mcpServers as Record<string, Record<string, unknown>>;

  it('upgrades owned global and project entries to the current launcher, keeping user fields and leaving others alone', () => {
    const global = seed(resolveClaudeCodeConfigPath({ home }), {
      ...V2,
      cwd: '/srv/notes',
      env: { MCP_DEBUG: '1', HTTPS_PROXY: 'http://proxy.internal:3128' },
    });
    const brain = seed(join(brainDir, '.mcp.json'), EARLY_CLOUD);
    const custom = seed(resolveCursorConfigPath({ home }), {
      command: 'node',
      args: ['/opt/my-own-server.js'],
    });
    const customBefore = readFileSync(custom, 'utf-8');

    const result = repairMcpConfigs({ brainDir, home });

    expect(entryAt(global)['openknowledge']).toEqual({
      ...CURRENT,
      cwd: '/srv/notes',
      env: { HTTPS_PROXY: 'http://proxy.internal:3128' },
    });
    expect(entryAt(global).other).toEqual({ command: 'x' });
    expect(entryAt(brain)['openknowledge']).toEqual(CURRENT);
    expect(readFileSync(custom, 'utf-8')).toBe(customBefore);
    expect(
      result.outcomes.find((o) => o.editorId === 'cursor' && o.scope === 'user'),
    ).toMatchObject({ outcome: 'foreign' });
  });

  it('is idempotent: a second sweep changes nothing', () => {
    const global = seed(resolveClaudeCodeConfigPath({ home }), V2);
    repairMcpConfigs({ brainDir, home });
    const after = readFileSync(global, 'utf-8');
    const second = repairMcpConfigs({ brainDir, home });
    expect(readFileSync(global, 'utf-8')).toBe(after);
    expect(second.repairedCount).toBe(0);
  });

  it('never creates an entry where there was none', () => {
    const path = resolveClaudeCodeConfigPath({ home });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
    const before = readFileSync(path, 'utf-8');
    repairMcpConfigs({ brainDir, home });
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });
});
