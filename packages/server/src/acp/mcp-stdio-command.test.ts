import { describe, expect, test, vi } from 'vitest';
import type { PinoLogger } from '../logger.ts';
import { buildOpenKnowledgeMcpStdioCommand } from './thread-manager.ts';

const unresolvable = { resolveCommand: () => null };

describe('buildOpenKnowledgeMcpStdioCommand', () => {
  test('uses the host CLI entrypoint when provided (packaged app / openknowledge start)', () => {
    const resolveCommand = vi.fn(() => '/never/used');
    expect(
      buildOpenKnowledgeMcpStdioCommand(['/usr/bin/ok-bin', '/app/cli.js'], 5174, {
        resolveCommand,
      }),
    ).toEqual({
      command: '/usr/bin/ok-bin',
      args: ['/app/cli.js', 'mcp', '--port', '5174'],
    });
    expect(resolveCommand).not.toHaveBeenCalled();
  });

  test('resolves the bare `openknowledge` fallback to an absolute path (dev server)', () => {
    const resolveCommand = vi.fn(() => '/opt/homebrew/bin/openknowledge');
    expect(buildOpenKnowledgeMcpStdioCommand(undefined, 3000, { resolveCommand })).toEqual({
      command: '/opt/homebrew/bin/openknowledge',
      args: ['mcp', '--port', '3000'],
    });
    expect(resolveCommand).toHaveBeenCalledWith('openknowledge');
    expect(buildOpenKnowledgeMcpStdioCommand([], 3000, { resolveCommand }).command).toBe(
      '/opt/homebrew/bin/openknowledge',
    );
  });

  test('also resolves a bare name the host supplied itself', () => {
    expect(
      buildOpenKnowledgeMcpStdioCommand(['ok'], 3000, {
        resolveCommand: () => '/usr/local/bin/ok',
      }),
    ).toEqual({
      command: '/usr/local/bin/ok',
      args: ['mcp', '--port', '3000'],
    });
  });

  test('keeps the bare name and warns when PATH has no answer', () => {
    const warn = vi.fn();
    const log = { warn } as unknown as PinoLogger;
    expect(
      buildOpenKnowledgeMcpStdioCommand(undefined, 3000, { resolveCommand: () => null, log }),
    ).toEqual({
      command: 'openknowledge',
      args: ['mcp', '--port', '3000'],
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ command: 'openknowledge' });
  });

  test('an unresolvable name without a logger still degrades to the bare command', () => {
    expect(buildOpenKnowledgeMcpStdioCommand(undefined, 3000, unresolvable)).toEqual({
      command: 'openknowledge',
      args: ['mcp', '--port', '3000'],
    });
  });

  test('a dev-channel host CLI carries the dev channel into the MCP entry', () => {
    const cli = ['node', '/src/openknowledge/packages/cli/dist/cli.mjs'];
    expect(
      buildOpenKnowledgeMcpStdioCommand(cli, 5173, {
        resolveCommand: () => '/usr/local/bin/node',
        env: { OPENKNOWLEDGE_CHANNEL: 'dev' },
      }),
    ).toEqual({
      command: '/usr/local/bin/node',
      args: ['/src/openknowledge/packages/cli/dist/cli.mjs', 'mcp', '--port', '5173'],
      env: { OPENKNOWLEDGE_CHANNEL: 'dev' },
    });
  });

  test('never hands the dev channel to the openknowledge on PATH, which may predate it', () => {
    const command = buildOpenKnowledgeMcpStdioCommand(undefined, 5173, {
      resolveCommand: () => '/Users/alice/.openknowledge/bin/openknowledge',
      env: { OPENKNOWLEDGE_CHANNEL: 'dev' },
    });
    expect(command.env).toBeUndefined();
  });

  test('always pins to the given port', () => {
    expect(buildOpenKnowledgeMcpStdioCommand(['ok'], 61999, unresolvable).args).toContain('--port');
    expect(buildOpenKnowledgeMcpStdioCommand(['ok'], 61999, unresolvable).args.at(-1)).toBe(
      '61999',
    );
  });
});
