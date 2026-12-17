import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';
import { unknownRecoveryEvidence } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import { contentHash } from './content-hash.ts';
import {
  type CollisionServerClient,
  CreateCollisionResolver,
  type ServerDocSnapshot,
} from './create-collision.ts';
import { CustodyStore } from './custody-store.ts';
import { fileIdOf } from './file-id.ts';
import { createDaemonLogger } from './logger.ts';
import { NoticeRecorder } from './notices.ts';
import { readPublicationFile } from './publication.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ACTOR = 'ab12cd34';
const AT = Date.UTC(2026, 9, 20, 10, 10, 10, 250);
const copyOf = (relPath: string, secondsLater = 0): string =>
  `${relPath}.sync-conflict-20261020-1010${String(10 + secondsLater).padStart(2, '0')}-${ACTOR}`;

function fakeServer(docs: Record<string, ServerDocSnapshot>): CollisionServerClient {
  return { fetchServerDoc: async (documentPath) => docs[documentPath] ?? null };
}

function snapshot(content: string): ServerDocSnapshot {
  return { content, replicaUpdate: encoder.encode(`replica:${content}`) };
}

const CASE_INSENSITIVE_TMP = probeCaseInsensitiveTmp();

describe('CreateCollisionResolver', () => {
  let folder: string;
  let dbDir: string;
  let custody: CustodyStore;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-collision-')));
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-collision-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(() => {
    custody.close();
    rmSync(folder, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  function makeResolver(server: CollisionServerClient): CreateCollisionResolver {
    return new CreateCollisionResolver({
      workspaceId: 'ws-1',
      boundFolder: folder,
      custody,
      server,
      notices: new NoticeRecorder(custody, createDaemonLogger('unit', { level: 'silent' })),
      actor: ACTOR,
      now: () => AT,
    });
  }

  test('a create with no server-side collision resolves to no-collision and writes nothing', async () => {
    writeFileSync(join(folder, 'fresh.md'), 'new content\n', 'utf-8');

    const resolution = await makeResolver(fakeServer({})).resolve(
      { relPath: 'fresh.md', content: 'new content\n', inode: null },
      1,
    );

    expect(resolution).toEqual({ kind: 'no-collision', documentPath: 'fresh.md' });
    expect(custody.findMappingByPath('ws-1', 'fresh.md')).toBeNull();
    expect(custody.readNotices('ws-1')).toHaveLength(0);
    expect(existsSync(join(folder, 'fresh.md'))).toBe(true);
  });

  test('identical bytes adopt the existing docId and seed base from the server bytes', async () => {
    const body = 'shared body\n';
    writeFileSync(join(folder, 'notes.md'), body, 'utf-8');
    const inode = fileIdOf(lstatSync(join(folder, 'notes.md'), { bigint: true }));

    const resolution = await makeResolver(fakeServer({ 'notes.md': snapshot(body) })).resolve(
      { relPath: 'notes.md', content: body, inode },
      3,
    );

    expect(resolution).toEqual({ kind: 'adopted', docId: 'notes.md', content: body });
    const key = { workspaceId: 'ws-1', docId: 'notes.md' };
    expect(custody.findMappingByPath('ws-1', 'notes.md')?.docId).toBe('notes.md');
    expect(decoder.decode(custody.readBase(key)?.baseBytes)).toBe(body);
    expect(custody.readReplica(key)?.seq).toBe(3);
    expect(custody.readMapping(key)?.contentHash).toBe(contentHash(body));
    expect(custody.readMapping(key)?.inode).toBe(inode);
  });

  test('an adopt keeps the inode its create observed when the file moves away during the cloud fetch', async () => {
    const body = 'shared body\n';
    writeFileSync(join(folder, 'notes.md'), body, 'utf-8');
    const inode = fileIdOf(lstatSync(join(folder, 'notes.md'), { bigint: true }));
    const server: CollisionServerClient = {
      fetchServerDoc: async (documentPath) => {
        renameSync(join(folder, 'notes.md'), join(folder, 'moved.md'));
        return documentPath === 'notes.md' ? snapshot(body) : null;
      },
    };

    const resolution = await makeResolver(server).resolve(
      { relPath: 'notes.md', content: body, inode },
      3,
    );

    expect(existsSync(join(folder, 'notes.md'))).toBe(false);
    expect(fileIdOf(lstatSync(join(folder, 'moved.md'), { bigint: true }))).toBe(inode);
    expect(resolution).toEqual({ kind: 'adopted', docId: 'notes.md', content: body });
    expect(custody.readMapping({ workspaceId: 'ws-1', docId: 'notes.md' })?.inode).toBe(inode);
  });

  test('a hold arriving during the cloud fetch prevents adoption from changing custody', async () => {
    const body = 'shared body\n';
    const path = join(folder, 'notes.md');
    writeFileSync(path, body);
    const inode = fileIdOf(lstatSync(path, { bigint: true }));
    const logger = createDaemonLogger('collision-gate', { level: 'silent' });
    const gate = BindingSafetyGate.load({
      store: custody.safetyFor('ws-1'),
      folder,
      identity: {
        workspaceId: 'ws-1',
        serverUrl: 'https://cloud.test/projects/ws-1',
        principalId: null,
      },
      logger,
    });
    try {
      gate.finishChecking();
      const resolver = new CreateCollisionResolver({
        workspaceId: 'ws-1',
        boundFolder: folder,
        custody,
        safety: gate,
        notices: new NoticeRecorder(custody, logger),
        server: {
          async fetchServerDoc() {
            gate.raise('branch-mismatch', { repository: '.' });
            return snapshot(body);
          },
        },
      });
      await expect(
        resolver.resolve({ relPath: 'notes.md', content: body, inode }, 3),
      ).rejects.toMatchObject({ name: 'SafetyRefusedError' });
      const key = { workspaceId: 'ws-1', docId: 'notes' };
      expect(custody.readMapping(key)).toBeNull();
      expect(custody.readBase(key)).toBeNull();
      expect(custody.readReplica(key)).toBeNull();
      expect(readFileSync(path, 'utf8')).toBe(body);
    } finally {
      gate.dispose();
    }
  });

  test('differing bytes move the local file to its conflict copy and record a notice, no conflict', async () => {
    writeFileSync(join(folder, 'notes.md'), 'local content\n', 'utf-8');

    const resolution = await makeResolver(
      fakeServer({ 'notes.md': snapshot('server content\n') }),
    ).resolve({ relPath: 'notes.md', content: 'local content\n', inode: null }, 1);

    expect(resolution).toEqual({
      kind: 'conflict-copy',
      fromRelPath: 'notes.md',
      toRelPath: copyOf('notes.md'),
    });
    expect(existsSync(join(folder, 'notes.md'))).toBe(false);
    expect(readFileSync(join(folder, copyOf('notes.md')), 'utf-8')).toBe('local content\n');
    expect(fileRouteOfName(copyOf('notes.md'))).toBe('file');

    const notices = custody.readNotices('ws-1');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      actor: 'file-system',
      doc: 'notes.md',
      reason: 'create-collision-suffixed',
      detail: copyOf('notes.md'),
    });
    expect(custody.readConflicts({ workspaceId: 'ws-1', docId: 'notes' })).toHaveLength(0);
    expect(custody.findMappingByPath('ws-1', 'notes.md')).toBeNull();
    expect(custody.findMappingByPath('ws-1', copyOf('notes.md'))).toBeNull();
  });

  test('the conflict-copy notice carries only the copy relative path, so the renderer can name it', async () => {
    mkdirSync(join(folder, 'inbox'), { recursive: true });
    writeFileSync(join(folder, 'inbox', 'notes.mdx'), 'local content\n', 'utf-8');

    const resolution = await makeResolver(
      fakeServer({ 'inbox/notes.mdx': snapshot('server content\n') }),
    ).resolve({ relPath: 'inbox/notes.mdx', content: 'local content\n', inode: null }, 1);

    expect(resolution).toMatchObject({ toRelPath: copyOf('inbox/notes.mdx') });
    const notices = custody.readNotices('ws-1');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      reason: 'create-collision-suffixed',
      doc: 'inbox/notes.mdx',
      detail: copyOf('inbox/notes.mdx'),
    });
  });

  test('a create that carries its original document identity adopts under that identity', async () => {
    const body = 'retained local work\n';
    writeFileSync(join(folder, 'renamed.md'), body);
    const resolution = await makeResolver(fakeServer({ 'renamed.md': snapshot(body) })).resolve(
      { docId: 'original-subject', relPath: 'renamed.md', content: body, inode: null },
      2,
    );

    expect(resolution).toEqual({ kind: 'adopted', docId: 'original-subject', content: body });
    expect(custody.readMapping({ workspaceId: 'ws-1', docId: 'original-subject' })?.relPath).toBe(
      'renamed.md',
    );
    expect(custody.readMapping({ workspaceId: 'ws-1', docId: 'renamed' })).toBeNull();
    expect(readFileSync(join(folder, 'renamed.md'), 'utf8')).toBe(body);
  });

  test('a conflict copy interrupted before its notice keeps the original charge across reopen', async () => {
    const body = 'local work retained after interruption\n';
    writeFileSync(join(folder, 'notes.md'), body);
    const source = await readPublicationFile(join(folder, 'notes.md'));
    if (source === null) throw new Error('Missing collision source');
    const scope = { workspaceId: 'ws-1', accountId: 'account', bindingId: folder };
    custody.startOriginalOperation({
      ...scope,
      docId: 'notes',
      operationId: 'original-operation',
      incidentId: 'original-incident',
      origin: 'local-create',
      evidence: {
        ...unknownRecoveryEvidence(),
        local: { kind: 'present', digest: contentHash(body), identity: source.fileIdentity },
      },
      startedAtMs: 1000,
      deadlineAtMs: 901000,
      maxAttempts: 6,
    });
    const fault = new DatabaseSync(join(dbDir, 'custody.db'));
    try {
      fault.exec(
        "CREATE TRIGGER refuse_collision_notice BEFORE INSERT ON notice WHEN NEW.reason = 'create-collision-suffixed' BEGIN SELECT RAISE(ABORT, 'notice unavailable'); END",
      );
      await expect(
        makeResolver(fakeServer({ 'notes.md': snapshot('different cloud work\n') })).resolve(
          { docId: 'notes', relPath: 'notes.md', content: body, inode: null },
          1,
        ),
      ).rejects.toThrow('notice unavailable');
      expect(existsSync(join(folder, 'notes.md'))).toBe(false);
      expect(readFileSync(join(folder, copyOf('notes.md')), 'utf8')).toBe(body);
      expect(custody.readNotices('ws-1')).toEqual([]);
    } finally {
      fault.close();
    }
    custody.close();
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
    const moved = await readPublicationFile(join(folder, copyOf('notes.md')));
    if (moved === null) throw new Error('Lost moved collision source');
    expect(moved.fileIdentity).toBe(source.fileIdentity);
    expect(
      custody.recoverySubjectForFile({ ...scope, fileIdentity: moved.fileIdentity }),
    ).toMatchObject({
      docId: 'notes',
      incidentId: 'original-incident',
      attempts: 1,
      startedAtMs: 1000,
      deadlineAtMs: 901000,
      lifecycle: 'running',
    });
    expect(custody.readRecoveryOperation('original-operation')).toMatchObject({
      docId: 'notes',
      completedAtMs: null,
    });
    expect(
      custody.recoverySubjectForFile({
        ...scope,
        accountId: 'different-account',
        fileIdentity: moved.fileIdentity,
      }),
    ).toBeNull();
  });

  test('the conflict copy never clobbers a file already at its name, and takes the next free second', async () => {
    writeFileSync(join(folder, 'notes.md'), 'local content\n', 'utf-8');
    writeFileSync(join(folder, copyOf('notes.md')), 'PRE-EXISTING\n', 'utf-8');
    writeFileSync(join(folder, copyOf('notes.md', 1)), 'ALSO THERE\n', 'utf-8');

    const resolution = await makeResolver(
      fakeServer({ 'notes.md': snapshot('server content\n') }),
    ).resolve({ relPath: 'notes.md', content: 'local content\n', inode: null }, 1);

    expect(resolution).toMatchObject({ kind: 'conflict-copy', toRelPath: copyOf('notes.md', 2) });
    expect(readFileSync(join(folder, copyOf('notes.md')), 'utf-8')).toBe('PRE-EXISTING\n');
    expect(readFileSync(join(folder, copyOf('notes.md', 1)), 'utf-8')).toBe('ALSO THERE\n');
    expect(readFileSync(join(folder, copyOf('notes.md', 2)), 'utf-8')).toBe('local content\n');
  });

  test('a broken symlink occupying the conflict-copy name is treated as taken, not clobbered', async () => {
    writeFileSync(join(folder, 'notes.md'), 'local content\n', 'utf-8');
    const dangling = join(folder, copyOf('notes.md'));
    symlinkSync(join(folder, 'gone.md'), dangling);

    const resolution = await makeResolver(
      fakeServer({ 'notes.md': snapshot('server content\n') }),
    ).resolve({ relPath: 'notes.md', content: 'local content\n', inode: null }, 1);

    expect(resolution).toMatchObject({ kind: 'conflict-copy', toRelPath: copyOf('notes.md', 1) });
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dangling)).toBe(join(folder, 'gone.md'));
    expect(readFileSync(join(folder, copyOf('notes.md', 1)), 'utf-8')).toBe('local content\n');
  });

  function bindLocally(docId: string, relPath: string, content: string): void {
    writeFileSync(join(folder, relPath), content, 'utf-8');
    custody.commit({
      key: { workspaceId: 'ws-1', docId },
      seq: 1,
      replicaUpdate: encoder.encode(`replica:${content}`),
      baseBytes: encoder.encode(content),
      mapping: {
        relPath,
        contentHash: contentHash(content),
        inode: null,
        size: null,
        mtimeMs: null,
      },
    });
  }

  test('a second local file for an already bound docId moves to its conflict copy, not adopted into shared custody', async () => {
    const body = 'plain notes\n';
    bindLocally('notes.txt', 'notes.txt.md', body);
    writeFileSync(join(folder, 'notes.txt'), body, 'utf-8');

    const resolution = await makeResolver(fakeServer({ 'notes.txt': snapshot(body) })).resolve(
      { relPath: 'notes.txt', content: body, inode: null },
      2,
    );

    expect(resolution).toEqual({
      kind: 'conflict-copy',
      fromRelPath: 'notes.txt',
      toRelPath: copyOf('notes.txt'),
    });
    expect(readFileSync(join(folder, copyOf('notes.txt')), 'utf-8')).toBe(body);
    expect(readFileSync(join(folder, 'notes.txt.md'), 'utf-8')).toBe(body);
    expect(custody.readMapping({ workspaceId: 'ws-1', docId: 'notes.txt' })?.relPath).toBe(
      'notes.txt.md',
    );
    expect(custody.findMappingByPath('ws-1', 'notes.txt')).toBeNull();
  });

  test('a create whose docId is mapped to a file that is already gone adopts, as a split rename', async () => {
    const body = 'plain notes\n';
    bindLocally('notes.txt', 'notes.txt.md', body);
    rmSync(join(folder, 'notes.txt.md'));
    writeFileSync(join(folder, 'notes.txt'), body, 'utf-8');

    const resolution = await makeResolver(fakeServer({ 'notes.txt': snapshot(body) })).resolve(
      { relPath: 'notes.txt', content: body, inode: null },
      2,
    );

    expect(resolution).toEqual({ kind: 'adopted', docId: 'notes.txt', content: body });
    expect(custody.readMapping({ workspaceId: 'ws-1', docId: 'notes.txt' })?.relPath).toBe(
      'notes.txt',
    );
  });

  test('the copy of a text document keeps its whole name in front of the marker and routes as a file', async () => {
    writeFileSync(join(folder, 'todo.txt'), 'local list\n', 'utf-8');

    const resolution = await makeResolver(
      fakeServer({ 'todo.txt': snapshot('cloud list\n') }),
    ).resolve({ relPath: 'todo.txt', content: 'local list\n', inode: null }, 1);

    expect(resolution).toEqual({
      kind: 'conflict-copy',
      fromRelPath: 'todo.txt',
      toRelPath: copyOf('todo.txt'),
    });
    expect(readFileSync(join(folder, copyOf('todo.txt')), 'utf-8')).toBe('local list\n');
    expect(fileRouteOfName(copyOf('todo.txt'))).toBe('file');
  });

  test.runIf(CASE_INSENSITIVE_TMP).each([
    { cloud: 'has no document', docs: {} },
    { cloud: 'returns the same document', docs: { 'Config.yaml': snapshot('port: 8080\n') } },
  ])(
    'a create naming a bound file by an older letter case of its name leaves that file in place when the cloud $cloud under that case',
    async ({ docs }) => {
      const body = 'port: 8080\n';
      writeFileSync(join(folder, 'config.yaml'), body, 'utf-8');
      const inode = fileIdOf(lstatSync(join(folder, 'config.yaml'), { bigint: true }));
      custody.commit({
        key: { workspaceId: 'ws-1', docId: 'Config.yaml' },
        seq: 1,
        replicaUpdate: encoder.encode(`replica:${body}`),
        baseBytes: encoder.encode(body),
        mapping: {
          relPath: 'config.yaml',
          contentHash: contentHash(body),
          inode,
          size: null,
          mtimeMs: null,
        },
      });

      await makeResolver(fakeServer(docs)).resolve(
        { relPath: 'Config.yaml', content: body, inode },
        2,
      );

      const entries = readdirSync(folder).sort();
      expect({
        entries,
        inode: entries.includes('config.yaml')
          ? fileIdOf(lstatSync(join(folder, 'config.yaml'), { bigint: true }))
          : null,
        text: entries.includes('config.yaml')
          ? readFileSync(join(folder, 'config.yaml'), 'utf-8')
          : null,
      }).toEqual({ entries: ['config.yaml'], inode, text: body });
    },
  );
});
