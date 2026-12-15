import { describe, expect, test } from 'vitest';
import { checkMcpReadiness, runMcpReadinessCheck } from './readiness.ts';

describe('MCP readiness', () => {
  test('this runtime loads the local brain engine and its SQLite driver', async () => {
    const report = await checkMcpReadiness({ electron: false });
    expect(report).toMatchObject({ ready: true, contract: 'ok-project-mcp/1' });
  });

  test('a runtime whose SQLite driver cannot load reports why, instead of passing', async () => {
    const report = await checkMcpReadiness({
      electron: false,
      loadLocalBrain: async () => ({
        LOCAL_BRAIN_CONTRACT: 'ok-project-mcp/1',
        probeLocalRuntime: async () => {
          throw new Error('was compiled against a different Node.js version');
        },
      }),
    });
    expect(report).toMatchObject({
      ready: false,
      reason: 'was compiled against a different Node.js version',
    });
  });

  test('the command prints one JSON line on stdout and exits zero when ready', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runMcpReadinessCheck(
      (line) => out.push(line),
      (line) => err.push(line),
    );
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0] ?? '')).toMatchObject({ ready: true });
    expect(err).toEqual([]);
  });
});
