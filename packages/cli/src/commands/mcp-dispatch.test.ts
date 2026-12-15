import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const runBrainMcp = vi.fn(async () => {});

vi.mock('../mcp/brain/run.ts', () => ({ runBrainMcp }));

const { mcpCommand } = await import('./mcp.ts');

describe('open-knowledge mcp serves every product the MCP for all brains', () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.OPENKNOWLEDGE_CHANNEL;
    runBrainMcp.mockClear();
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.OPENKNOWLEDGE_CHANNEL;
    else process.env.OPENKNOWLEDGE_CHANNEL = saved;
  });

  const run = (args: string[]) => mcpCommand().parseAsync(args, { from: 'user' });

  test.each(['stable', 'beta', 'cloud'])(
    '%s serves the brain MCP, with or without a port',
    async (channel) => {
      process.env.OPENKNOWLEDGE_CHANNEL = channel;
      await run([]);
      await run(['--port', '4123']);
      expect(runBrainMcp.mock.calls.map(([options]) => options)).toEqual([
        expect.not.objectContaining({ port: expect.anything() }),
        expect.objectContaining({ port: '4123' }),
      ]);
    },
  );

  test('a brain pin reaches the brain MCP on Stable', async () => {
    process.env.OPENKNOWLEDGE_CHANNEL = 'stable';
    await run(['--brain', 'acme/wiki']);
    expect(runBrainMcp).toHaveBeenCalledWith(expect.objectContaining({ project: 'acme/wiki' }));
  });
});
