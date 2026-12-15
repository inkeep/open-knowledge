import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  createInstalledAgentsProbe,
  createOsProbe,
  type ExecFileLike,
  INSTALLED_AGENTS_CACHE_TTL_MS,
  INSTALLED_AGENTS_SCHEMES,
  type InstalledAgentScheme,
} from './handoff-api.ts';
import {
  type ServedProcedureRig,
  serveProcedureRig,
} from './local-server-api/procedure-rig.test-helper.ts';

describe('createInstalledAgentsProbe', () => {
  test('returns a record with exactly claude/codex/cursor keys', async () => {
    const probe = createInstalledAgentsProbe({ probe: async () => true });
    const result = await probe.probeAll();
    expect(Object.keys(result).sort()).toEqual(['claude', 'codex', 'cursor']);
    expect(result).toEqual({ claude: true, codex: true, cursor: true });
  });

  test('3 calls within TTL produce 1 probe per scheme (cache hit)', async () => {
    const counts: Record<string, number> = {};
    const probeFn = async (scheme: InstalledAgentScheme) => {
      counts[scheme] = (counts[scheme] ?? 0) + 1;
      return true;
    };

    let clockNow = 1_000_000;
    const { probeAll } = createInstalledAgentsProbe({ probe: probeFn, now: () => clockNow });

    await probeAll();
    clockNow += 1000;
    await probeAll();
    clockNow += 58_000;
    await probeAll();

    expect(counts).toEqual({ claude: 1, codex: 1, cursor: 1 });
  });

  test('calls after TTL expiration trigger re-probe', async () => {
    const counts: Record<string, number> = {};
    const probeFn = async (scheme: InstalledAgentScheme) => {
      counts[scheme] = (counts[scheme] ?? 0) + 1;
      return true;
    };

    let clockNow = 0;
    const { probeAll } = createInstalledAgentsProbe({ probe: probeFn, now: () => clockNow });

    await probeAll();
    clockNow += INSTALLED_AGENTS_CACHE_TTL_MS + 1;
    await probeAll();

    expect(counts).toEqual({ claude: 2, codex: 2, cursor: 2 });
  });

  test('concurrent calls coalesce into a single probe per scheme', async () => {
    const counts: Record<string, number> = {};
    const probeFn = async (scheme: InstalledAgentScheme) => {
      counts[scheme] = (counts[scheme] ?? 0) + 1;
      await wait(0);
      return true;
    };
    const { probeAll } = createInstalledAgentsProbe({ probe: probeFn });
    await Promise.all([probeAll(), probeAll(), probeAll(), probeAll(), probeAll()]);
    expect(counts).toEqual({ claude: 1, codex: 1, cursor: 1 });
  });

  test('probe rejection resolves to false and caches the false for the TTL', async () => {
    let calls = 0;
    const probeFn = async () => {
      calls++;
      throw new Error('probe timeout');
    };
    let clockNow = 0;
    const { probeWithCache } = createInstalledAgentsProbe({
      probe: probeFn,
      now: () => clockNow,
    });
    expect(await probeWithCache('claude')).toBe(false);
    clockNow += 10_000;
    expect(await probeWithCache('claude')).toBe(false);
    expect(calls).toBe(1);
  });

  test('ttlMs override is respected', async () => {
    const counts: Record<string, number> = {};
    const probeFn = async (scheme: InstalledAgentScheme) => {
      counts[scheme] = (counts[scheme] ?? 0) + 1;
      return false;
    };
    let clockNow = 0;
    const { probeWithCache } = createInstalledAgentsProbe({
      probe: probeFn,
      now: () => clockNow,
      ttlMs: 5_000,
    });
    await probeWithCache('cursor');
    clockNow += 5_001;
    await probeWithCache('cursor');
    expect(counts.cursor).toBe(2);
  });
});

