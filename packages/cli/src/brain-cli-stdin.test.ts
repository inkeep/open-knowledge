import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CLI_IDENTITIES,
  MACHINE_ID_FILENAME,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core/brain-discovery';
import { getLogger as nodeLogger } from '@inkeep/openknowledge-server';
import { withOperationTracing } from '@inkeep/openknowledge-server/operation-tracing';
import { getLogger, setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, expect, test, vi } from 'vitest';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from './background-host/testing/local-folder-brain.test-helper.ts';
import { brainCliSubprocesses } from './brain/subprocess.test-helper.ts';

const { runBrainCliProcess: run } = brainCliSubprocesses();

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'ok-i-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  await mkdir(join(home, OPENKNOWLEDGE_DIR));
  await writeFile(join(home, OPENKNOWLEDGE_DIR, MACHINE_ID_FILENAME), 'us012-fixture-machine\n');
  const stateRoot = join(home, CLI_IDENTITIES.cloud.stateDirectory);
  const brain = await createLocalFolderBrain('input', { stateRoot });
  const host = await startFolderBrainHost(brain, { stateRoot });
  cleanups.push(() => host.close());
  return { home, host, project: brain };
}

function readDocument(host: { readonly url: string }, name: string) {
  return fetch(
    `${host.url}/v1/brains/local/documents/content?path=${encodeURIComponent(`${name}.md`)}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
}

test('explicit fd0 preserves exact Unicode text in the actual SQLite document', async () => {
  const { home, host } = await fixture();
  const text = `\uFEFF${'a'.repeat(9001)}é\r\n🧭\r\n`;
  const result = await run(
    home,
    ['exec', '-i', '--brain', 'projects/input', 'cat > captured.md'],
    {},
    home,
    Buffer.from(text),
  );
  expect(result.code, result.err).toBe(0);
  const response = await readDocument(host, 'captured');
  expect(response.status).toBe(200);
  expect((await response.json()).content).toBe(text);
});

const inputSessionEnv = { OK_AGENT_NAME: 'input-test', OK_CONNECTION_ID: 'input-session' };

test('cat and tee store exact text and changed stdin is not a duplicate', async () => {
  const { home, host } = await fixture();
  for (const command of ['cat > exact.md', 'tee exact.md > /dev/null']) {
    for (const text of [`${'a'.repeat(9001)}é`, '\uFEFFsecond\r\n🧭\r\n']) {
      const result = await run(
        home,
        ['exec', '-i', '--json', '--brain', 'projects/input', command],
        inputSessionEnv,
        home,
        Buffer.from(text),
      );
      expect(result.code, result.err).toBe(0);
      expect(JSON.parse(result.out)).not.toHaveProperty('duplicateOf');
      const response = await readDocument(host, 'exact');
      expect((await response.json()).content).toBe(text);
    }
  }
});

test('heredoc input takes precedence over piped stdin', async () => {
  const { home, host } = await fixture();
  const control = `${'a'.repeat(9001)}é\n`;
  const heredoc = await run(
    home,
    [
      'exec',
      '-i',
      '--brain',
      'projects/input',
      `cat > heredoc.md <<'END_INPUT'\n${control}END_INPUT`,
    ],
    inputSessionEnv,
    home,
    Buffer.from('unused-pipe'),
  );
  expect(heredoc.code, heredoc.err).toBe(0);
  expect((await (await readDocument(host, 'heredoc')).json()).content).toBe(control);
});

test('identical piped stdin reports a duplicate only on the second run', async () => {
  const { home } = await fixture();
  const command = 'cat > same.md';
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await run(
      home,
      ['exec', '-i', '--json', '--brain', 'projects/input', command],
      inputSessionEnv,
      home,
      Buffer.from('same'),
    );
    expect(result.code, result.err).toBe(0);
    expect(Boolean(JSON.parse(result.out).duplicateOf)).toBe(attempt === 1);
  }
});

test('empty opt-in and omitted stdin have distinct identities without changing ordinary commands', async () => {
  const { home } = await fixture();
  const env = { OK_CONNECTION_ID: 'empty-input' };
  const command = 'printf marker > empty.md; cat >> empty.md';
  const absent = await run(home, ['exec', '--json', '--brain', 'projects/input', command], env);
  const empty = await run(
    home,
    ['exec', '-i', '--json', '--brain', 'projects/input', command],
    env,
    home,
    Buffer.alloc(0),
  );
  expect(absent.code, absent.err).toBe(0);
  expect(empty.code, empty.err).toBe(0);
  expect(JSON.parse(empty.out)).not.toHaveProperty('duplicateOf');
});

test('7 MiB ASCII passes while raw and serialized oversize cannot reach a running host', async () => {
  const { home, host } = await fixture();
  const accepted = await run(
    home,
    ['exec', '-i', '--brain', 'projects/input', 'wc -c'],
    {},
    home,
    Buffer.alloc(7 * 1024 * 1024, 'a'),
  );
  expect(accepted.code, accepted.err).toBe(0);
  expect(accepted.out.trim()).toBe(String(7 * 1024 * 1024));
  for (const input of [Buffer.alloc(9 * 1024 * 1024, 'a'), Buffer.alloc(5 * 1024 * 1024, '\n')]) {
    const result = await run(
      home,
      ['exec', '-i', '--brain', 'projects/input', 'echo ran > refused.md; wc -c'],
      {},
      home,
      input,
    );
    expect(result.code, result.err).toBe(64);
    expect(result.err).toContain('request-too-large:');
  }
  const refused = await readDocument(host, 'refused');
  expect(refused.status).toBe(404);
  expect(await refused.json()).toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'document' },
  });
});

test('malformed and NUL input are refused locally without echoing private bytes or running', async () => {
  const { home, host } = await fixture();
  const sentinel = 'US012_PRIVATE_INPUT_SENTINEL';
  for (const bytes of [[0xc3, 0x28], [0xf0, 0x9f], [0]]) {
    const result = await run(
      home,
      ['exec', '-i', '--brain', 'projects/input', 'cat > invalid.md'],
      {},
      home,
      [Buffer.from(sentinel), ...bytes.map((byte) => Uint8Array.of(byte))],
    );
    expect(result.code, result.err).toBe(64);
    expect(result.err).toContain('invalid-stdin:');
    expect(result.out + result.err).not.toContain(sentinel);
  }
  const invalid = await readDocument(host, 'invalid');
  expect(invalid.status).toBe(404);
  expect(await invalid.json()).toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'document' },
  });
});

test('an actual socket fd0 is left unread and open without the opt-in flag', async () => {
  const { home } = await fixture();
  const server = createServer({ pauseOnConnect: true });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing socket fixture');
  const accepted = new Promise<Socket>((done) => server.once('connection', done));
  const writer = connect(address.port, '127.0.0.1');
  const input = await accepted;
  cleanups.push(async () => {
    writer.destroy();
    input.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const resultPromise = run(
    home,
    ['exec', '--brain', 'projects/input', 'printf ordinary'],
    {},
    home,
    input,
  );
  writer.write('UNCONSUMED_SOCKET_BYTES');
  const result = await resultPromise;
  expect(result).toEqual({ code: 0, out: 'ordinary', err: '' });
  expect(writer.destroyed).toBe(false);
  const remaining = new Promise<Buffer>((done) => input.once('data', done));
  input.resume();
  expect((await remaining).toString()).toBe('UNCONSUMED_SOCKET_BYTES');
});

test('actual captured stdin stays out of CLI errors, host logs, spans and command metadata', async () => {
  const logs: unknown[] = [];
  const spans: unknown[] = [];
  setRuntimeLoggerFactory((name) => {
    const record = (fields: unknown, message: string) => {
      logs.push({ name, fields, message });
    };
    return { error: record, warn: record, info: record, debug: record };
  });
  cleanups.push(async () => {
    setRuntimeLoggerFactory(nodeLogger);
  });
  getLogger('us012-control').warn({}, 'capture-control');
  const {
    home,
    project: brain,
    host,
  } = await withOperationTracing(
    {
      startActiveSpan(name, callback) {
        spans.push({ name });
        return callback({
          setAttribute(key, value) {
            spans.push({ key, value });
          },
          recordException(error) {
            spans.push({ error });
          },
          end() {},
        });
      },
    },
    fixture,
  );
  const sentinel = 'US012_PERSISTED_PRIVATE_STDIN_SENTINEL';
  const outputs = [];
  for (const command of ['cat > private.md', `cat > /${OPENKNOWLEDGE_DIR}/refused.md`]) {
    const result = await run(
      home,
      ['exec', '-i', '--json', '--brain', 'projects/input', command],
      {},
      home,
      Buffer.from(sentinel),
    );
    expect(result.code, result.err).toBe(command.includes(`/${OPENKNOWLEDGE_DIR}/`) ? 65 : 0);
    outputs.push(result);
  }
  const stored = await readDocument(host, 'private');
  expect((await stored.json()).content).toBe(sentinel);
  expect(logs.length).toBeGreaterThan(0);
  expect(spans).toContainEqual({ name: 'exec.execute' });
  const db = new DatabaseSync(brain.databasePath, { readOnly: true });
  try {
    const metadata = db.prepare('SELECT summary FROM doc_updates').all();
    expect(metadata.length).toBeGreaterThan(0);
    expect(JSON.stringify({ logs, spans, metadata, outputs })).not.toContain(sentinel);
  } finally {
    db.close();
  }
});
