import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { OK_HOSTED_AGENT_ENV } from '@inkeep/openknowledge-core';
import { readGatewayDiscovery } from '@inkeep/openknowledge-core/server';
import type { ImportedLocalBrain } from '@inkeep/openknowledge-local-brain';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ts as TypeScript } from 'ts-morph';
import { afterEach, beforeEach, expect, type TestContext, test, vi } from 'vitest';
import { buildManagedServerEntry } from '../../commands/editors.ts';
import {
  directUrlCall,
  type HarnessEntry,
  type HarnessSession,
  installFakeCloudApp,
  startHarnessSession,
} from '../testing/harness-simulator.test-helper.ts';
import {
  CLI_ENTRY,
  createHostHome,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';

let hostHome: HostHome;
let cloudWrapper: string;
let sessions: HarnessSession[];
let hosts: HostProcess[];
let diagnosticCleanup: (() => Promise<void>)[];
let transportJoins: ((ownerDeadline: number) => Promise<void>)[];

const runs = process.platform === 'darwin';

function cloudEntry(): HarnessEntry {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  try {
    return buildManagedServerEntry({ platformName: process.platform }) as unknown as HarnessEntry;
  } finally {
    vi.unstubAllEnvs();
  }
}

async function session() {
  const env = Object.fromEntries(
    Object.entries(hostHome.env).filter(
      (entry): entry is [string, string] =>
        entry[0] !== OK_HOSTED_AGENT_ENV && entry[1] !== undefined,
    ),
  );
  const started = await startHarnessSession(cloudEntry(), { cwd: hostHome.home, env });
  sessions.push(started);
  return started;
}

async function startHost() {
  const host = startHostProcess(hostHome);
  hosts.push(host);
  const { discovery, control } = await host.confirmed();
  control.close();
  return { host, discovery };
}

import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';

let notes: ImportedLocalBrain;

const exec = { brain: 'projects/notes', command: 'ls' };

beforeEach(async () => {
  hostHome = createHostHome();
  sessions = [];
  hosts = [];
  diagnosticCleanup = [];
  transportJoins = [];
  cloudWrapper = installFakeCloudApp(hostHome.home, CLI_ENTRY);
  notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
});

afterEach(async () => {
  const hookDeadline = performance.now() + STOP_HOST_AND_SERVERS_HOOK_MS;
  const closeFailures: unknown[] = [];
  const recordFailure = (error: unknown) => {
    closeFailures.push(error);
  };
  for (const release of diagnosticCleanup) await release().catch(recordFailure);
  for (const started of sessions) await started.close().catch(() => undefined);
  const stopFailed = await stopHostAndServers(hostHome.paths, [notes.lockDir]).then(
    () => false,
    (error: unknown) => {
      recordFailure(error);
      return true;
    },
  );
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  for (const joinClose of transportJoins) await joinClose(hookDeadline).catch(recordFailure);
  if (stopFailed)
    recordFailure(
      new Error(
        `The graceful stop did not finish, so the scratch home was kept at ${hostHome.home}.`,
      ),
    );
  else {
    try {
      hostHome.remove();
    } catch (error) {
      recordFailure(error);
    }
  }
  if (closeFailures.length > 0) throw new AggregateError(closeFailures, 'Harness cleanup failed.');
}, STOP_HOST_AND_SERVERS_HOOK_MS);

test.skipIf(!runs)(
  'startup-deadline: the managed Cloud entry finishes initialize and tools/list inside the 1 s optional-server grace',
  async () => {
    const started = await session();
    process.stderr.write(
      `[harness] initialize ${started.initializeMs.toFixed(1)} ms, tools/list received ${started.toolsListMs.toFixed(1)} ms, SDK resolved ${started.toolsListResolvedMs.toFixed(1)} ms\n`,
    );
    expect(started.toolNames).toContain('exec');
    expect(started.toolsListMs).toBeLessThanOrEqual(1_000);
    expect(readGatewayDiscovery(hostHome.paths)).toBeNull();
  },
  60_000,
);

test.skipIf(!runs)(
  'reconnect: after the agent process dies, a new session reaches the running host at once',
  async () => {
    const { discovery } = await startHost();
    const first = await session();
    expect(await first.call('exec', exec)).not.toContain('"isError":true');
    await first.close();
    const second = await session();
    const started = Date.now();
    expect(await second.call('exec', exec)).not.toContain('"isError":true');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(readGatewayDiscovery(hostHome.paths)?.pid).toBe(discovery.pid);
  },
  120_000,
);

test.skipIf(!runs)(
  'session-reuse: a session keeps working across a host restart without re-initializing',
  async () => {
    const first = await startHost();
    const started = await session();
    expect(await started.call('exec', exec)).not.toContain('"isError":true');
    const { control } = await first.host.confirmed();
    try {
      await control.request('stop');
    } finally {
      control.close();
    }
    await first.host.exited;
    await startHost();
    expect(await started.call('exec', exec)).not.toContain('"isError":true');
    const after = readGatewayDiscovery(hostHome.paths);
    expect(after?.pid).toBeDefined();
    expect(after?.pid).not.toBe(first.discovery.pid);
  },
  120_000,
);

test.skipIf(!runs)(
  'direct URL: a client using /mcp and the token reaches the brain it names; without the token it is refused',
  async () => {
    const { host, discovery } = await startHost();
    const token = host.token();
    const url = new URL('/mcp', discovery.url).toString();
    const call = {
      method: 'tools/call',
      params: { name: 'exec', arguments: { brain: 'projects/notes', command: 'ls' } },
    };
    const ok = await directUrlCall(url, token, call);
    expect(ok.status).toBe(200);
    expect(ok.text).not.toContain('"isError":true');
    expect((await directUrlCall(url, null, call)).status).toBe(401);
  },
  120_000,
);

const DIAGNOSTIC_BYTES = 16 * 1024 * 1024;
const DIAGNOSTIC_BLOCK_BYTES = 16 * 1024;
const DIAGNOSTIC_TIMEOUT_MS = 60_000;
let publishedDiagnosticBytes = 0;
interface ProbeEvent {
  captureId: string;
  sequence: number;
  phase: string;
  pid: number;
  monotonicMs: number;
  epochMs: number;
  held: string | null;
}

function probeEvent(value: unknown): ProbeEvent {
  if (typeof value !== 'object' || value === null)
    throw new Error('Diagnostic event is not an object.');
  const captureId: unknown = Reflect.get(value, 'captureId');
  const sequence: unknown = Reflect.get(value, 'sequence');
  const phase: unknown = Reflect.get(value, 'phase');
  const pid: unknown = Reflect.get(value, 'pid');
  const monotonicMs: unknown = Reflect.get(value, 'monotonicMs');
  const epochMs: unknown = Reflect.get(value, 'epochMs');
  const held: unknown = Reflect.get(value, 'held');
  if (
    typeof captureId !== 'string' ||
    typeof sequence !== 'number' ||
    !Number.isInteger(sequence) ||
    typeof phase !== 'string' ||
    typeof pid !== 'number' ||
    typeof monotonicMs !== 'number' ||
    typeof epochMs !== 'number' ||
    (typeof held !== 'string' && held !== null)
  )
    throw new Error('Diagnostic event has an invalid shape.');
  return { captureId, sequence, phase, pid, monotonicMs, epochMs, held };
}

async function diagnosticController(path: string, captureId: string, signal: AbortSignal) {
  const events: ProbeEvent[] = [];
  const waiting = new Set<() => void>();
  let peer: Socket | undefined;
  let failure: Error | undefined;
  let closed = false;
  const notify = () => {
    for (const wake of waiting) wake();
  };
  const fail = (error: Error) => {
    failure ??= error;
    notify();
  };
  const server = createServer((socket) => {
    if (peer !== undefined || closed) {
      socket.destroy();
      return;
    }
    peer = socket;
    let input = '';
    socket.setEncoding('utf8');
    socket.on('error', fail);
    socket.on('close', () => {
      if (!closed) fail(new Error('Diagnostic controller disconnected.'));
    });
    socket.on('data', (part: string) => {
      input += part;
      if (Buffer.byteLength(input) > DIAGNOSTIC_BLOCK_BYTES) {
        fail(new Error('Diagnostic event exceeded its bound.'));
        socket.destroy();
        return;
      }
      for (;;) {
        const newline = input.indexOf('\n');
        if (newline === -1) break;
        const line = input.slice(0, newline);
        input = input.slice(newline + 1);
        try {
          const event = probeEvent(JSON.parse(line));
          if (
            event.captureId !== captureId ||
            event.sequence !== events.length + 1 ||
            events.length >= 128
          )
            throw new Error('Diagnostic event identity, order or bound mismatch.');
          events.push(event);
          if (/(failed|unavailable|invalid|oversize|deadline)$/.test(event.phase))
            fail(new Error(`Diagnostic child reported ${event.phase}.`));
          notify();
        } catch (error) {
          fail(error instanceof Error ? error : new Error('Diagnostic event unreadable.'));
          socket.destroy();
          return;
        }
      }
    });
  });
  server.on('error', fail);
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      closed = true;
      signal.removeEventListener('abort', abort);
      fail(new Error('Diagnostic controller closed.'));
      if (peer !== undefined && !peer.closed) {
        const ended = new Promise<void>((done) => peer?.once('close', done));
        peer.destroy();
        await ended;
      }
      if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    })());
  const abort = () => {
    void close();
  };
  signal.addEventListener('abort', abort, { once: true });
  const listening = once(server, 'listening', { signal });
  server.listen({ path });
  try {
    await listening;
  } catch (error) {
    await close();
    throw error;
  }
  return {
    events,
    close,
    send(command: 'checkpoint' | 'release') {
      if (peer === undefined || closed)
        throw new Error('Diagnostic controller has no connected peer.');
      peer.write(`${JSON.stringify({ captureId, command })}\n`);
    },
    wait(phase: string): Promise<ProbeEvent> {
      return new Promise((resolve, reject) => {
        const check = () => {
          const event = events.find((candidate) => candidate.phase === phase);
          if (event !== undefined) {
            waiting.delete(check);
            resolve(event);
          } else if (failure !== undefined || signal.aborted) {
            waiting.delete(check);
            reject(failure ?? signal.reason);
          }
        };
        waiting.add(check);
        check();
      });
    },
  };
}

