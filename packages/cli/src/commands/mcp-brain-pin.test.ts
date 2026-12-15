import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const runBrainMcp = vi.fn(async () => {});

vi.mock('../mcp/brain/run.ts', () => ({ runBrainMcp }));

const { mcpCommand } = await import('./mcp.ts');

describe('the Cloud open-knowledge mcp brain pin flags', () => {
  let stderr: ReturnType<typeof vi.spyOn>;
  let exitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    runBrainMcp.mockClear();
    exitCode = process.exitCode;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    stderr.mockRestore();
    process.exitCode = exitCode;
  });

  test.each([
    [['--brain', 'acme/docs'], { project: 'acme/docs' }],
    [['--brain-id', 'brain-1'], { projectId: 'brain-1' }],
  ])('%j pins the brain the bridge starts with', async (argv, pin) => {
    await mcpCommand().parseAsync(argv, { from: 'user' });
    expect(runBrainMcp).toHaveBeenCalledWith({ startupCwd: process.cwd(), ...pin });
  });

  test.each([
    [['--project-id'], 'brain-id', 'project-id'],
    [['--project-id', 'brain-1'], 'brain-id', 'project-id'],
    [['--brain-id', 'brain-1', '--project-id', 'brain-2'], 'brain-id', 'project-id'],
    [['--ready-check', '--project-id', 'brain-1'], 'brain-id', 'project-id'],
  ])(
    '%j uses an earlier flag name, so it starts nothing and exits 1',
    async (argv, flag, retired) => {
      await mcpCommand().parseAsync(argv, { from: 'user' });
      expect(runBrainMcp).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith(
        `MCP server failed to start: This version no longer accepts --${retired}, the earlier name of --${flag}. Pass --${flag}.\n`,
      );
      expect(process.exitCode).toBe(1);
    },
  );
});
