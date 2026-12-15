import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, cpus, freemem, loadavg, release, totalmem } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { FILE_LIST_MAX_LIMIT } from '@inkeep/openknowledge-core/public-api';
import { recheckLocalFiles, type TestServer } from '../../app/tests/integration/test-harness.ts';
import {
  stormError,
  stormObserve,
  stormProcessSample,
} from './crash-storm-observation.test-helper.ts';
import { httpTimeoutSignal } from './http-timeout.ts';
import type { DaemonLogger } from './logger.ts';
import { daemonPublicApi } from './public-api.ts';
import { decodePublication, PUBLICATION_OP_ID } from './publication.ts';

const CAPTURE_BYTE_LIMIT = 8 * 1024 * 1024;
const CAPTURE_RECORD_LIMIT = 16 * 1024 * 1024;
const CAPTURE_ROW_LIMIT = 128;
const ENVIRONMENT_KEYS = [
  'CI',
  'GITHUB_ACTIONS',
  'GITHUB_WORKFLOW',
  'GITHUB_JOB',
  'GITHUB_RUN_ID',
  'GITHUB_RUN_ATTEMPT',
  'GITHUB_SHA',
  'GITHUB_REF',
  'GITHUB_HEAD_REF',
  'GITHUB_BASE_REF',
  'RUNNER_OS',
  'RUNNER_ARCH',
  'RUNNER_NAME',
  'RUNNER_ENVIRONMENT',
  'ImageOS',
  'ImageVersion',
  'VITEST_POOL_ID',
  'VITEST_WORKER_ID',
  'NODE_ENV',
  'UV_THREADPOOL_SIZE',
  'TZ',
];

function seedContent(docName: string): string {
  return `# ${docName}\n\nseed\n`;
}

function bytes(value: Uint8Array, expected?: Buffer) {
  const buffer = Buffer.from(value);
  return {
    byteLength: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    base64: buffer.subarray(0, CAPTURE_BYTE_LIMIT).toString('base64'),
    omittedBytes: Math.max(0, buffer.length - CAPTURE_BYTE_LIMIT),
    ...(expected !== undefined && { matchesExpected: buffer.equals(expected) }),
  };
}

function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry === 'bigint') return entry.toString();
    if (entry instanceof Uint8Array) return bytes(entry);
    return entry;
  });
}

function boundedRows<T>(rows: readonly T[]) {
  return {
    rows: rows.slice(0, CAPTURE_ROW_LIMIT),
    truncated: rows.length > CAPTURE_ROW_LIMIT,
    rowCount: rows.length,
  };
}

function artifactValue(value: unknown): unknown {
  const serialized = serialize(value);
  if (Buffer.byteLength(serialized) <= CAPTURE_RECORD_LIMIT) return JSON.parse(serialized);
  const half = Math.floor(CAPTURE_RECORD_LIMIT / 2);
  return {
    status: 'truncated',
    byteLength: Buffer.byteLength(serialized),
    sha256: createHash('sha256').update(serialized).digest('hex'),
    head: serialized.slice(0, half),
    tail: serialized.slice(-half),
  };
}

function fileBytes(path: string, expected: Buffer) {
  return stormObserve(() => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile()) throw new Error(`Not a regular file: ${path}`);
      if (before.size > BigInt(CAPTURE_BYTE_LIMIT))
        throw new Error(`File exceeds diagnostic capture limit: ${before.size} bytes`);
      const content = readFileSync(fd);
      const after = fstatSync(fd, { bigint: true });
      const named = lstatSync(path, { bigint: true });
      return {
        path,
        ...bytes(content, expected),
        inode: after.ino.toString(),
        device: after.dev.toString(),
        mtimeNs: after.mtimeNs.toString(),
        ctimeNs: after.ctimeNs.toString(),
        changedDuringRead:
          before.size !== after.size ||
          before.mtimeNs !== after.mtimeNs ||
          before.ctimeNs !== after.ctimeNs ||
          named.ino !== after.ino ||
          named.dev !== after.dev,
      };
    } finally {
      closeSync(fd);
    }
  });
}

function procFile(path: string) {
  return stormObserve(() => readFileSync(path, 'utf8'));
}

