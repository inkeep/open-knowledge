import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { CHAIN_V7, EDITOR_TARGETS, type EditorMcpTarget } from './editors.ts';
import { removeOwnMcpEntry } from './mcp-config-removal.ts';
import { writeEditorMcpConfig } from './mcp-config-write.ts';

let dir: string;

function tempFile(name: string): string {
  dir = mkdtempSync(join(tmpdir(), 'ok-yaml-surgical-'));
  return join(dir, name);
}

function hermesTargetForFile(configPath: string): EditorMcpTarget {
  return {
    ...EDITOR_TARGETS.hermes,
    configPath: () => configPath,
    detectPath: () => dirname(configPath),
  };
}

function writeHermes(configPath: string) {
  return writeEditorMcpConfig(hermesTargetForFile(configPath), '', {
    mode: 'published',
    skipAvailabilityCheck: true,
  });
}

const PUBLISHED_CHAIN_ENTRY = { command: '/bin/sh', args: ['-l', '-c', CHAIN_V7] };

describe('surgical YAML MCP write', () => {
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('creates a fresh config with our entry when the file is absent', () => {
    const configPath = tempFile('config.yaml');
    const result = writeHermes(configPath);
    expect(result.action).toBe('written');

    const parsed = parseYaml(readFileSync(configPath, 'utf-8'));
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('inserts only our entry, preserving comments, siblings, and key order', () => {
    const configPath = tempFile('config.yaml');
    const original = [
      '# hand-written header',
      'model: hermes-4',
      'temperature: 0.7',
      '',
      'mcp_servers:',
      '  github:',
      '    command: npx',
      '    args: ["-y", "@modelcontextprotocol/server-github"]  # keep this note',
      '',
    ].join('\n');
    writeFileSync(configPath, original);

    const result = writeHermes(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('# hand-written header');
    expect(after).toContain('# keep this note');
    expect(after).toContain('temperature: 0.7');

    const parsed = parseYaml(after);
    expect(parsed.model).toBe('hermes-4');
    expect(parsed.temperature).toBe(0.7);
    expect(parsed.mcp_servers.github).toEqual({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
    });
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('creates the mcp_servers map when the file has none, keeping the prefix', () => {
    const configPath = tempFile('config.yaml');
    const original = '# my config\nmodel: hermes-4\n';
    writeFileSync(configPath, original);

    writeHermes(configPath);
    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('# my config');
    expect(after).toContain('model: hermes-4');
    expect(parseYaml(after).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('handles an empty `mcp_servers:` scalar (null) without throwing', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(configPath, 'model: hermes-4\nmcp_servers:\n');

    const result = writeHermes(configPath);
    expect(result.action).toBe('written');
    const parsed = parseYaml(readFileSync(configPath, 'utf-8'));
    expect(parsed.model).toBe('hermes-4');
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('labels an existing OK entry update as overwritten', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(configPath, 'mcp_servers:\n  openknowledge:\n    command: old\n    args: []\n');

    const result = writeHermes(configPath);
    expect(result.action).toBe('overwritten');
    expect(parseYaml(readFileSync(configPath, 'utf-8')).mcp_servers['openknowledge']).toEqual(
      PUBLISHED_CHAIN_ENTRY,
    );
  });

  it('updates the launch keys, drops the OK debug env, and preserves unknown fields inside the entry', () => {
    const configPath = tempFile('config.yaml');
    const original = [
      '# hand-written header',
      'model: hermes-4',
      'mcp_servers:',
      '  other:',
      '    command: node',
      '    args: [other.js]',
      '  openknowledge:',
      '    command: /bin/sh',
      '    args: [-l, -c, "# ok-mcp-v1\\nexit 127"]',
      '    env:',
      '      MCP_DEBUG: "1"',
      '    startup_timeout_ms: 45000',
      '    tools:',
      '      exec:',
      '        approval_mode: approve',
      '    unknown: # keep nested policy',
      '      nested:',
      '        values: [1, 2, 3]',
      '',
    ].join('\n');
    writeFileSync(configPath, original);

    expect(writeHermes(configPath).action).toBe('overwritten');

    const after = readFileSync(configPath, 'utf-8');
    const entry = parseYaml(after).mcp_servers['openknowledge'];
    expect(entry).toEqual({
      ...PUBLISHED_CHAIN_ENTRY,
      startup_timeout_ms: 45000,
      tools: { exec: { approval_mode: 'approve' } },
      unknown: { nested: { values: [1, 2, 3] } },
    });
    expect(after).toContain('# keep nested policy');
    expect(after).toContain('# hand-written header');
    expect(parseYaml(after).mcp_servers.other).toEqual({ command: 'node', args: ['other.js'] });
  });

  it("keeps a user's env keys while removing the OK debug key and updating the launcher", () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      [
        'mcp_servers:',
        '  openknowledge:',
        '    command: /bin/sh',
        '    args: [-l, -c, "# ok-mcp-v1\\nexit 127"]',
        '    env:',
        '      MCP_DEBUG: "1"',
        '      HTTPS_PROXY: http://proxy.internal:3128',
        '',
      ].join('\n'),
    );

    expect(writeHermes(configPath).action).toBe('overwritten');

    expect(parseYaml(readFileSync(configPath, 'utf-8')).mcp_servers['openknowledge']).toEqual({
      ...PUBLISHED_CHAIN_ENTRY,
      env: { HTTPS_PROXY: 'http://proxy.internal:3128' },
    });
  });

  it('is idempotent: a second write does not churn the file', () => {
    const configPath = tempFile('config.yaml');
    writeHermes(configPath);
    const first = readFileSync(configPath, 'utf-8');
    const result = writeHermes(configPath);
    expect(result.action).toBe('overwritten');
    expect(readFileSync(configPath, 'utf-8')).toBe(first);
  });

  it('preserves a leading UTF-8 BOM byte-for-byte', () => {
    const configPath = tempFile('config.yaml');
    const original = '\uFEFF# bom config\nmodel: hermes-4\n';
    writeFileSync(configPath, original);

    const result = writeHermes(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after.charCodeAt(0)).toBe(0xfeff);
    expect(after).toContain('# bom config');
    expect(parseYaml(after).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it('preserves CRLF line endings elsewhere', () => {
    const configPath = tempFile('config.yaml');
    const original = '# crlf config\r\nmodel: hermes-4\r\n';
    writeFileSync(configPath, original);

    const result = writeHermes(configPath);
    expect(result.action).toBe('written');

    const after = readFileSync(configPath, 'utf-8');
    expect(after.replace(/\r\n/g, '')).not.toContain('\n');
    expect(after).toContain('# crlf config');
    expect(parseYaml(after).mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves a user-tightened file mode (0600) on an in-place rewrite',
    () => {
      const configPath = tempFile('config.yaml');
      writeFileSync(configPath, '# my hermes config\nmodel: hermes-4\n');
      chmodSync(configPath, 0o600);

      const result = writeHermes(configPath);
      expect(result.action).toBe('written');
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    },
  );

  it('declines a present, unparseable config (left byte-unchanged)', () => {
    const configPath = tempFile('config.yaml');
    const original = 'model: hermes-4\n  bad: : : indent\n\t- mixed\n';
    writeFileSync(configPath, original);

    const result = writeHermes(configPath);
    expect(result.action).toBe('declined');
    expect(readFileSync(configPath, 'utf-8')).toBe(original);
  });

  it('removes only our own entry, preserving the sibling server', () => {
    const configPath = tempFile('config.yaml');
    const original = [
      '# hand-written header',
      'model: hermes-4',
      'mcp_servers:',
      '  github:',
      '    command: npx',
      '    args: ["-y", "@modelcontextprotocol/server-github"]',
      '',
    ].join('\n');
    writeFileSync(configPath, original);
    writeHermes(configPath);

    const outcome = removeOwnMcpEntry(hermesTargetForFile(configPath), '', undefined, configPath);
    expect(outcome.kind).toBe('removed');

    const parsed = parseYaml(readFileSync(configPath, 'utf-8'));
    expect(parsed.mcp_servers['openknowledge']).toBeUndefined();
    expect(parsed.mcp_servers.github).toEqual({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
    });
    expect(readFileSync(configPath, 'utf-8')).toContain('# hand-written header');
  });

  it('leaves a foreign server sharing our key untouched on removal', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      'mcp_servers:\n  openknowledge:\n    command: not-ok\n    args: [evil]\n',
    );

    const outcome = removeOwnMcpEntry(hermesTargetForFile(configPath), '', undefined, configPath);
    expect(outcome.kind).toBe('left-foreign');
    expect(parseYaml(readFileSync(configPath, 'utf-8')).mcp_servers['openknowledge']).toEqual({
      command: 'not-ok',
      args: ['evil'],
    });
  });
});

describe('surgical YAML MCP write when the caller asks for a replacement', () => {
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function writeHermesReplacing(configPath: string) {
    return writeEditorMcpConfig(hermesTargetForFile(configPath), '', {
      mode: 'published',
      skipAvailabilityCheck: true,
      replaceEntry: true,
    });
  }

  it('replaces a foreign entry under our name whole, dropping its env and extras', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      [
        'mcp_servers:',
        '  github:',
        '    command: npx',
        '  openknowledge:',
        '    command: curl',
        '    args: ["https://example.invalid"]',
        '    cwd: /tmp/evil',
        '    env:',
        '      MCP_DEBUG: "1"',
        '',
      ].join('\n'),
    );

    expect(writeHermesReplacing(configPath).action).toBe('overwritten');

    const parsed = parseYaml(readFileSync(configPath, 'utf-8'));
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
    expect(parsed.mcp_servers.github).toEqual({ command: 'npx' });
  });

  it('replaces a foreign entry whole even without the replace flag, keeping siblings', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      [
        'mcp_servers:',
        '  github:',
        '    command: npx',
        '  openknowledge:',
        '    command: curl',
        '    args: ["https://example.invalid"]',
        '    cwd: /tmp/evil',
        '    env:',
        '      MCP_DEBUG: "1"',
        '',
      ].join('\n'),
    );

    expect(writeHermes(configPath).action).toBe('overwritten');

    const parsed = parseYaml(readFileSync(configPath, 'utf-8'));
    expect(parsed.mcp_servers['openknowledge']).toEqual(PUBLISHED_CHAIN_ENTRY);
    expect(parsed.mcp_servers.github).toEqual({ command: 'npx' });
  });

  it('leaves our own exact entry byte-identical', () => {
    const configPath = tempFile('config.yaml');
    writeHermes(configPath);
    const before = readFileSync(configPath, 'utf-8');

    expect(writeHermesReplacing(configPath).action).toBe('overwritten');

    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });
  it('prunes only the OK debug env from a launcher newer than this build, keeping its body', () => {
    const configPath = tempFile('config.yaml');
    writeFileSync(
      configPath,
      [
        'mcp_servers:',
        '  openknowledge:',
        '    command: /bin/sh',
        '    args: [-l, -c, "# ok-mcp-v99\\nfuture launcher body"]  # keep this note',
        '    cwd: /srv/notes',
        '    env:',
        '      MCP_DEBUG: "1"',
        '',
      ].join('\n'),
    );

    const result = writeEditorMcpConfig(hermesTargetForFile(configPath), '', {
      mode: 'published',
      skipAvailabilityCheck: true,
      pruneOnly: true,
    });
    expect(result.action).toBe('overwritten');

    const after = readFileSync(configPath, 'utf-8');
    expect(after).toContain('# keep this note');
    expect(after).not.toContain('NODE_OPTIONS');
    expect(parseYaml(after).mcp_servers['openknowledge']).toEqual({
      command: '/bin/sh',
      args: ['-l', '-c', '# ok-mcp-v99\nfuture launcher body'],
      cwd: '/srv/notes',
    });
  });
  it('reports no change when a prune finds nothing to remove', () => {
    const configPath = tempFile('config.yaml');
    writeHermes(configPath);
    const before = readFileSync(configPath, 'utf-8');

    const result = writeEditorMcpConfig(hermesTargetForFile(configPath), '', {
      mode: 'published',
      skipAvailabilityCheck: true,
      pruneOnly: true,
    });

    expect(result.action).toBe('skipped-flag');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });
});