async function publishDiagnostic(captureId: string, role: string, value: unknown) {
  const raw = Buffer.from(JSON.stringify(value));
  if (raw.length + publishedDiagnosticBytes > DIAGNOSTIC_BYTES - DIAGNOSTIC_BLOCK_BYTES)
    throw new Error('Diagnostic publication exceeds its aggregate bound.');
  const encoded = gzipSync(raw).toString('base64');
  const width = DIAGNOSTIC_BLOCK_BYTES / 2;
  const blocks = Math.ceil(encoded.length / width);
  const sha256 = createHash('sha256').update(raw).digest('hex');
  for (let index = 0; index < blocks; index += 1) {
    const record = {
      schemaVersion: 1,
      captureId,
      role,
      index,
      blocks,
      sha256,
      bytes: raw.length,
      data: encoded.slice(index * width, (index + 1) * width),
    };
    await new Promise<void>((resolve, reject) =>
      process.stderr.write(`[pp5-readiness] ${JSON.stringify(record)}\n`, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
  publishedDiagnosticBytes += raw.length;
}

async function publishReadinessEvidence(captureId: string, role: string, evidence: () => unknown) {
  try {
    await publishDiagnostic(captureId, role, evidence());
  } catch (error) {
    process.stderr.write(
      `[pp5-readiness-publication-failed] ${JSON.stringify({ captureId, role, error: error instanceof Error ? error.message : String(error) })}\n`,
    );
  }
}

function diagnosticEnv() {
  const env = Object.fromEntries(
    Object.entries(hostHome.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  delete env.NODE_OPTIONS;
  return env;
}

function shellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function canonicalCatalog(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'object' && item !== null && !Array.isArray(item))
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
    return item;
  });
}

function localBrainModule(root: string, ts: typeof TypeScript) {
  const modules = readdirSync(root)
    .filter((name) => name.endsWith('.mjs'))
    .map((name) => {
      const path = realpathSync(join(root, name));
      const source = readFileSync(path, 'utf8');
      return {
        url: pathToFileURL(path).href,
        sha256: createHash('sha256').update(source).digest('hex'),
        tree: ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS),
      };
    });
  const candidates = modules.filter(({ tree }) => {
    if (
      !tree.statements.every((node) => ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
    )
      return false;
    const names = new Set(
      tree.statements.flatMap((node) =>
        ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)
          ? node.exportClause.elements.map((element) => element.name.text)
          : [],
      ),
    );
    return ['backfillLocalBrainMetadata', 'discoverLocalBrains', 'openLocalBrainRuntime'].every(
      (name) => names.has(name),
    );
  });
  const [target] = candidates;
  if (candidates.length !== 1 || target === undefined)
    throw new Error(`Expected one local-brain export entry, found ${candidates.length}.`);
  return { url: target.url, sha256: target.sha256 };
}

function backendEvaluationPreload(
  load: NodeJS.Require,
  target: { url: string; sha256: string },
  config: { socketPath: string; captureId: string; deadline: number; blockBytes: number },
) {
  const { createConnection }: typeof import('node:net') = load('node:net');
  const { registerHooks }: typeof import('node:module') = load('node:module');
  const { createHash }: typeof import('node:crypto') = load('node:crypto');
  const remainingMs = config.deadline - Date.now();
  if (remainingMs <= 0) throw new Error('Backend probe started after its owner deadline.');
  const socket = createConnection(config.socketPath);
  const connected = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const key = `ok.pp5.backend-evaluation.${config.captureId}`;
  let sequence = 0;
  let held = false;
  let closed = false;
  const emit = (phase: string) => {
    if (!closed)
      socket.write(
        `${JSON.stringify({ captureId: config.captureId, sequence: ++sequence, phase, pid: process.pid, monotonicMs: performance.now(), epochMs: Date.now(), held: held ? 'backend-module' : null })}\n`,
      );
  };
  const prefix = `await globalThis[Symbol.for(${JSON.stringify(key)})]();\n`;
  Reflect.set(globalThis, Symbol.for(key), async () => {
    await connected.promise;
    held = true;
    emit('backend-module-held');
    await released.promise;
  });
  const hook = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== target.url) return result;
      if (result.format !== 'module' || result.source === undefined)
        throw new Error('Backend evaluation probe did not receive an ESM source.');
      const source =
        typeof result.source === 'string'
          ? Buffer.from(result.source)
          : ArrayBuffer.isView(result.source)
            ? Buffer.from(result.source.buffer, result.source.byteOffset, result.source.byteLength)
            : Buffer.from(result.source);
      if (createHash('sha256').update(source).digest('hex') !== target.sha256)
        throw new Error('Backend evaluation probe source identity changed.');
      emit(`backend-source-verified:${target.sha256}`);
      return { ...result, source: Buffer.concat([Buffer.from(prefix), source]) };
    },
  });
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(expiry);
    released.resolve();
    hook.deregister();
    Reflect.deleteProperty(globalThis, Symbol.for(key));
    socket.destroy();
  };
  const expiry = setTimeout(() => {
    emit('backend-controller-deadline');
    close();
  }, remainingMs);
  expiry.unref();
  socket.on('connect', () => {
    emit('controller-connected');
    connected.resolve();
  });
  socket.on('error', (error) => {
    connected.reject(error);
    close();
  });
  socket.on('close', close);
  void connected.promise.catch(() => undefined);
  let input = '';
  socket.setEncoding('utf8');
  socket.on('data', (part: string) => {
    input += part;
    if (Buffer.byteLength(input) > config.blockBytes) {
      emit('backend-controller-oversize');
      close();
      return;
    }
    for (;;) {
      const newline = input.indexOf('\n');
      if (newline === -1) return;
      const line = input.slice(0, newline);
      input = input.slice(newline + 1);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        emit('backend-controller-invalid');
        close();
        return;
      }
      if (
        typeof message !== 'object' ||
        message === null ||
        !('captureId' in message) ||
        message.captureId !== config.captureId ||
        !('command' in message)
      ) {
        emit('backend-controller-invalid');
        close();
        return;
      }
      if (message.command === 'checkpoint') emit('checkpoint');
      else if (message.command === 'release') {
        emit('gate-released');
        held = false;
        released.resolve();
      } else {
        emit('backend-controller-invalid');
        close();
        return;
      }
    }
  });
}