function cgroupSnapshot() {
  const membership = procFile('/proc/self/cgroup');
  const mountinfo = procFile('/proc/self/mountinfo');
  if (membership.status !== 'ok' || mountinfo.status !== 'ok')
    return { status: 'unavailable', membership, mountinfo };
  const group = membership.value
    .split('\n')
    .find((line) => line.startsWith('0::'))
    ?.slice(3);
  const mount = mountinfo.value.split('\n').find((line) => line.includes(' - cgroup2 '));
  if (group === undefined || mount === undefined)
    return {
      status: 'unavailable',
      reason: 'No cgroup v2 mount and membership',
      membership,
      mountinfo,
    };
  const fields = mount.split(' ');
  const decodeMountinfoField = (field: string) =>
    field.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
  const root = fields[3];
  const mountPoint = fields[4];
  if (root === undefined || mountPoint === undefined)
    return { status: 'unavailable', reason: 'Malformed cgroup mount', membership, mountinfo };
  const base = decodeMountinfoField(mountPoint);
  const suffix = relative(decodeMountinfoField(root), group);
  if (suffix === '..' || suffix.startsWith(`..${sep}`))
    return {
      status: 'unavailable',
      reason: 'Membership is outside the visible mount root',
      membership,
      mountinfo,
    };
  let directory = resolve(base, suffix);
  const ancestors: object[] = [];
  for (;;) {
    ancestors.push({
      directory,
      files: Object.fromEntries(
        [
          'cpu.max',
          'cpu.stat',
          'cpu.pressure',
          'memory.current',
          'memory.max',
          'memory.events',
          'memory.pressure',
          'io.stat',
          'io.pressure',
          'pids.current',
          'pids.max',
        ].map((name) => [name, procFile(join(directory, name))]),
      ),
    });
    if (directory === base) break;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return { status: 'ok', membership, mountinfo, ancestors };
}

function resources(paths: readonly string[]) {
  return {
    process: stormObserve(stormProcessSample),
    host: stormObserve(() => ({
      platform: process.platform,
      release: release(),
      arch: process.arch,
      node: process.version,
      versions: process.versions,
      availableParallelism: availableParallelism(),
      cpus: cpus(),
      loadAverage: loadavg(),
      freeMemoryBytes: freemem(),
      totalMemoryBytes: totalmem(),
    })),
    proc: Object.fromEntries(
      [
        '/proc/stat',
        '/proc/loadavg',
        '/proc/meminfo',
        '/proc/pressure/cpu',
        '/proc/pressure/io',
        '/proc/pressure/memory',
      ].map((path) => [path, procFile(path)]),
    ),
    cgroup: stormObserve(cgroupSnapshot),
    disk: paths.map((path) => ({
      path,
      observation: stormObserve(() => statfsSync(path, { bigint: true })),
    })),
  };
}

function registrySnapshot(server: TestServer, docNames: readonly string[]) {
  return stormObserve(() =>
    docNames.map((docName) => ({ docName, lineage: server.readLineage(docName) ?? null })),
  );
}

function custodySnapshot(stateDir: string, workspaceId: string, docNames: readonly string[]) {
  return stormObserve(() => {
    const db = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true, timeout: 0 });
    try {
      db.exec('BEGIN');
      return docNames.map((docName) => ({
        docName,
        mapping: stormObserve(() =>
          boundedRows(
            db
              .prepare(
                'SELECT * FROM doc_mapping WHERE workspace_id = ? AND (doc_id = ? OR rel_path = ?) LIMIT ?',
              )
              .all(workspaceId, docName, `${docName}.md`, CAPTURE_ROW_LIMIT + 1),
          ),
        ),
        pending: stormObserve(() =>
          boundedRows(
            db
              .prepare('SELECT * FROM pending_op WHERE workspace_id = ? AND doc_id = ? LIMIT ?')
              .all(workspaceId, docName, CAPTURE_ROW_LIMIT + 1)
              .map((row) => ({
                ...row,
                publication:
                  row.op_id === PUBLICATION_OP_ID
                    ? stormObserve(() => {
                        if (!(row.payload instanceof Uint8Array))
                          throw new Error('Publication payload is not a SQLite blob');
                        return decodePublication(row.payload);
                      })
                    : { status: 'not-publication' },
              })),
          ),
        ),
        holds: Object.fromEntries(
          ['doc_status', 'quarantine'].map((table) => [
            table,
            stormObserve(() =>
              boundedRows(
                db
                  .prepare(`SELECT * FROM ${table} WHERE workspace_id = ? AND doc_id = ? LIMIT ?`)
                  .all(workspaceId, docName, CAPTURE_ROW_LIMIT + 1),
              ),
            ),
          ]),
        ),
        conflicts: stormObserve(() =>
          boundedRows(
            db
              .prepare(
                'SELECT id, reason, created_seq, resolved_at FROM conflict_record WHERE workspace_id = ? AND doc_id = ? LIMIT ?',
              )
              .all(workspaceId, docName, CAPTURE_ROW_LIMIT + 1),
          ),
        ),
        notices: stormObserve(() =>
          boundedRows(
            db
              .prepare(
                'SELECT * FROM notice WHERE workspace_id = ? AND (doc_id = ? OR doc_id IS NULL) LIMIT ?',
              )
              .all(workspaceId, docName, CAPTURE_ROW_LIMIT + 1),
          ),
        ),
        base: stormObserve(() =>
          boundedRows(
            db
              .prepare('SELECT * FROM base_content WHERE workspace_id = ? AND doc_id = ? LIMIT ?')
              .all(workspaceId, docName, CAPTURE_ROW_LIMIT + 1),
          ),
        ),
        replica: stormObserve(() =>
          boundedRows(
            db
              .prepare(
                'SELECT seq, length(update_bytes) AS byte_length FROM replica WHERE workspace_id = ? AND doc_id = ? LIMIT ?',
              )
              .all(workspaceId, docName, CAPTURE_ROW_LIMIT + 1),
          ),
        ),
      }));
    } finally {
      db.close();
    }
  });
}

