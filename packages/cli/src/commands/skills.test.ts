import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { skillsCommand } from './skills.ts';

const server = vi.hoisted(() => ({ running: false, port: 4100 }));

vi.mock('./lock-state.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lock-state.ts')>();
  return {
    ...actual,
    inspectLock: (...args: Parameters<typeof actual.inspectLock>) =>
      server.running
        ? { status: 'alive', lockPath: 'server.lock', lock: { pid: 4242, port: server.port } }
        : actual.inspectLock(...args),
  };
});

let brainDir: string;

beforeEach(() => {
  brainDir = mkdtempSync(join(tmpdir(), 'ok-skills-import-'));
  vi.spyOn(process, 'cwd').mockReturnValue(brainDir);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  server.running = false;
  server.port = 4100;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
  rmSync(brainDir, { recursive: true, force: true });
});

describe('skills import without a running server', () => {
  test.each([
    ['stable', 'openknowledge'],
    ['beta', 'openknowledge-beta'],
  ])('%s: names %s start as the remedy', async (channel, command) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    const stderr = vi
      .mocked(process.stderr.write)
      .mock.calls.map(([text]) => String(text))
      .join('');
    expect(stderr).toContain('no running OpenKnowledge server for this brain. Start it with');
    expect(stderr).toContain(`${command} start`);
    expect(stderr).toContain(' and retry.\n');
    expect(process.exitCode).toBe(1);
  });
});

describe('skills import', () => {
  function importing(outcome = 'unchanged') {
    server.running = true;
    vi.stubEnv('OK_AGENT_NAME', 'test-agent');
    vi.stubEnv('OK_CONNECTION_ID', 'test-connection');
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ path: new URL(url).pathname, body: JSON.parse(String(init.body)) });
      return Response.json({
        name: 'trip-log',
        outcome,
        path: '.agents/skills/trip-log/SKILL.md',
        description: null,
        hosts: [],
        symlinkedHosts: [],
        forks: [],
        filePaths: [],
        size: null,
        unservableReason: null,
        managed: false,
        origin: null,
        modified: false,
        revertable: false,
        plugin: null,
      });
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    return sent;
  }

  test('a future outcome confirms import once without claiming a specific change', async () => {
    const sent = importing('attached');
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(sent).toHaveLength(1);
    const output = vi.mocked(process.stdout.write).mock.calls.flat().join('');
    expect(output).toContain('Imported');
    expect(output).not.toContain('Saved as');
  });

  test('an import goes to the brain skills import route of the running server', async () => {
    const sent = importing();
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(sent).toEqual([
      { path: '/v1/brains/local/skills/import', body: { source: 'owner/repo' } },
    ]);
  });
});

describe('skills import identity', () => {
  function importing() {
    server.running = true;
    const sent: Headers[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent.push(new Headers(init.headers));
      return Response.json({ name: 'trip-log', outcome: 'unchanged' });
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    return sent;
  }

  test('sends the connection type and the agent session it runs in', async () => {
    vi.stubEnv('OPENKNOWLEDGE_HOSTED_AGENT', undefined);
    vi.stubEnv('OK_AGENT_NAME', 'trip-planner');
    vi.stubEnv('OK_CONNECTION_ID', 'session-7');
    const sent = importing();
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.get('openknowledge-connection-type')).toBe('cli');
    expect(sent[0]?.get('openknowledge-session-name')).toBe('trip-planner');
    expect(sent[0]?.get('openknowledge-session-id')).toBe('session-7');
  });

  test('an agent name a header cannot carry is refused and nothing is imported', async () => {
    vi.stubEnv('OK_AGENT_NAME', 'trip\u0001planner');
    const sent = importing();
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(sent).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});

describe('skills import against a lock port that redirects', () => {
  async function listening(handle: (path: string, res: ServerResponse) => void): Promise<number> {
    const listener = createServer((req, res) => {
      req.resume();
      handle(req.url ?? '', res);
    });
    await new Promise<void>((resolveListen) => listener.listen(0, '127.0.0.1', resolveListen));
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          listener.closeAllConnections();
          listener.close(() => resolveClose());
        }),
    );
    return (listener.address() as AddressInfo).port;
  }

  test('the import is refused on the redirect and nothing is sent off the lock port', async () => {
    const reachedOffPort: string[] = [];
    const offPort = await listening((path, res) => {
      reachedOffPort.push(path);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"name":"planted"}');
    });
    server.port = await listening((path, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${offPort}${path}` }).end();
    });
    server.running = true;
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });

    expect(reachedOffPort).toEqual([]);
    const stderr = stripVTControlCharacters(
      vi
        .mocked(process.stderr.write)
        .mock.calls.map(([text]) => String(text))
        .join(''),
    );
    expect(stderr).toContain('Import result unknown: The answer did not come from the public API.');
    expect(process.exitCode).toBe(1);
  });

  test('a 2xx answer that is not an import result fails and names no imported skill', async () => {
    vi.stubEnv('OK_AGENT_NAME', 'test-agent');
    vi.stubEnv('OK_CONNECTION_ID', 'test-connection');
    server.port = await listening((_path, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('truncated');
    });
    server.running = true;
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });

    const stdout = vi
      .mocked(process.stdout.write)
      .mock.calls.map(([text]) => String(text))
      .join('');
    expect({ stdout, exitCode: process.exitCode }).toEqual({ stdout: '', exitCode: 1 });
  });
});

describe('skills import replies that do not confirm an import', () => {
  function answering(reply: unknown) {
    server.running = true;
    vi.stubEnv('OK_AGENT_NAME', 'test-agent');
    vi.stubEnv('OK_CONNECTION_ID', 'test-connection');
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      sent.push(new URL(url).pathname);
      return Response.json(reply);
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    return sent;
  }

  function output() {
    const read = (stream: NodeJS.WriteStream) =>
      stripVTControlCharacters(
        vi
          .mocked(stream.write)
          .mock.calls.map(([text]) => String(text))
          .join(''),
      );
    return { stdout: read(process.stdout), stderr: read(process.stderr) };
  }

  test('a JSON 200 that is not an import result says the import may have been saved', async () => {
    const sent = answering({ skill: {} });
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(sent).toHaveLength(1);
    expect({ ...output(), exitCode: process.exitCode }).toEqual({
      stdout: '',
      stderr: expect.stringContaining('The skill may already have been saved.'),
      exitCode: 1,
    });
  });

  test('a 503 under a code this build does not know says the import may have been saved', async () => {
    answering({});
    vi.stubGlobal('fetch', async () =>
      Response.json(
        { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.' },
        { status: 503 },
      ),
    );
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect({ ...output(), exitCode: process.exitCode }).toEqual({
      stdout: '',
      stderr: expect.stringContaining('The skill may already have been saved.'),
      exitCode: 1,
    });
  });

  test('a --skill value the import contract refuses names the argument and sends nothing', async () => {
    const sent = answering({});
    await skillsCommand().parseAsync(['import', 'owner/repo', '--skill', 'x'.repeat(201)], {
      from: 'user',
    });
    expect(sent).toEqual([]);
    expect(output().stderr).toMatch(/Import failed: skill: /);
    expect(process.exitCode).toBe(1);
  });
});
