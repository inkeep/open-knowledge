import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const runCloudPipe = vi.fn(async () => {});

vi.mock('../mcp/brain/pipe.ts', () => ({ runCloudPipe }));

const { mcpCommand } = await import('./mcp.ts');

describe('the Cloud open-knowledge mcp without --port warns about retired OK_ env vars', () => {
  let stderr: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    vi.stubEnv('OK_MCP_AUTOSTART', undefined);
    vi.stubEnv('OPENKNOWLEDGE_MCP_AUTOSTART', undefined);
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    runCloudPipe.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    stderr.mockRestore();
  });

  function printed(): string {
    return stderr.mock.calls.map((call) => String(call[0])).join('');
  }

  test.each(['OK_MCP_AUTOSTART', 'OPENKNOWLEDGE_MCP_AUTOSTART'])(
    'says %s was removed before the brain bridge starts',
    async (name) => {
      vi.stubEnv(name, '0');
      let printedAtStart = '';
      runCloudPipe.mockImplementationOnce(async () => {
        printedAtStart = printed();
      });
      await mcpCommand().parseAsync([], { from: 'user' });
      expect(runCloudPipe).toHaveBeenCalledOnce();
      expect(printedAtStart).toContain(
        `[config] ${name} was removed and is no longer read. Brains start when a tool needs them.`,
      );
    },
  );
});
