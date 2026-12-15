import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BRAIN_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterAll, afterEach, assert, beforeAll, expect, test, vi } from 'vitest';
import {
  bootFolderHostRig,
  type FolderHostRig,
} from '../../../node-sqlite-host/src/folder-host-rig.test-helper.ts';
import { collectBundle } from '../diagnose/bundle.ts';
import { createLocalBrains } from '../mcp/brain/local-brains.ts';
import { inspectLock } from './lock-state.ts';
import { skillsCommand } from './skills.ts';
import { probeCollabClients } from './stop.ts';

let own: FolderHostRig;
let other: FolderHostRig;

beforeAll(async () => {
  own = await bootFolderHostRig({ 'hello.md': '# Own brain\n' });
  other = await bootFolderHostRig();
  await Promise.all([own.host.opening, other.host.opening]);
});

afterAll(async () => {
  await other?.close();
  await own?.close();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function respondFrom(answering: FolderHostRig, send = fetch): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.port).toBe(String(own.port));
    expect(request.headers.get(BRAIN_ID_HEADER)).toBe(own.host.localBrain.project.projectId);
    return send(new Request(new URL(url.pathname + url.search, answering.url), request));
  };
}

test("skills import names the lock's brain and a different server refuses the import", async ({
  onTestFinished,
}) => {
  const brainId = own.host.localBrain.project.projectId;
  expect(inspectLock(own.host.lockDir, 'server')).toMatchObject({
    status: 'alive',
    lock: { brainId },
  });
  const savedExit = process.exitCode;
  onTestFinished(() => {
    process.exitCode = savedExit;
  });
  vi.spyOn(process, 'cwd').mockReturnValue(own.folder);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const send = globalThis.fetch;
  let answering = other;
  const sent: (string | null)[] = [];
  let importedPath: string | undefined;
  mkdirSync(join(own.folder, '.claude', 'skills'), { recursive: true });
  const skill = '---\nname: tool\ndescription: Test skill.\n---\n# Tool\n';
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === 'https://skills.sh/api/download/acme/tools/tool')
      return Response.json({ files: [{ path: 'SKILL.md', contents: skill }], hash: 'test' });
    const header = request.headers.get(BRAIN_ID_HEADER);
    sent.push(header);
    const response = await respondFrom(answering, send)(input, init);
    if (response.ok) importedPath = (await response.clone().json()).skill?.path;
    return response;
  });

  const args = ['import', 'acme/tools', '--skill', 'tool'];
  await skillsCommand().parseAsync(args, { from: 'user' });
  expect(sent).toEqual([brainId]);
  expect(process.exitCode).toBe(1);
  expect(stderr.mock.calls.map(([line]) => line).join('')).toMatch(
    /Import failed:.*different brain/,
  );
  process.exitCode = 0;
  answering = own;
  await skillsCommand().parseAsync(args, { from: 'user' });
  expect(process.exitCode, stderr.mock.calls.map(([line]) => line).join('')).toBe(0);
  expect(stdout.mock.calls.map(([line]) => line).join('')).toContain('Imported');
  assert.isString(importedPath);
  expect(await own.host.settleProjection(5000)).toBe(true);
  expect(readFileSync(join(own.folder, importedPath), 'utf8')).toBe(skill);
  expect(existsSync(join(other.folder, importedPath))).toBe(false);
});

test('the stop check counts clients only on its own server', async () => {
  expect(await probeCollabClients(own.host.lockDir)).toBe(0);
  const send = respondFrom(other);
  const statuses: number[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const answer = await send(input, init);
    statuses.push(answer.status);
    return answer;
  });
  expect(await probeCollabClients(own.host.lockDir)).toBeNull();
  expect(statuses).toEqual([421]);
});

test('the diagnostic bundle skips metrics when another brain answers', async ({
  onTestFinished,
}) => {
  const bundle = async () => {
    const result = await collectBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: own.folder,
    });
    onTestFinished(result.cleanup);
    return join(result.stagingDir, 'state');
  };
  const metrics = ['agent-presence.json', 'agent-effects.json', 'watcher-recent.jsonl'];
  const matching = await bundle();
  for (const name of metrics) expect(existsSync(join(matching, name)), name).toBe(true);
  vi.stubGlobal('fetch', respondFrom(other));
  const refused = await bundle();
  const status = readFileSync(join(refused, 'server-status.txt'), 'utf8');
  for (const name of metrics) {
    expect(existsSync(join(refused, name)), name).toBe(false);
    expect(status).toContain(
      `skipped ${name.split('.')[0]}: :${own.port} answered 421 MISDIRECTED_REQUEST`,
    );
  }
});

test('the gateway probe names the selected brain even when the lock names another', async () => {
  const probeHeaders: (string | null)[] = [];
  async function read(brainId: string) {
    const brains = createLocalBrains({
      discover: () => [
        {
          kind: 'imported',
          scope: 'this-device',
          alias: 'notes',
          projectId: brainId,
          directory: own.host.localBrain.project.stateDirectory,
          databasePath: join(own.host.localBrain.project.stateDirectory, 'project.sqlite'),
          contentRoot: own.folder,
          projectRoot: own.folder,
          lockDir: own.host.lockDir,
        },
      ],
      keepalive: false,
      log: () => undefined,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.headers.get('mcp-method') !== 'tools/call') {
          probeHeaders.push(request.headers.get(BRAIN_ID_HEADER));
          expect(request.headers.get(BRAIN_ID_HEADER)).toBe(brainId);
        }
        return fetch(request);
      },
    });
    try {
      const [target] = await brains.list();
      return await brains.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'cat hello.md' },
        signal: new AbortController().signal,
      });
    } finally {
      await brains.close();
    }
  }
  const expected = other.host.localBrain.project.projectId;
  const refused = await read(expected);
  expect(probeHeaders).toEqual([expected]);
  expect(JSON.stringify(refused.content)).toContain('host-mismatch');
  const matching = await read(own.host.localBrain.project.projectId);
  expect(matching.isError).not.toBe(true);
  expect(JSON.stringify(matching.content)).toContain('Own brain');
});