async function observeHeldCatalog(
  handshake: Promise<unknown>,
  ownerDeadline: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const started = performance.now();
  const allowanceMs = (ownerDeadline - started) / 2;
  if (allowanceMs <= 0)
    throw new Error('Held-catalog observation not started: the test lifetime is exhausted.');
  const tripwire = Promise.withResolvers<boolean>();
  const abort = () => tripwire.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => tripwire.resolve(false), allowanceMs);
  try {
    const received = await Promise.race([handshake.then(() => true), tripwire.promise]);
    return { received, allowanceMs, elapsedMs: performance.now() - started };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

async function joinTransportClose(closed: Promise<void>, ownerDeadline: number) {
  const allowanceMs = Math.min(
    STOP_HOST_AND_SERVERS_HOOK_MS,
    (ownerDeadline - performance.now()) / 2,
  );
  if (allowanceMs <= 0)
    throw new Error('Owned readiness transport close not joined: its owner lifetime is exhausted.');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closed,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Owned readiness transport did not close within ${Math.round(allowanceMs)} ms.`,
              ),
            ),
          allowanceMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

for (const schedule of ['early-release', 'held'] as const) {
  test.skipIf(!runs)(
    `startup readiness: ${schedule} backend import completion preserves the first catalog and brain access`,
    async (context: TestContext) => {
      const ownerDeadline = performance.now() + DIAGNOSTIC_TIMEOUT_MS;
      const captureId = randomUUID();
      context.onTestFinished(() =>
        publishReadinessEvidence(captureId, `${schedule}-readiness-test-result`, () => ({
          file: context.task.file.filepath,
          project: context.task.file.projectName ?? null,
          name: context.task.name,
          state: context.task.result?.state ?? 'unknown',
          errors:
            context.task.result?.errors?.map((error) => ({
              name: error.name,
              message: error.message,
            })) ?? [],
        })),
      );
      const { ts } = await import('ts-morph');
      const target = localBrainModule(realpathSync(dirname(CLI_ENTRY)), ts);
      context.signal.throwIfAborted();
      if (ownerDeadline <= performance.now())
        throw new Error('Backend readiness setup exhausted the test lifetime.');
      const config = {
        socketPath: join(hostHome.home, 'backend.sock'),
        captureId,
        deadline: Date.now() + (ownerDeadline - performance.now()),
        blockBytes: DIAGNOSTIC_BLOCK_BYTES,
      };
      const controller = await diagnosticController(config.socketPath, captureId, context.signal);
      diagnosticCleanup.push(controller.close);
      const preload = join(hostHome.home, 'backend-evaluation.cjs');
      const preloadSource = `(${backendEvaluationPreload.toString()})(require, ${JSON.stringify(target)}, ${JSON.stringify(config)});\n`;
      writeFileSync(preload, preloadSource, { flag: 'wx' });
      const wrapperStat = lstatSync(cloudWrapper);
      if (wrapperStat.isSymbolicLink() || !wrapperStat.isFile())
        throw new Error('Backend probe wrapper is not an owned plain file.');
      writeFileSync(
        cloudWrapper,
        `#!/bin/sh\nexec ${shellArgument(process.execPath)} --require ${shellArgument(preload)} ${shellArgument(CLI_ENTRY)} "$@"\n`,
      );
      const entry = cloudEntry();
      const transport = new StdioClientTransport({
        command: entry.command,
        args: [...entry.args],
        cwd: hostHome.home,
        env: diagnosticEnv(),
        stderr: 'pipe',
      });
      const client = new Client({ name: 'harness-simulator', version: '1.0.0' });
      const closed = Promise.withResolvers<void>();
      let transportClosed = false;
      transport.onclose = () => {
        transportClosed = true;
        closed.resolve();
      };
      let releasing: Promise<void> | undefined;
      const release = () =>
        (releasing ??= (async () => {
          await controller.close();
          await client.close();
        })());
      const joinClose = async (deadline: number) => {
        if (!transportClosed) await joinTransportClose(closed.promise, deadline);
      };
      diagnosticCleanup.push(release);
      transportJoins.push(joinClose);
      context.signal.addEventListener('abort', () => void release().catch(() => undefined), {
        once: true,
      });
      let stderr = '';
      let stderrTruncated = false;
      let primary: unknown;
      let cleanupError: string | undefined;
      let stage = 'connect-list';
      let catalog: Awaited<ReturnType<Client['listTools']>> | undefined;
      let brainResult: Awaited<ReturnType<Client['callTool']>> | undefined;
      let probeCatalog: Awaited<ReturnType<Client['listTools']>> | undefined;
      let releasedCatalog: Awaited<ReturnType<Client['listTools']>> | undefined;
      let observation: Awaited<ReturnType<typeof observeHeldCatalog>> | undefined;
      let whileHeld: Promise<Awaited<ReturnType<Client['listTools']>>> | undefined;
      const parentEvents: { phase: string; monotonicMs: number }[] = [];
      const handshake = client.connect(transport).then(async () => {
        catalog = await client.listTools();
        parentEvents.push({ phase: 'first-catalog-received', monotonicMs: performance.now() });
        return catalog;
      });
      const brains = handshake.then(() => {
        parentEvents.push({ phase: 'projects-requested', monotonicMs: performance.now() });
        return client.callTool({ name: 'brains', arguments: {} });
      });
      void handshake.catch(() => undefined);
      void brains.catch(() => undefined);
      transport.stderr?.on('data', (part: Buffer) => {
        if (Buffer.byteLength(stderr) + part.length > DIAGNOSTIC_BLOCK_BYTES)
          stderrTruncated = true;
        if (Buffer.byteLength(stderr) < DIAGNOSTIC_BLOCK_BYTES)
          stderr += part
            .toString('utf8')
            .slice(0, DIAGNOSTIC_BLOCK_BYTES - Buffer.byteLength(stderr));
      });
      try {
        expect((await controller.wait('controller-connected')).pid).toBe(transport.pid);
        await controller.wait(`backend-source-verified:${target.sha256}`);
        expect((await controller.wait('backend-module-held')).held).toBe('backend-module');
        if (schedule === 'held') {
          stage = 'catalog-while-backend-pending';
          whileHeld = handshake.then(async () => {
            probeCatalog = await client.listTools();
            parentEvents.push({ phase: 'catalog-probe-received', monotonicMs: performance.now() });
            return probeCatalog;
          });
          void whileHeld.catch(() => undefined);
          observation = await observeHeldCatalog(whileHeld, ownerDeadline, context.signal);
        }
        controller.send('checkpoint');
        expect((await controller.wait('checkpoint')).held).toBe('backend-module');
        expect(controller.events.some((event) => event.phase === 'gate-released')).toBe(false);
        parentEvents.push({ phase: 'backend-release-requested', monotonicMs: performance.now() });
        controller.send('release');
        await controller.wait('gate-released');
        stage = 'released-real-operations';
        const result = await handshake;
        brainResult = await brains;
        expect(brainResult.isError).not.toBe(true);
        expect(brainResult.structuredContent).toMatchObject({
          brains: expect.arrayContaining([
            expect.objectContaining({ name: 'notes', qualifiedName: 'this-device/notes' }),
          ]),
        });
        expect(result.tools.map((tool) => tool.name)).toContain('exec');
        expect(readGatewayDiscovery(hostHome.paths)).toBeNull();
        stage = 'catalog-after-backend-import-completion';
        releasedCatalog = await client.listTools();
        expect(canonicalCatalog(result)).toBe(canonicalCatalog(releasedCatalog));
        if (schedule === 'held') {
          expect(canonicalCatalog(await whileHeld)).toBe(canonicalCatalog(releasedCatalog));
          stage = 'catalog-independent-of-backend-import-completion';
          expect(
            observation,
            'The first catalog and a fresh tools/list must complete while backend imports remain pending; project access must still succeed after release.',
          ).toMatchObject({ received: true });
        }
        stage = 'passed';
      } catch (error) {
        primary = error;
      } finally {
        try {
          await release();
          await joinClose(ownerDeadline);
        } catch (error) {
          cleanupError = error instanceof Error ? error.message : String(error);
        }
        await Promise.allSettled([handshake, brains, whileHeld]);
        await publishReadinessEvidence(captureId, `${schedule}-readiness`, () => ({
          captureId,
          schedule,
          runId: process.env.GITHUB_RUN_ID ?? null,
          attempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
          testedSha: process.env.GITHUB_SHA ?? null,
          node: process.version,
          target,
          preloadSha256: createHash('sha256').update(preloadSource).digest('hex'),
          cliSha256: createHash('sha256').update(readFileSync(CLI_ENTRY)).digest('hex'),
          observation,
          catalog,
          projectResult: brainResult,
          probeCatalog,
          releasedCatalog,
          events: controller.events,
          parentEvents,
          stage,
          transportClosed,
          stderr,
          stderrTruncated,
          primaryError:
            primary instanceof Error
              ? primary.message
              : primary === undefined
                ? null
                : String(primary),
          cleanupError: cleanupError ?? null,
        }));
      }
      if (primary !== undefined) throw primary;
      expect(cleanupError).toBeUndefined();
      expect(transportClosed).toBe(true);
    },
    DIAGNOSTIC_TIMEOUT_MS,
  );
}
