import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, assert, expect, inject, test } from 'vitest';
import type {} from '../../../../../test-support/test-home.ts';
import { workerContentRequestLog } from './worker-content-requests.ts';

const RECORDER = join(import.meta.dirname, 'worker-content-request-recorder.cjs');
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error: unknown) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'recorder test cleanup failed');
});

function scratchRoot(): string {
  const home = inject('okTestHome');
  assert.isDefined(home);
  const root = mkdtempSync(join(home, 'ok-worker-recorder-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function serverArgs(source: string): string[] {
  return ['--require', RECORDER, '--input-type=module', '--eval', source];
}

function serverEnv(contentDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OK_TEST_CONTENT_DIR: contentDir,
    NODE_OPTIONS: '',
    NO_PROXY: '*',
    no_proxy: '*',
  };
}

function serve(source: string, contentDir: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      serverArgs(source),
      { env: serverEnv(contentDir) },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
    const owner = piped(child.stdin, Writable);
    signal.addEventListener('abort', () => owner.end(), { once: true });
    cleanups.push(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      owner.end();
      await exited;
    });
  });
}

function linesOf(contentDir: string): Record<string, unknown>[] {
  return readFileSync(workerContentRequestLog(contentDir), 'utf-8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))
    .sort((left, right) => String(left.id).localeCompare(String(right.id)));
}

function recordsOf(contentDir: string) {
  return linesOf(contentDir)
    .filter((record) => 'before' in record)
    .map((record) => ({ ...record, before: [...(record.before as string[])].sort() }));
}

function answersOf(contentDir: string) {
  return linesOf(contentDir).filter((record) => 'stored' in record);
}

const OWNER_TETHER = `
process.stdin.on('end', () => process.exit(1));
process.stdin.resume();
`;

const OVERLAP_SERVER = `
const contentDir = process.env.OK_TEST_CONTENT_DIR;
const held = [];
let arrived = 0;
const server = createServer((request, response) => {
  response.setHeader('x-request-id', request.headers['x-request-id'] ?? 'server-' + arrived);
  arrived += 1;
  let body = '';
  request.on('data', (chunk) => { body += chunk; });
  request.on('end', () => {
    const write = () => {
      if (request.method === 'POST' && request.url.endsWith('/documents')) {
        const target = join(contentDir, JSON.parse(body).path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, '');
      }
      response.statusCode = 201;
      response.end();
    };
    held.push(write);
    if (held.length === 2 || !request.headers['x-overlap']) held.splice(0).forEach((next) => next());
  });
});
`;

const SERVER = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
${OWNER_TETHER}
${OVERLAP_SERVER}
server.listen(0, '127.0.0.1', async () => {
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (path, id, overlap) =>
    fetch(origin + '/v1/brains/local/documents', {
      method: 'POST',
      headers: { 'x-request-id': id, ...(overlap ? { 'x-overlap': '1' } : {}) },
      body: JSON.stringify({ path }),
    });
  const answers = [];
  answers.push(await post('guard/first.md', 'first', false));
  answers.push(...(await Promise.all([post('guard/a.md', 'overlap-a', true), post('other/b.md', 'overlap-b', true)])));
  answers.push(await fetch(origin + '/v1/brains/local/folders', { method: 'POST', body: '{}' }));
  answers.push(await fetch(origin + '/v1/brains/local/documents'));
  process.stdout.write(JSON.stringify(answers.map((answer) => answer.headers.get('x-request-id'))));
  server.close();
  process.stdin.destroy();
});
`;

test('the worker server records what existed when each page create arrived, keyed by its request id', async ({
  signal,
}) => {
  const root = scratchRoot();
  const contentDir = join(root, 'content');
  mkdirSync(join(contentDir, 'guard'), { recursive: true });
  writeFileSync(join(contentDir, 'guard', 'direct.md'), '# Direct write');

  const stdout = await serve(SERVER, contentDir, signal);

  expect(JSON.parse(stdout)).toEqual(['first', 'overlap-a', 'overlap-b', 'server-3', 'server-4']);
  const documents = '/v1/brains/local/documents';
  expect(recordsOf(contentDir)).toEqual([
    { id: 'first', method: 'POST', path: documents, before: ['guard', 'guard/direct.md'] },
    {
      id: 'overlap-a',
      method: 'POST',
      path: documents,
      before: ['guard', 'guard/direct.md', 'guard/first.md'],
    },
    {
      id: 'overlap-b',
      method: 'POST',
      path: documents,
      before: ['guard', 'guard/direct.md', 'guard/first.md'],
    },
  ]);
});

const HEADERS_IN_WRITE_HEAD = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
${OWNER_TETHER}
const contentDir = process.env.OK_TEST_CONTENT_DIR;
const server = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    const id = request.headers['x-shell-id'];
    mkdirSync(join(contentDir, 'guard'), { recursive: true });
    writeFileSync(join(contentDir, 'guard', id + '.md'), '');
    const answer = JSON.stringify({ document: { path: 'guard/' + id + '.md' } });
    if (id === 'shell-object') {
      response.writeHead(201, { 'X-Request-Id': id });
      response.end(answer);
    } else {
      response.writeHead(201, 'Created', ['x-request-id', id]);
      response.write(answer.slice(0, 5));
      response.end(Buffer.from(answer.slice(5)));
    }
  });
});
server.listen(0, '127.0.0.1', async () => {
  const origin = 'http://127.0.0.1:' + server.address().port;
  const ids = [];
  for (const id of ['shell-object', 'shell-array']) {
    const answer = await fetch(origin + '/v1/brains/local/documents', {
      method: 'POST',
      headers: { 'x-shell-id': id },
      body: '{}',
    });
    ids.push(answer.headers.get('x-request-id'));
  }
  process.stdout.write(JSON.stringify(ids));
  server.close();
  process.stdin.destroy();
});
`;

test('the worker server records a page create whose request id is written with the response head', async ({
  signal,
}) => {
  const root = scratchRoot();
  const contentDir = join(root, 'content');
  mkdirSync(contentDir);

  const stdout = await serve(HEADERS_IN_WRITE_HEAD, contentDir, signal);

  expect(JSON.parse(stdout)).toEqual(['shell-object', 'shell-array']);
  const documents = '/v1/brains/local/documents';
  expect(recordsOf(contentDir)).toEqual([
    {
      id: 'shell-array',
      method: 'POST',
      path: documents,
      before: ['guard', 'guard/shell-object.md'],
    },
    { id: 'shell-object', method: 'POST', path: documents, before: [] },
  ]);
  expect(answersOf(contentDir)).toEqual([
    { id: 'shell-array', stored: 'guard/shell-array.md' },
    { id: 'shell-object', stored: 'guard/shell-object.md' },
  ]);
});

const HELD_SERVER = `
import { mkdirSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
${OWNER_TETHER}
${OVERLAP_SERVER}
server.on('request', (request) => {
  request.on('end', () => writeSync(3, 'held ' + request.headers['x-request-id'] + '\\n'));
});
server.listen(0, '127.0.0.1', () => writeSync(3, 'listening ' + server.address().port + '\\n'));
`;

const OWNER = `
import { spawn } from 'node:child_process';

spawn(process.execPath, JSON.parse(process.env.RECORDER_SERVER_ARGS), {
  stdio: ['pipe', 'ignore', 'inherit', 3],
});
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
`;

function piped<T>(stream: unknown, kind: abstract new (...args: never[]) => T): T {
  if (!(stream instanceof kind)) throw new Error('expected a piped stdio stream');
  return stream;
}

function witnessLines(witness: Readable) {
  let text = '';
  witness.setEncoding('utf-8');
  witness.on('data', (chunk: string) => {
    text += chunk;
  });
  const lines = () => text.split('\n').slice(0, -1);
  return {
    ended: once(witness, 'end'),
    lines,
    line: (prefix: string) =>
      new Promise<string>((resolve, reject) => {
        const seek = () => {
          const found = lines().find((line) => line.startsWith(prefix));
          if (found === undefined) return;
          witness.off('data', seek);
          witness.off('end', ended);
          resolve(found);
        };
        const ended = () => reject(new Error(`helper output ended before "${prefix}": ${text}`));
        witness.on('data', seek);
        witness.once('end', ended);
        seek();
      }),
  };
}

function postCreate(port: number, id: string, path: string) {
  const sent = request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/v1/brains/local/documents',
    headers: { 'x-request-id': id, 'x-overlap': '1', connection: 'close' },
  });
  const outcome = new Promise<string>((resolve) => {
    sent.on('response', (answer) => {
      answer.resume();
      resolve('answered ' + answer.statusCode);
    });
    sent.on('error', (error: NodeJS.ErrnoException) => resolve('closed ' + error.code));
  });
  sent.end(JSON.stringify({ path }));
  return outcome;
}

