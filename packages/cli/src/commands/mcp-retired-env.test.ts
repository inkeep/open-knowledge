import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const runBrainMcp = vi.fn(async () => {});

vi.mock('../mcp/brain/run.ts', () => ({ runBrainMcp }));

const { mcpCommand } = await import('./mcp.ts');

describe('open-knowledge mcp warns about retired OK_ env vars', () => {
  let stderr: ReturnType<typeof vi.spyOn>;
  const saved: Record<string, string | undefined> = {};
  const names = [
    'OK_MCP_AUTOSTART',
    'OK_LOG_LEVEL',
    'OK_CHANNEL',
    'OPENKNOWLEDGE_MCP_AUTOSTART',
    'OPENKNOWLEDGE_LOG_LEVEL',
  ];

  beforeEach(() => {
    for (const name of names) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    runBrainMcp.mockClear();
  });

  afterEach(() => {
    stderr.mockRestore();
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  function printed(): string {
    return stderr.mock.calls.map((call) => String(call[0])).join('');
  }

  const run = (args: string[]) => mcpCommand().parseAsync(args, { from: 'user' });

  test.each(['OK_MCP_AUTOSTART', 'OPENKNOWLEDGE_MCP_AUTOSTART'])(
    'says %s was removed before the stdio server starts',
    async (name) => {
      process.env[name] = '0';
      await run(['--port', '4123']);
      expect(runBrainMcp).toHaveBeenCalledOnce();
      expect(printed()).toContain(
        `[config] ${name} was removed and is no longer read. Brains start when a tool needs them.`,
      );
    },
  );

  test('names OK_LOG_LEVEL and its replacement', async () => {
    process.env.OK_LOG_LEVEL = 'debug';
    await run(['--port', '4123']);
    expect(runBrainMcp).toHaveBeenCalledOnce();
    expect(printed()).toContain(
      '[config] OK_LOG_LEVEL is no longer read. Set OPENKNOWLEDGE_LOG_LEVEL instead.',
    );
  });

  test('names OK_CHANNEL, which the Beta 0.80.0-beta.3 launcher still exports', async () => {
    process.env.OK_CHANNEL = 'beta';
    await run(['--port', '4123']);
    expect(runBrainMcp).toHaveBeenCalledOnce();
    expect(printed()).toContain(
      '[config] OK_CHANNEL is no longer read. Set OPENKNOWLEDGE_CHANNEL instead.',
    );
  });

  test('stays quiet when only the new name is set', async () => {
    process.env.OPENKNOWLEDGE_LOG_LEVEL = 'debug';
    await run(['--port', '4123']);
    expect(runBrainMcp).toHaveBeenCalledOnce();
    expect(printed()).not.toContain('is no longer read');
  });

  test('stays quiet for the readiness check, whose stdout is one JSON line', async () => {
    process.env.OK_MCP_AUTOSTART = '0';
    vi.doMock('../mcp/brain/readiness.ts', () => ({ runMcpReadinessCheck: async () => 0 }));
    await run(['--ready-check']);
    vi.doUnmock('../mcp/brain/readiness.ts');
    expect(printed()).not.toContain('is no longer read');
    expect(runBrainMcp).not.toHaveBeenCalled();
  });
});