function outputCapture() {
  const head: Buffer[] = [];
  const tail: Buffer[] = [];
  let headBytes = 0;
  let tailBytes = 0;
  let totalBytes = 0;
  return {
    add(chunk: Buffer) {
      totalBytes += chunk.length;
      const first = chunk.subarray(0, Math.max(0, CAPTURE_BYTE_LIMIT / 2 - headBytes));
      if (first.length > 0) head.push(Buffer.from(first));
      headBytes += first.length;
      const rest = chunk.subarray(first.length);
      if (rest.length > 0) tail.push(Buffer.from(rest));
      tailBytes += rest.length;
      while (tailBytes > CAPTURE_BYTE_LIMIT / 2) {
        const oldest = tail[0];
        tail.shift();
        const remove = Math.min(oldest.length, tailBytes - CAPTURE_BYTE_LIMIT / 2);
        tailBytes -= remove;
        if (remove < oldest.length) tail.unshift(oldest.subarray(remove));
      }
    },
    snapshot() {
      const headText = Buffer.concat(head).toString('utf8');
      const tailText = Buffer.concat(tail).toString('utf8');
      const lastDiagnosticLine = `${headText}${tailText}`
        .split('\n')
        .slice(0, -1)
        .findLast((line) => line.startsWith('STORM_DIAGNOSTIC '));
      return {
        totalBytes,
        omittedBytes: totalBytes - headBytes - tailBytes,
        head: headText,
        tail: tailText,
        lastDiagnostic:
          lastDiagnosticLine === undefined
            ? { status: 'unavailable', reason: 'No complete child diagnostic record received' }
            : stormObserve((): unknown =>
                JSON.parse(lastDiagnosticLine.slice('STORM_DIAGNOSTIC '.length)),
              ),
      };
    },
  };
}