function connectOutcome(port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.on('connect', () => {
      socket.end();
      resolve('accepted');
    });
    socket.on('error', (error: NodeJS.ErrnoException) => resolve('refused ' + error.code));
  });
}

test('a page create server holding an overlapping create stops serving and exits once the worker that started it is gone', async ({
  signal,
}) => {
  const root = scratchRoot();
  const contentDir = join(root, 'content');
  mkdirSync(join(contentDir, 'guard'), { recursive: true });
  writeFileSync(join(contentDir, 'guard', 'direct.md'), '# Direct write');

  const owner = spawn(process.execPath, ['--input-type=module', '--eval', OWNER], {
    env: {
      ...serverEnv(contentDir),
      RECORDER_SERVER_ARGS: JSON.stringify(serverArgs(HELD_SERVER)),
    },
    stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
  });
  const ownerInput = piped(owner.stdin, Writable);
  signal.addEventListener('abort', () => ownerInput.end(), { once: true });
  let ownerErrors = '';
  piped(owner.stderr, Readable).on('data', (chunk: Buffer) => {
    ownerErrors += chunk.toString('utf-8');
  });
  const witness = witnessLines(piped(owner.stdio[3], Readable));
  let helperGone = false;
  void witness.ended.then(() => {
    helperGone = true;
  });
  cleanups.push(async () => {
    if (owner.exitCode === null && owner.signalCode === null) {
      const exited = once(owner, 'exit');
      ownerInput.end();
      await exited;
    }
    await witness.ended;
  });

  const port = Number((await witness.line('listening ')).slice('listening '.length));
  const heldOutcome = postCreate(port, 'held', 'guard/held.md');
  let heldSettled = false;
  void heldOutcome.then(() => {
    heldSettled = true;
  });
  await witness.line('held held');

  expect(await connectOutcome(port)).toBe('accepted');
  expect({ ownerExit: owner.exitCode, heldSettled, helperGone }).toEqual({
    ownerExit: null,
    heldSettled: false,
    helperGone: false,
  });

  const ownerExit = once(owner, 'exit');
  ownerInput.end();
  expect(await ownerExit).toEqual([0, null]);
  await witness.ended;

  expect(await heldOutcome).toMatch(/^closed /);
  expect(await connectOutcome(port)).toMatch(/^refused /);
  expect(witness.lines()).toEqual([`listening ${port}`, 'held held']);
  expect(existsSync(join(contentDir, 'guard', 'held.md'))).toBe(false);
  expect(readFileSync(join(contentDir, 'guard', 'direct.md'), 'utf-8')).toBe('# Direct write');
  expect(recordsOf(contentDir)).toEqual([]);
  expect(answersOf(contentDir)).toEqual([]);
  expect(ownerErrors).toBe('');
});
