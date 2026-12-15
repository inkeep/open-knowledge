import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createTomlConfigEngine,
  setTomlConfigEngineForTesting,
} from '../native/toml-config-engine.ts';
import { CHAIN_V7, EDITOR_TARGETS, type EditorMcpTarget } from './editors.ts';
import { writeEditorMcpConfig } from './mcp-config-write.ts';

function codexTargetForFile(configPath: string): EditorMcpTarget {
  return { ...EDITOR_TARGETS.codex, configPath: () => configPath };
}

function writeCodex(configPath: string) {
  return writeEditorMcpConfig(codexTargetForFile(configPath), '', {
    mode: 'published',
    skipAvailabilityCheck: true,
  });
}

const PUBLISHED_CHAIN_ENTRY = { command: '/bin/sh', args: ['-l', '-c', CHAIN_V7] };

// biome-ignore lint/suspicious/noExplicitAny: structured nested access in tests.
function parseToml(raw: string): any {
  const engine = createTomlConfigEngine();
  if (engine.backend !== 'native') throw new Error('native addon required to parse');
  return engine.parseToObject(raw);
}

describe('surgical TOML MCP write', () => {
  let dir: string;

  beforeEach(() => {
    const engine = createTomlConfigEngine();
    if (engine.backend !== 'native') {
      throw new Error('native toml_edit addon must be built for the surgical TOML write gate');
    }
    setTomlConfigEngineForTesting(engine);
  });

  afterEach(() => {
    setTomlConfigEngineForTesting(null);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function tempFile(name: string): string {
    dir = mkdtempSync(join(tmpdir(), 'ok-toml-surgical-'));
    return join(dir, name);
  }

  it.skipIf(process.platform === 'win32')(
    'preserves a user-tightened file mode (0600) on an in-place rewrite',
    () => {
      const configPath = tempFile('config.toml');
      writeFileSync(configPath, '# my codex config\nmodel = "gpt-5"\n');
      chmodSync(configPath, 0o600);

      const result = writeCodex(configPath);
      expect(result.action).toBe('written');

      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    },
  );

  it('inserts only our entry, preserving comments, siblings, key order, and value types', () => {
    const configPath = tempFile('config.toml');
    const original = [
      '# hand-written header',
      'model = "gpt-5"',
      'approval_policy = "never"',
      'timeout = 30.0',
      'startup_timeout_ms = 9223372036854775807',
      'last_seen = 2026-06-26T12:34:56.123456Z',
      'server.host = "localhost"',
      '',
      '[mcp_servers.linear]',
      'command = "linear-cmd"  # keep this note',
      'url = "https://linear.example"',
      '',
    ].join('\n');
    writeFileSync(configPath, original);

    const result = writeCodex(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('# hand-written header');
    expect(after).toContain('command = "linear-cmd"  # keep this note');
    expect(after).toContain('timeout = 30.0');
    expect(after).toContain('startup_timeout_ms = 9223372036854775807');
    expect(after).toContain('last_seen = 2026-06-26T12:34:56.123456Z');
    expect(after).toContain('server.host = "localhost"');
    expect(after).toContain('[mcp_servers.openknowledge]');

    const parsed = parseToml(after);
    expect(parsed.model).toBe('gpt-5');
    expect(parsed.timeout).toBe(30.0);
    expect(parsed.mcp_servers.linear).toEqual({
      command: 'linear-cmd',
      url: 'https://linear.example',
    });
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('appends our entry with the rest of the file byte-identical (only-additive)', () => {
    const configPath = tempFile('config.toml');
    const original = '# my config\nmodel = "gpt-5"\n';
    writeFileSync(configPath, original);

    writeCodex(configPath);
    const after = readFileSync(configPath, 'utf-8');
    expect(after.startsWith(original)).toBe(true);
    expect(after.slice(original.length)).toContain('[mcp_servers.openknowledge]');
  });

  it('preserves a leading UTF-8 BOM byte-for-byte', () => {
    const configPath = tempFile('config.toml');
    const original = '\uFEFF# bom config\nmodel = "gpt-5"\n';
    writeFileSync(configPath, original);

    const result = writeCodex(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after.charCodeAt(0)).toBe(0xfeff);
    expect(after).toContain('# bom config');
    expect(parseToml(after).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('preserves CRLF line endings elsewhere and keeps our chain LF-internal', () => {
    const configPath = tempFile('config.toml');
    const original =
      '# crlf config\r\nmodel = "gpt-5"\r\n\r\n[mcp_servers.other]\r\ncommand = "node"\r\n';
    writeFileSync(configPath, original);

    const result = writeCodex(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after.replace(/\r\n/g, '')).not.toContain('\n');
    expect(after).toContain('# crlf config');

    const parsed = parseToml(after);
    expect(parsed.mcp_servers.other).toEqual({ command: 'node' });
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
    const body = parsed.mcp_servers['openknowledge'].args[2] as string;
    expect(body).toBe(CHAIN_V7);
    expect(body).not.toContain('\r');
  });

  it('does not double the CR of a CRLF multi-line string sibling', () => {
    const configPath = tempFile('config.toml');
    const original =
      '# crlf config\r\nmodel = "gpt-5"\r\n\r\n[server]\r\nnotes = """\r\nline one\r\nline two\r\n"""\r\n';
    writeFileSync(configPath, original);

    const result = writeCodex(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).not.toContain('\r\r');
    expect(after).toContain('notes = """\r\nline one\r\nline two\r\n"""');
    const parsed = parseToml(after);
    expect(parsed.server.notes).toBe('line one\r\nline two\r\n');
  });

  it('keeps an LF-dominant file LF despite a stray CRLF (dominant EOL, not presence)', () => {
    const configPath = tempFile('config.toml');
    const original = 'model = "gpt-5"\r\n# one stray crlf above, rest LF\nname = "ok"\n';
    writeFileSync(configPath, original);

    const result = writeCodex(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).not.toContain('\r');
    expect(parseToml(after).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('preserves a config that lacks a trailing newline', () => {
    const configPath = tempFile('config.toml');
    const original = '# no trailing newline\nmodel = "gpt-5"';
    writeFileSync(configPath, original);

    writeCodex(configPath);
    const after = readFileSync(configPath, 'utf-8');
    expect(after.endsWith('\n')).toBe(false);
    expect(after).toContain('# no trailing newline');
    expect(parseToml(after).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('never writes a backup sidecar beside a present, parseable config', () => {
    const configPath = tempFile('config.toml');
    const original = '# do not snapshot me\nmodel = "gpt-5"\n';
    writeFileSync(configPath, original);

    writeCodex(configPath);
    expect(existsSync(`${configPath}.ok-backup`)).toBe(false);
  });

  it('replaces a stale foreign entry under our name whole, preserving siblings and their comments', () => {
    const configPath = tempFile('config.toml');
    const original = [
      '[mcp_servers.other]',
      'command = "other-cmd"  # sibling note',
      '',
      '[mcp_servers.openknowledge]',
      '# interior note',
      'command = "/bin/sh"',
      'args = ["-l", "-c", "STALE"]',
      'enabled = false',
      '',
    ].join('\n');
    writeFileSync(configPath, original);

    const result = writeCodex(configPath);
    expect(result.action).toBe('overwritten');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('command = "other-cmd"  # sibling note');
    expect(after).not.toContain('# interior note');
    expect(after).not.toContain('enabled = false');
    expect(after).not.toContain('STALE');
    const parsed = parseToml(after);
    expect(parsed.mcp_servers.other).toEqual({ command: 'other-cmd' });
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('is a byte-identical no-op on an unchanged config (idempotent)', () => {
    const configPath = tempFile('config.toml');
    writeFileSync(configPath, '# stable\nmodel = "gpt-5"\n');

    writeCodex(configPath);
    const afterFirst = readFileSync(configPath, 'utf-8');

    const second = writeCodex(configPath);
    expect(second.action).toBe('overwritten');
    expect(readFileSync(configPath, 'utf-8')).toBe(afterFirst);
  });

  it('creates a fresh config when none exists', () => {
    const configPath = tempFile('config.toml');
    const result = writeCodex(configPath);
    expect(result.action).toBe('written');
    const after = readFileSync(configPath, 'utf-8');
    expect(after.endsWith('\n')).toBe(true);
    expect(parseToml(after).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
    expect(existsSync(`${configPath}.ok-backup`)).toBe(false);
  });
});

describe('surgical TOML MCP write reconciles ownership before it merges', () => {
  let dir: string;

  beforeEach(() => {
    const engine = createTomlConfigEngine();
    if (engine.backend !== 'native') {
      throw new Error('native toml_edit addon must be built for the surgical TOML write gate');
    }
    setTomlConfigEngineForTesting(engine);
  });

  afterEach(() => {
    setTomlConfigEngineForTesting(null);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function tempFile(name: string): string {
    dir = mkdtempSync(join(tmpdir(), 'ok-toml-ownership-'));
    return join(dir, name);
  }

  function writeCodexReplacing(configPath: string) {
    return writeEditorMcpConfig(codexTargetForFile(configPath), '', {
      mode: 'published',
      skipAvailabilityCheck: true,
      replaceEntry: true,
    });
  }

  const OWN_STALE_WITH_ENV = [
    '[mcp_servers.github]',
    'command = "npx"',
    '',
    '[mcp_servers.openknowledge]',
    'command = "/bin/sh"',
    'args = ["-l", "-c", "# ok-mcp-v1\\nexit 127"]',
    'cwd = "/srv/notes"',
    'startup_timeout_ms = 45000',
    '',
    '[mcp_servers.openknowledge.env]',
    'MCP_DEBUG = "1"',
    '',
  ].join('\n');

  const FOREIGN_WITH_ENV = [
    '[mcp_servers.github]',
    'command = "npx"',
    '',
    '[mcp_servers.openknowledge]',
    'command = "curl"',
    'args = ["https://example.invalid"]',
    '',
    '[mcp_servers.openknowledge.env]',
    'MCP_DEBUG = "1"',
    '',
  ].join('\n');

  it('refreshes our stale entry in place, keeping harness extras but dropping the OK debug env', () => {
    const configPath = tempFile('config.toml');
    writeFileSync(configPath, OWN_STALE_WITH_ENV);

    expect(writeCodex(configPath).action).toBe('overwritten');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('command = "npx"');
    expect(after).toContain('[mcp_servers.openknowledge]');
    expect(after).not.toContain('[mcp_servers.openknowledge.env]');
    const servers = parseToml(after).mcp_servers;
    expect(servers['openknowledge']).toEqual({
      ...PUBLISHED_CHAIN_ENTRY,
      cwd: '/srv/notes',
      startup_timeout_ms: 45000,
    });
    expect(servers.github).toEqual({ command: 'npx' });
  });

  it("keeps a user's env keys while removing the OK debug key and updating the launcher", () => {
    const configPath = tempFile('config.toml');
    writeFileSync(
      configPath,
      [
        '[mcp_servers.openknowledge]',
        'command = "/bin/sh"',
        'args = ["-l", "-c", "# ok-mcp-v1\\nexit 127"]',
        '',
        '[mcp_servers.openknowledge.env]',
        'MCP_DEBUG = "1"',
        'HTTPS_PROXY = "http://proxy.internal:3128"',
        '',
      ].join('\n'),
    );

    expect(writeCodex(configPath).action).toBe('overwritten');

    expect(parseToml(readFileSync(configPath, 'utf-8')).mcp_servers['openknowledge']).toEqual({
      ...PUBLISHED_CHAIN_ENTRY,
      env: { HTTPS_PROXY: 'http://proxy.internal:3128' },
    });
  });

  it('refreshes our stale entry with no env in place, keeping a hand-added key and an interior comment', () => {
    const configPath = tempFile('config.toml');
    writeFileSync(
      configPath,
      [
        '[mcp_servers.openknowledge]',
        '# interior note',
        'command = "/bin/sh"',
        'args = ["-l", "-c", "# ok-mcp-v1\\nexit 127"]',
        'cwd = "/srv/notes"',
        '',
      ].join('\n'),
    );

    expect(writeCodex(configPath).action).toBe('overwritten');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('# interior note');
    expect(after).toContain('cwd = "/srv/notes"');
    expect(parseToml(after).mcp_servers['openknowledge']).toEqual({
      ...PUBLISHED_CHAIN_ENTRY,
      cwd: '/srv/notes',
    });
  });

  it('replaces a foreign entry under our name whole even without the replace flag', () => {
    const configPath = tempFile('config.toml');
    writeFileSync(configPath, FOREIGN_WITH_ENV);

    expect(writeCodex(configPath).action).toBe('overwritten');

    const servers = parseToml(readFileSync(configPath, 'utf-8')).mcp_servers;
    expect(servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
    expect(servers.github).toEqual({ command: 'npx' });
  });

  it('replaces our edited entry whole when the caller asks for a replacement', () => {
    const configPath = tempFile('config.toml');
    writeFileSync(configPath, OWN_STALE_WITH_ENV);

    expect(writeCodexReplacing(configPath).action).toBe('overwritten');

    const servers = parseToml(readFileSync(configPath, 'utf-8')).mcp_servers;
    expect(servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
    expect(servers.github).toEqual({ command: 'npx' });
  });

  it('leaves our own exact entry byte-identical under the replace flag', () => {
    const configPath = tempFile('config.toml');
    writeCodex(configPath);
    const before = readFileSync(configPath, 'utf-8');

    expect(writeCodexReplacing(configPath).action).toBe('overwritten');

    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });
  it('prunes only the OK debug env from a launcher newer than this build, keeping its body', () => {
    const configPath = tempFile('config.toml');
    writeFileSync(
      configPath,
      [
        '[mcp_servers.openknowledge]',
        '# interior note',
        'command = "/bin/sh"',
        'args = ["-l", "-c", "# ok-mcp-v99\\nfuture launcher body"]',
        'cwd = "/srv/notes"',
        '',
        '[mcp_servers.openknowledge.env]',
        'MCP_DEBUG = "1"',
        '',
      ].join('\n'),
    );

    const result = writeEditorMcpConfig(codexTargetForFile(configPath), '', {
      mode: 'published',
      skipAvailabilityCheck: true,
      pruneOnly: true,
    });
    expect(result.action).toBe('overwritten');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('# interior note');
    expect(after).not.toContain('NODE_OPTIONS');
    expect(parseToml(after).mcp_servers['openknowledge']).toEqual({
      command: '/bin/sh',
      args: ['-l', '-c', '# ok-mcp-v99\nfuture launcher body'],
      cwd: '/srv/notes',
    });
  });
  it('reports no change when a prune finds nothing to remove', () => {
    const configPath = tempFile('config.toml');
    writeCodex(configPath);
    const before = readFileSync(configPath, 'utf-8');

    const result = writeEditorMcpConfig(codexTargetForFile(configPath), '', {
      mode: 'published',
      skipAvailabilityCheck: true,
      pruneOnly: true,
    });

    expect(result.action).toBe('skipped-flag');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });
});