export function createStormSeedDiagnostics(options: {
  server: TestServer;
  folder: string;
  stateDir: string;
  prefix: string;
  docNames: readonly string[];
  logger: DaemonLogger;
}) {
  const { server, folder, stateDir, prefix, docNames, logger } = options;
  const artifactDir = fileURLToPath(
    new URL(`../test-results/crash-storm/${prefix}/`, import.meta.url),
  );
  const environment = Object.fromEntries(
    ENVIRONMENT_KEYS.map((key) => [key, process.env[key] ?? null]),
  );
  const baseline = resources([server.contentDir, folder, stateDir]);
  const stdout = outputCapture();
  const stderr = outputCapture();
  const lifecycle: object[] = [];
  let child: ChildProcess | undefined;
  let retaining = false;
  let captured = false;

  const publish = (name: string, record: object): void => {
    const persisted = stormObserve(() => {
      mkdirSync(artifactDir, { recursive: true });
      const path = join(artifactDir, `${name}.json`);
      writeFileSync(path, serialize(artifactValue(record)));
      return path;
    });
    const emitted = stormObserve(() => {
      const serialized = artifactValue(record);
      logger.error({ phase: 'seed-diagnostic', name, persisted, record: serialized });
    });
    if (emitted.status === 'unavailable')
      stormObserve(() =>
        writeFileSync(join(artifactDir, `${name}-log-error.json`), serialize(emitted)),
      );
  };

  const childSnapshot = () => {
    const held = child;
    return {
      at: new Date().toISOString(),
      pid: held?.pid ?? null,
      exitCode: held?.exitCode ?? null,
      signalCode: held?.signalCode ?? null,
      lifecycle: [...lifecycle],
      stdout: stdout.snapshot(),
      stderr: stderr.snapshot(),
      proc:
        held?.pid === undefined || held.exitCode !== null || held.signalCode !== null
          ? { status: 'unavailable', reason: 'No live held child' }
          : Object.fromEntries(
              ['stat', 'status', 'io', 'cgroup'].map((name) => [
                name,
                procFile(`/proc/${held.pid}/${name}`),
              ]),
            ),
    };
  };

  return {
    attach(heldChild: ChildProcess) {
      child = heldChild;
      lifecycle.push({ at: new Date().toISOString(), phase: 'spawn', pid: child.pid });
      child.stdout?.on('data', (chunk: Buffer) => stdout.add(chunk));
      child.stderr?.on('data', (chunk: Buffer) => stderr.add(chunk));
      child.on('error', (error) =>
        lifecycle.push({
          at: new Date().toISOString(),
          phase: 'error',
          error: stormError(error),
        }),
      );
      child.on('exit', (code, signal) =>
        lifecycle.push({ at: new Date().toISOString(), phase: 'exit', code, signal }),
      );
      child.on('close', (code, signal) => {
        lifecycle.push({ at: new Date().toISOString(), phase: 'close', code, signal });
        if (retaining) stormObserve(() => publish('child-closed', childSnapshot()));
      });
    },
    async capture(error: unknown, signal: AbortSignal) {
      if (captured) return;
      captured = true;
      retaining = true;
      const failureAt = new Date().toISOString();
      const childAtFailure = childSnapshot();
      const documents = docNames.map((docName) => {
        const expected = Buffer.from(seedContent(docName));
        return {
          docName,
          expected: bytes(expected),
          sourceDisk: fileBytes(join(server.contentDir, `${docName}.md`), expected),
          destination: fileBytes(join(folder, `${docName}.md`), expected),
        };
      });
      const custody = custodySnapshot(stateDir, `ws-${prefix}`, docNames);
      const registry = registrySnapshot(server, docNames);
      const table = documents.map((document) => ({
        ...document,
        registry:
          registry.status === 'ok'
            ? {
                ...registry,
                value: registry.value.filter((row) => row.docName === document.docName),
              }
            : registry,
        custody:
          custody.status === 'ok'
            ? {
                ...custody,
                value: custody.value.filter((row) => row.docName === document.docName),
              }
            : custody,
      }));
      const localRecord = {
        failureAt,
        error: stormError(error),
        wait: {
          phase: 'seed-convergence',
          timeoutMs: 30_000,
          oracle: 'all five destination files equal their seed strings',
        },
        lane: { baseUrl: server.baseUrl, cwd: process.cwd(), environment },
        baseline,
        failureResources: resources([server.contentDir, folder, stateDir]),
        child: childAtFailure,
      };
      publish('local-before-probes', { ...localRecord, documents: table });

      const probeSignal = AbortSignal.any([signal, httpTimeoutSignal()]);
      const api = daemonPublicApi(server.baseUrl);
      const probe = async <T>(deadline: AbortSignal, read: () => Promise<T>) => {
        const at = new Date().toISOString();
        const started = performance.now();
        try {
          deadline.throwIfAborted();
          const value = await read();
          return { status: 'ok' as const, at, elapsedMs: performance.now() - started, value };
        } catch (probeError) {
          return {
            status: 'unavailable' as const,
            at,
            elapsedMs: performance.now() - started,
            error: stormError(probeError),
          };
        }
      };
      const [listing, served] = await Promise.all([
        probe(probeSignal, async () => {
          const answer = await api.client.brains.files.list(
            {
              params: { brainId: api.projectId },
              query: { recursive: true, kind: ['document'], limit: FILE_LIST_MAX_LIMIT },
            },
            { signal: probeSignal },
          );
          if (answer.status !== 200) throw new Error(`the listing answered ${answer.status}`);
          const page = answer.body;
          return {
            complete: page.nextCursor === null,
            nextCursor: page.nextCursor,
            etag: answer.headers.etag ?? null,
            totalOnPage: page.items.length,
            items: page.items.filter((item) =>
              docNames.some((docName) => item.path === `${docName}.md`),
            ),
          };
        }),
        Promise.all(
          docNames.map(async (docName) => ({
            docName,
            result: await probe(probeSignal, async () => {
              const result = await api.client.brains.documents.content.lookup(
                { brainId: api.projectId, path: `${docName}.md` },
                { signal: probeSignal },
              );
              return {
                document: result.document,
                content: bytes(Buffer.from(result.content), Buffer.from(seedContent(docName))),
              };
            }),
          })),
        ),
      ]);
      const servedAt = new Date().toISOString();
      const afterProbes = childSnapshot();
      const registryAfterProbes = registrySnapshot(server, docNames);
      const childProgress = (snapshot: ReturnType<typeof childSnapshot>) => ({
        at: snapshot.at,
        exitCode: snapshot.exitCode,
        signalCode: snapshot.signalCode,
        lifecycleAfterFailure: snapshot.lifecycle.slice(childAtFailure.lifecycle.length),
        stdoutTotalBytes: snapshot.stdout.totalBytes,
        stderrTotalBytes: snapshot.stderr.totalBytes,
        ...(snapshot.stdout.totalBytes !== childAtFailure.stdout.totalBytes && {
          lastDiagnostic: snapshot.stdout.lastDiagnostic,
        }),
        proc: snapshot.proc,
      });
      const recheckSignal = AbortSignal.any([signal, httpTimeoutSignal()]);
      const recheckPass = { requested: false, settled: false };
      const recheckRequest = await probe(recheckSignal, () => {
        recheckPass.requested = true;
        return Promise.race([
          recheckLocalFiles(server).finally(() => {
            recheckPass.settled = true;
          }),
          new Promise<never>((_resolve, reject) => {
            recheckSignal.addEventListener('abort', () => reject(recheckSignal.reason), {
              once: true,
            });
          }),
        ]);
      });
      const postRecheckRequest = {
        joinedOrStartedPass: { ...recheckRequest, ...recheckPass },
        registry: registrySnapshot(server, docNames),
        childProgress: childProgress(childSnapshot()),
      };
      const documentsWithServed = table.map((document) => ({
        ...document,
        listed:
          listing.status === 'ok'
            ? listing.value.items.filter((item) => item.path === `${document.docName}.md`)
            : { status: listing.status },
        served: served.find((row) => row.docName === document.docName)?.result ?? null,
      }));
      publish('seed-failure', {
        ...localRecord,
        servedAt,
        requestId: api.requestId,
        listing:
          listing.status === 'ok'
            ? { ...listing, value: { ...listing.value, items: undefined } }
            : listing,
        documents: documentsWithServed,
        registryAfterProbes,
        childAfterProbes: childProgress(afterProbes),
        postRecheckRequest,
        failureClasses: {
          discovery: { registry: registry.status, listing: listing.status },
          transport: {
            served: documentsWithServed.map((document) => ({
              docName: document.docName,
              status: document.served?.status ?? null,
            })),
            childHttpErrors: [childAtFailure.stdout.head, childAtFailure.stdout.tail]
              .join('')
              .split('\n')
              .filter(
                (line) =>
                  line.startsWith('STORM_DIAGNOSTIC ') && line.includes('"kind":"http-error"'),
              ).length,
          },
          downloadPublication: documentsWithServed.map((document) => ({
            docName: document.docName,
            sourceDisk: document.sourceDisk.status,
            destination: document.destination.status,
            custody: document.custody.status,
          })),
          byteMismatch: documentsWithServed.map((document) => ({
            docName: document.docName,
            sourceMatchesExpected: document.sourceDisk.value?.matchesExpected ?? null,
            destinationMatchesExpected: document.destination.value?.matchesExpected ?? null,
            servedMatchesExpected: document.served?.value?.content.matchesExpected ?? null,
          })),
        },
      });
    },
  };
}