describe('createOsProbe', () => {
  type ExecCall = { cmd: string; args: readonly string[] };

  function makeExecFake(responses: Record<string, { err?: Error | null; stdout?: string }>): {
    exec: ExecFileLike;
    calls: ExecCall[];
  } {
    const calls: ExecCall[] = [];
    const exec: ExecFileLike = (file, args, _opts, cb) => {
      calls.push({ cmd: file, args });
      const key = Object.keys(responses).find((k) => k === file) ?? file;
      const resp = responses[key] ?? {};
      queueMicrotask(() => {
        cb(resp.err ?? null, resp.stdout ?? '', '');
      });
    };
    return { exec, calls };
  }

  test('macOS probe uses osascript with app-name mapping per scheme', async () => {
    const { exec, calls } = makeExecFake({ osascript: { stdout: 'com.anthropic.claude' } });
    const probe = createOsProbe('darwin', exec);
    expect(await probe('claude')).toBe(true);
    expect(calls[0]?.cmd).toBe('osascript');
    expect(calls[0]?.args).toEqual(['-e', 'id of app "Claude"']);
  });

  test('macOS probe returns false when every candidate name errors (app not installed)', async () => {
    const err = Object.assign(new Error('exit 1'), { code: 1 });
    const { exec, calls } = makeExecFake({ osascript: { err } });
    const probe = createOsProbe('darwin', exec);
    expect(await probe('codex')).toBe(false);
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });

  test('macOS codex scheme probes only "Codex" — resolved via the app\'s alternate name', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const exec: ExecFileLike = (file, args, _opts, cb) => {
      calls.push({ cmd: file, args });
      queueMicrotask(() => {
        cb(Object.assign(new Error('exit 1'), { code: 1 }), '', '');
      });
    };
    const probe = createOsProbe('darwin', exec);
    expect(await probe('codex')).toBe(false);
    expect(calls.map((c) => c.args)).toEqual([['-e', 'id of app "Codex"']]);
  });

  test('macOS codex scheme resolves on first candidate when "Codex" matches', async () => {
    const { exec, calls } = makeExecFake({ osascript: { stdout: 'com.openai.codex' } });
    const probe = createOsProbe('darwin', exec);
    expect(await probe('codex')).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0]?.args).toEqual(['-e', 'id of app "Codex"']);
  });

  test('Windows probe uses reg query HKCR\\<scheme> (merged user+machine view)', async () => {
    const { exec, calls } = makeExecFake({ reg: {} });
    const probe = createOsProbe('win32', exec);
    expect(await probe('cursor')).toBe(true);
    expect(calls[0]?.cmd).toBe('reg');
    expect(calls[0]?.args).toEqual(['query', 'HKCR\\cursor', '/ve']);
  });

  test('Windows probe returns false when reg query non-zero exit', async () => {
    const err = Object.assign(new Error('exit 1'), { code: 1 });
    const { exec } = makeExecFake({ reg: { err } });
    const probe = createOsProbe('win32', exec);
    expect(await probe('claude')).toBe(false);
  });

  test('Linux probe uses xdg-mime query default x-scheme-handler/<scheme>', async () => {
    const { exec, calls } = makeExecFake({
      'xdg-mime': { stdout: 'anthropic-claude.desktop' },
    });
    const probe = createOsProbe('linux', exec);
    expect(await probe('claude')).toBe(true);
    expect(calls[0]?.cmd).toBe('xdg-mime');
    expect(calls[0]?.args).toEqual(['query', 'default', 'x-scheme-handler/claude']);
  });

  test('Linux probe empty stdout → false', async () => {
    const { exec } = makeExecFake({ 'xdg-mime': { stdout: '' } });
    const probe = createOsProbe('linux', exec);
    expect(await probe('cursor')).toBe(false);
  });

  test('Linux probe whitespace-only stdout → false', async () => {
    const { exec } = makeExecFake({ 'xdg-mime': { stdout: '   \n\t\n' } });
    const probe = createOsProbe('linux', exec);
    expect(await probe('cursor')).toBe(false);
  });

  test('Linux probe exec error → false (conservative default)', async () => {
    const err = Object.assign(new Error('command not found'), { code: 'ENOENT' });
    const { exec } = makeExecFake({ 'xdg-mime': { err } });
    const probe = createOsProbe('linux', exec);
    expect(await probe('claude')).toBe(false);
  });

  test('unknown platform falls back to Linux xdg-mime path', async () => {
    const { exec, calls } = makeExecFake({ 'xdg-mime': { stdout: 'foo.desktop' } });
    const probe = createOsProbe('aix' as NodeJS.Platform, exec);
    expect(await probe('cursor')).toBe(true);
    expect(calls[0]?.cmd).toBe('xdg-mime');
  });
});

async function getWithHostHeader(
  port: number,
  path: string,
  host: string,
): Promise<{ status: number; json: () => Promise<unknown> }> {
  const { request } = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { Host: host } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: async () => JSON.parse(body) });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('GET /v1/local/agents/installed (integration: real HTTP through the local procedure API)', () => {
  let tmpDir: string;
  let served: ServedProcedureRig;
  let port: number;
  let probeCalls: Record<string, number>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'installed-agents-'));
    const contentDir = join(tmpDir, 'content');
    const skillsHome = join(tmpDir, 'home');
    await mkdir(contentDir, { recursive: true });
    await mkdir(skillsHome, { recursive: true });

    probeCalls = {};

    served = await serveProcedureRig({
      contentDir,
      skillsHome,
      agents: {
        installedAgentsCache: createInstalledAgentsProbe({
          probe: async (scheme) => {
            probeCalls[scheme] = (probeCalls[scheme] ?? 0) + 1;
            return scheme === 'claude' || scheme === 'cursor';
          },
        }),
      },
    });
    ({ port } = served);
  });

  afterEach(async () => {
    await served.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  test('GET returns 200 + flat boolean record matching injected probe', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/local/agents/installed`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body).toEqual({ claude: true, codex: false, cursor: true });
  });

  test('3 GETs within cache TTL trigger exactly 1 probe per scheme', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/v1/local/agents/installed`);
      expect(res.status).toBe(200);
    }
    expect(probeCalls).toEqual({ claude: 1, codex: 1, cursor: 1 });
  });

  test('POST has no procedure and answers the route-not-found envelope', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/local/agents/installed`, {
      method: 'POST',
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('allow')).toBeNull();
    expect(await res.json()).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
    expect(probeCalls).toEqual({});
  });

  test('schemes constant is exactly the three product targets', () => {
    expect([...INSTALLED_AGENTS_SCHEMES]).toEqual(['claude', 'codex', 'cursor']);
  });

  test('rejects cross-origin requests (DNS-rebinding / malicious-page defense)', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/local/agents/installed`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'INVALID_ORIGIN' });
    expect(probeCalls).toEqual({});
  });

  test('accepts same-origin browser requests (Origin: http://127.0.0.1)', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/local/agents/installed`, {
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ claude: true, codex: false, cursor: true });
  });

  test('local-web Host: 127.0.0.1 → real probe results', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/local/agents/installed`, {
      headers: { Host: `127.0.0.1:${port}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ claude: true, codex: false, cursor: true });
    expect(probeCalls).toEqual({ claude: 1, codex: 1, cursor: 1 });
  });

  test('a foreign Host is refused at the read gate before the handler', async () => {
    for (const host of ['evil.example:5173', 'example.com:5173', '192.168.1.100:5173']) {
      const res = await getWithHostHeader(port, '/v1/local/agents/installed', host);
      expect(res.status, host).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    }
    expect(probeCalls).toEqual({});
  });
});
