import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { acquireProcessLock } from './process-lock.ts';
import {
  moveRetiredBrainConfigFolder,
  moveRetiredHomes,
  moveRetiredHomesOnceFree,
  retiredHomesBlockStart,
  retireRetiredHomeServers,
} from './retired-home-move.ts';
import { acquireServerAuthority, ServerAuthorityCollisionError } from './server-authority.ts';

const cloud = DESKTOP_PRODUCTS.cloud;

let home: string;
const releases: Array<() => void> = [];

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retired-home-')));
});

afterEach(() => {
  for (const release of releases.splice(0)) release();
  rmSync(home, { recursive: true, force: true });
});

test('OSS checks the OS registry home before creating shared state', () => {
  const osHome = join(home, 'os');
  const old = join(osHome, '.open-knowledge');
  mkdirSync(old, { recursive: true });
  const options = { home, registryHomes: [osHome], product: DESKTOP_PRODUCTS.oss };
  expect(retiredHomesBlockStart(moveRetiredHomes(options))).toBe(true);
  expect(existsSync(old)).toBe(true);
  expect(existsSync(join(osHome, '.openknowledge'))).toBe(false);
  mkdirSync(join(osHome, '.openknowledge'));
  expect(retiredHomesBlockStart(moveRetiredHomes(options))).toBe(false);
});

function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function cloudStateOfToday(folder: string): void {
  write(join(home, '.open-knowledge', 'machine-id'), 'machine-1234\n');
  write(join(home, '.open-knowledge-cloud', 'brains', 'b1', 'brain.sqlite'), 'brain database');
  write(
    join(home, '.open-knowledge-cloud', 'brains', 'b1', '.open-knowledge', 'local', 'x.log'),
    'log',
  );
  write(
    join(
      home,
      '.open-knowledge-cloud',
      'folders',
      'f1',
      '.open-knowledge',
      'local',
      'brain.cloud.json',
    ),
    '{"id":"b1"}',
  );
  write(
    join(home, '.open-knowledge-cloud', 'folders', 'f1', 'folder.json'),
    `${JSON.stringify({ folder })}\n`,
  );
  write(join(folder, '.open-knowledge', 'config.yml'), 'validation:\n  links: off\n');
  write(join(folder, 'page.md'), '# Page\n');
}

function holdRetiredRegistry(folder: string) {
  const handle = acquireServerAuthority({
    scope: { kind: 'tree', path: folder, excluded: [] },
    projectDir: folder,
    serverInstanceId: randomUUID(),
    registryPath: join(home, '.open-knowledge', 'local', 'server-authority.sqlite'),
  });
  releases.push(handle.release);
  return handle;
}

describe('moveRetiredHomes', () => {
  test('moves a Cloud user’s homes and every config folder inside them, keeping their contents', () => {
    const folder = join(home, 'notes');
    cloudStateOfToday(folder);

    const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

    expect(retiredHomesBlockStart(report)).toBe(false);
    expect(report.homes.map((move) => move.kind)).toEqual(['moved', 'moved']);
    expect(existsSync(join(home, '.open-knowledge'))).toBe(false);
    expect(existsSync(join(home, '.open-knowledge-cloud'))).toBe(false);
    expect(readFileSync(join(home, '.openknowledge', 'machine-id'), 'utf8')).toBe('machine-1234\n');
    expect(
      readFileSync(join(home, '.openknowledge-cloud', 'brains', 'b1', 'brain.sqlite'), 'utf8'),
    ).toBe('brain database');
    expect(readdirSync(join(home, '.openknowledge-cloud', 'brains', 'b1')).sort()).toEqual([
      '.openknowledge',
      'brain.sqlite',
    ]);
    expect(
      readFileSync(
        join(
          home,
          '.openknowledge-cloud',
          'folders',
          'f1',
          '.openknowledge',
          'local',
          'brain.cloud.json',
        ),
        'utf8',
      ),
    ).toBe('{"id":"b1"}');
    expect(readdirSync(folder).sort()).toEqual(['.openknowledge', 'page.md']);
    expect(readFileSync(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toContain(
      'links: off',
    );
    expect(report.folders).toEqual([
      { folder, move: { kind: 'moved' }, setAside: null, ignoredBy: null },
    ]);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the old home in place when a config folder inside it cannot be moved, and moves it on the next start',
    () => {
      cloudStateOfToday(join(home, 'notes'));
      const brain = join(home, '.open-knowledge-cloud', 'brains', 'b1');
      chmodSync(brain, 0o500);
      try {
        const failed = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

        expect(retiredHomesBlockStart(failed)).toBe(true);
        expect(failed.homes.at(-1)).toMatchObject({
          kind: 'failed',
          retired: join(home, '.open-knowledge-cloud'),
          code: `EACCES at ${brain}`,
        });
        expect(existsSync(join(home, '.open-knowledge-cloud'))).toBe(true);
        expect(existsSync(join(home, '.openknowledge-cloud'))).toBe(false);
      } finally {
        chmodSync(brain, 0o700);
      }

      const next = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

      expect(retiredHomesBlockStart(next)).toBe(false);
      expect(existsSync(join(home, '.openknowledge-cloud', 'brains', 'b1', '.openknowledge'))).toBe(
        true,
      );
    },
  );

  test('a fresh install has nothing to move and creates nothing', () => {
    const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

    expect(report.homes.map((move) => move.kind)).toEqual(['none', 'none']);
    expect(readdirSync(home)).toEqual([]);
  });

  test('moves nothing while an earlier background host holds the old home, and moves once it exits', () => {
    cloudStateOfToday(join(home, 'notes'));
    const runDir = join(home, '.open-knowledge-cloud', 'run');
    const lock = acquireProcessLock({
      lockName: 'gateway',
      lockDir: runDir,
      metadata: { port: 0, worktreeRoot: join(home, '.open-knowledge-cloud') },
    });

    const held = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

    expect(retiredHomesBlockStart(held)).toBe(true);
    expect(held.holders).toEqual([
      { kind: 'background-host', pid: process.pid, home: join(home, '.open-knowledge-cloud') },
    ]);
    expect(existsSync(join(home, '.open-knowledge-cloud'))).toBe(true);
    expect(existsSync(join(home, '.openknowledge-cloud'))).toBe(false);
    expect(existsSync(join(home, '.openknowledge'))).toBe(false);
    expect(existsSync(join(home, 'notes', '.open-knowledge'))).toBe(true);

    lock.release();
    const next = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

    expect(retiredHomesBlockStart(next)).toBe(false);
    expect(next.homes.map((move) => move.kind)).toEqual(['moved', 'moved']);
  });

  test('moves nothing while an earlier server holds a lease in the old shared registry', () => {
    const folder = join(home, 'notes');
    cloudStateOfToday(folder);
    const claim = holdRetiredRegistry(folder);

    const held = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

    expect(held.holders).toEqual([{ kind: 'server', pid: process.pid, folder }]);
    expect(existsSync(join(home, '.open-knowledge'))).toBe(true);
    expect(existsSync(join(home, '.openknowledge'))).toBe(false);

    claim.release();
    expect(moveRetiredHomes({ home, product: cloud, registryHomes: [home] }).holders).toEqual([]);
    expect(existsSync(join(home, '.openknowledge', 'local', 'server-authority.sqlite'))).toBe(true);
  });

  test('checks for no earlier process and moves nothing when every old home already has a new one beside it', () => {
    const folder = join(home, 'notes');
    cloudStateOfToday(folder);
    mkdirSync(join(home, '.openknowledge'));
    mkdirSync(join(home, '.openknowledge-cloud'));
    holdRetiredRegistry(folder);

    const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

    expect(retiredHomesBlockStart(report)).toBe(false);
    expect(report.holders).toEqual([]);
    expect(report.homes.map((move) => move.kind)).toEqual(['both-exist', 'both-exist']);
    expect(existsSync(join(home, '.open-knowledge-cloud', 'brains', 'b1', '.open-knowledge'))).toBe(
      true,
    );
  });

  test('leaves both homes untouched when the new one already exists', () => {
    cloudStateOfToday(join(home, 'notes'));
    write(join(home, '.openknowledge-cloud', 'settings.yml'), 'theme: dark\n');

    const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

    expect(retiredHomesBlockStart(report)).toBe(false);
    expect(report.homes).toEqual([
      { kind: 'moved', from: join(home, '.open-knowledge'), to: join(home, '.openknowledge') },
      {
        kind: 'both-exist',
        retired: join(home, '.open-knowledge-cloud'),
        home: join(home, '.openknowledge-cloud'),
      },
    ]);
    expect(existsSync(join(home, '.open-knowledge-cloud', 'brains', 'b1', '.open-knowledge'))).toBe(
      true,
    );
    expect(readdirSync(join(home, '.openknowledge-cloud'))).toEqual(['settings.yml']);
  });

  test('sets aside an April-era shadow store that sits where the new shared home goes', () => {
    cloudStateOfToday(join(home, 'notes'));
    write(join(home, '.openknowledge', 'HEAD'), 'ref: refs/heads/main\n');
    mkdirSync(join(home, '.openknowledge', 'objects'));

    const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

    const placed = join(home, '.openknowledge-retired-shadow-store');
    expect(report.setAside).toEqual([placed]);
    expect(readdirSync(placed).sort()).toEqual(['.gitignore', 'HEAD', 'objects']);
    expect(readFileSync(join(placed, '.gitignore'), 'utf8')).toBe('*\n');
    expect(readFileSync(join(home, '.openknowledge', 'machine-id'), 'utf8')).toBe('machine-1234\n');
  });

  test('a stray file beside the brains in the old home does not hold the move back', () => {
    cloudStateOfToday(join(home, 'notes'));
    write(join(home, '.open-knowledge-cloud', 'brains', '.DS_Store'), 'finder');
    write(join(home, '.open-knowledge-cloud', 'folders', 'f2', 'folder.json'), 'not json');

    const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

    expect(retiredHomesBlockStart(report)).toBe(false);
    expect(report.homes.map((move) => move.kind)).toEqual(['moved', 'moved']);
    expect(existsSync(join(home, '.openknowledge-cloud', 'brains', '.DS_Store'))).toBe(true);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a collection of brains it cannot read holds the move back instead of leaving brains behind',
    () => {
      cloudStateOfToday(join(home, 'notes'));
      const brains = join(home, '.open-knowledge-cloud', 'brains');
      chmodSync(brains, 0o000);
      try {
        const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

        expect(retiredHomesBlockStart(report)).toBe(true);
        expect(existsSync(join(home, '.open-knowledge-cloud'))).toBe(true);
      } finally {
        chmodSync(brains, 0o700);
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a home that is a link to a folder of the same name moves with its folder, and the link follows',
    () => {
      cloudStateOfToday(join(home, 'notes'));
      const elsewhere = join(home, 'elsewhere');
      mkdirSync(elsewhere);
      renameSync(join(home, '.open-knowledge-cloud'), join(elsewhere, '.open-knowledge-cloud'));
      symlinkSync(join(elsewhere, '.open-knowledge-cloud'), join(home, '.open-knowledge-cloud'));

      const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

      expect(retiredHomesBlockStart(report)).toBe(false);
      expect(realpathSync(join(home, '.openknowledge-cloud'))).toBe(
        realpathSync(join(elsewhere, '.openknowledge-cloud')),
      );
      expect(existsSync(join(home, '.open-knowledge-cloud'))).toBe(false);
      expect(existsSync(join(elsewhere, '.open-knowledge-cloud'))).toBe(false);
      expect(
        existsSync(join(elsewhere, '.openknowledge-cloud', 'brains', 'b1', '.openknowledge')),
      ).toBe(true);
    },
  );

  test('an empty background-host record a crash left behind does not hold the move back once its owner lock is free', () => {
    cloudStateOfToday(join(home, 'notes'));
    write(join(home, '.open-knowledge-cloud', 'run', 'gateway.lock'), '');
    write(join(home, '.open-knowledge-cloud', 'run', 'gateway.owner.lock'), '');
    const released: string[] = [];

    const report = moveRetiredHomes({
      home,
      product: cloud,
      registryHomes: [home],
      claimHostOwnerLock: (lockPath) => ({ release: () => released.push(lockPath) }),
    });

    expect(report.homes.map((move) => move.kind)).toEqual(['moved', 'moved']);
    expect(released).toEqual([join(home, '.open-knowledge-cloud', 'run', 'gateway.owner.lock')]);
  });

  test('an owner lock that is held, or that cannot be checked, counts as an earlier host still running', () => {
    cloudStateOfToday(join(home, 'notes'));
    write(join(home, '.open-knowledge-cloud', 'run', 'gateway.owner.lock'), '');
    const holder = (ownerLock: string) => ({
      kind: 'background-host',
      pid: null,
      home: join(home, '.open-knowledge-cloud'),
      ownerLock,
    });

    for (const [claimHostOwnerLock, ownerLock] of [
      [() => 'held' as const, 'held'],
      [() => 'unknown' as const, 'unchecked'],
      [undefined, 'unchecked'],
    ] as const) {
      const report = moveRetiredHomes({
        home,
        product: cloud,
        registryHomes: [home],
        claimHostOwnerLock,
      });
      expect(report.holders).toEqual([holder(ownerLock)]);
    }
    expect(existsSync(join(home, '.open-knowledge-cloud'))).toBe(true);
    expect(existsSync(join(home, '.openknowledge-cloud'))).toBe(false);
  });

  test('an owner lock that cannot be checked is refused at once, without waiting', async () => {
    cloudStateOfToday(join(home, 'notes'));
    write(join(home, '.open-knowledge-cloud', 'run', 'gateway.owner.lock'), '');
    let claims = 0;

    const report = await moveRetiredHomesOnceFree({
      home,
      product: cloud,
      registryHomes: [home],
      claimHostOwnerLock: () => {
        claims += 1;
        return 'unknown';
      },
    });

    expect(retiredHomesBlockStart(report)).toBe(true);
    expect(claims).toBe(1);
  });

  test('keeps the owner lock it claimed until the home has moved', () => {
    cloudStateOfToday(join(home, 'notes'));
    write(join(home, '.open-knowledge-cloud', 'run', 'gateway.owner.lock'), '');
    let movedWhileClaimed: boolean | undefined;

    moveRetiredHomes({
      home,
      product: cloud,
      registryHomes: [home],
      claimHostOwnerLock: () => ({
        release: () => {
          movedWhileClaimed = existsSync(join(home, '.openknowledge-cloud'));
        },
      }),
    });

    expect(movedWhileClaimed).toBe(process.platform !== 'win32');
  });

  test.skipIf(process.platform === 'win32')(
    'finishes a linked home whose folder was renamed before a crash',
    () => {
      const elsewhere = join(home, 'elsewhere');
      mkdirSync(join(elsewhere, '.openknowledge-cloud', 'brains'), { recursive: true });
      symlinkSync(join(elsewhere, '.open-knowledge-cloud'), join(home, '.open-knowledge-cloud'));

      const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

      expect(report.homes.map((move) => move.kind)).toEqual(['none', 'moved']);
      expect(realpathSync(join(home, '.openknowledge-cloud'))).toBe(
        realpathSync(join(elsewhere, '.openknowledge-cloud')),
      );
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a linked home whose folder is not there, such as on a volume that is not mounted, keeps the start from going ahead on a new home',
    () => {
      symlinkSync(join(home, 'unmounted', '.open-knowledge'), join(home, '.open-knowledge'));

      const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

      expect(retiredHomesBlockStart(report)).toBe(true);
      expect(report.homes[0]).toEqual({
        kind: 'failed',
        retired: join(home, '.open-knowledge'),
        home: join(home, '.openknowledge'),
        code: `ELINK at ${join(home, 'unmounted', '.open-knowledge')}`,
      });
      expect(existsSync(join(home, '.openknowledge'))).toBe(false);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a link to a missing folder of another name is not pointed at whatever sits beside it',
    () => {
      const notes = join(home, 'Notes');
      mkdirSync(join(notes, '.openknowledge'), { recursive: true });
      symlinkSync(join(notes, 'ok-home'), join(home, '.open-knowledge'));

      const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

      expect(report.homes[0]).toMatchObject({ kind: 'failed' });
      expect(existsSync(join(home, '.openknowledge'))).toBe(false);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a linked home whose folder already has a sibling with the new name keeps pointing at the same folder',
    () => {
      cloudStateOfToday(join(home, 'notes'));
      const elsewhere = join(home, 'elsewhere');
      mkdirSync(join(elsewhere, '.openknowledge-cloud'), { recursive: true });
      renameSync(join(home, '.open-knowledge-cloud'), join(elsewhere, '.open-knowledge-cloud'));
      symlinkSync(join(elsewhere, '.open-knowledge-cloud'), join(home, '.open-knowledge-cloud'));

      const report = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });

      expect(report.homes.map((move) => move.kind)).toEqual(['moved', 'moved']);
      expect(realpathSync(join(home, '.openknowledge-cloud'))).toBe(
        realpathSync(join(elsewhere, '.open-knowledge-cloud')),
      );
    },
  );

  test('a start that finds another start of this version mid-move waits for it instead of refusing', async () => {
    cloudStateOfToday(join(home, 'notes'));
    write(join(home, '.open-knowledge-cloud', 'run', 'gateway.owner.lock'), '');
    let claims = 0;

    const report = await moveRetiredHomesOnceFree({
      home,
      product: cloud,
      registryHomes: [home],
      claimHostOwnerLock: () => {
        claims += 1;
        if (claims === 1) {
          moveRetiredHomes({
            home,
            product: cloud,
            registryHomes: [home],
            claimHostOwnerLock: () => ({ release: () => undefined }),
          });
          return 'held';
        }
        return 'unknown';
      },
    });

    expect(report.holders).toEqual([]);
    expect(retiredHomesBlockStart(report)).toBe(false);
    expect(existsSync(join(home, '.openknowledge-cloud', 'brains', 'b1', 'brain.sqlite'))).toBe(
      true,
    );
  });
});

describe('moveRetiredBrainConfigFolder', () => {
  test('sets aside the shadow store, moves the config folder and reports the line that ignores it', () => {
    const folder = join(home, 'notes');
    write(join(folder, '.open-knowledge', 'config.yml'), 'version: 1\n');
    write(join(folder, '.openknowledge', 'HEAD'), 'ref: refs/heads/main\n');
    mkdirSync(join(folder, '.openknowledge', 'objects'));
    write(join(folder, '.gitignore'), 'node_modules/\n.openknowledge/\n');

    const report = moveRetiredBrainConfigFolder(folder, { registryHomes: [home] });

    expect(report).toEqual({
      folder,
      move: { kind: 'moved' },
      setAside: join(folder, '.openknowledge-retired-shadow-store'),
      ignoredBy: { gitignore: join(folder, '.gitignore'), line: 2, text: '.openknowledge/' },
    });
    expect(readFileSync(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toBe('version: 1\n');
    expect(readFileSync(join(folder, '.gitignore'), 'utf8')).toBe(
      'node_modules/\n.openknowledge/\n',
    );
  });

  test('refuses to move while the shadow store cannot be set aside, and does not follow a linked .gitignore', () => {
    const folder = join(home, 'notes');
    write(join(folder, '.open-knowledge', 'config.yml'), 'version: 1\n');
    write(join(folder, '.openknowledge', 'HEAD'), 'ref: refs/heads/main\n');
    mkdirSync(join(folder, '.openknowledge', 'objects'));
    write(join(home, 'outside.txt'), 'untouched\n');
    symlinkSync(join(home, 'outside.txt'), join(folder, '.openknowledge', '.gitignore'));
    mkdirSync(join(folder, '.openknowledge-retired-shadow-store'));

    expect(moveRetiredBrainConfigFolder(folder, { registryHomes: [home] })).toMatchObject({
      move: {
        kind: 'failed',
        code: `EEXIST at ${join(folder, '.openknowledge-retired-shadow-store')}`,
      },
      setAside: null,
    });
    expect(existsSync(join(folder, '.open-knowledge', 'config.yml'))).toBe(true);
    expect(readdirSync(join(folder, '.openknowledge-retired-shadow-store'))).toEqual([]);

    rmSync(join(folder, '.openknowledge-retired-shadow-store'), { recursive: true });
    expect(moveRetiredBrainConfigFolder(folder, { registryHomes: [home] }).move).toEqual({
      kind: 'moved',
    });
    expect(readFileSync(join(home, 'outside.txt'), 'utf8')).toBe('untouched\n');
  });

  test('a server row whose lease file is missing keeps the folder where it is', () => {
    const served = join(home, 'served');
    write(join(served, '.open-knowledge', 'config.yml'), '');
    holdRetiredRegistry(served);
    const registry = new DatabaseSync(
      join(home, '.open-knowledge', 'local', 'server-authority.sqlite'),
    );
    registry.prepare('UPDATE server_authority SET owner_token = ?').run(randomUUID());
    registry.close();

    expect(moveRetiredBrainConfigFolder(served, { registryHomes: [home] }).move).toEqual({
      kind: 'held',
      holders: [
        {
          kind: 'unverified-registry',
          registry: join(home, '.open-knowledge', 'local', 'server-authority.sqlite'),
        },
      ],
    });
    expect(existsSync(join(served, '.open-knowledge', 'config.yml'))).toBe(true);
  });

  test('keeps a folder an earlier server still serves, and moves a folder it does not', () => {
    const served = join(home, 'served');
    const other = join(home, 'other');
    write(join(served, '.open-knowledge', 'config.yml'), '');
    write(join(other, '.open-knowledge', 'config.yml'), '');
    holdRetiredRegistry(served);

    expect(moveRetiredBrainConfigFolder(served, { registryHomes: [home] }).move).toEqual({
      kind: 'held',
      holders: [{ kind: 'server', pid: process.pid, folder: served }],
    });
    expect(existsSync(join(served, '.open-knowledge', 'config.yml'))).toBe(true);
    expect(moveRetiredBrainConfigFolder(other, { registryHomes: [home] }).move).toEqual({
      kind: 'moved',
    });
  });

  test('leaves both folders as they are when the new config folder already exists', () => {
    const folder = join(home, 'notes');
    write(join(folder, '.open-knowledge', 'config.yml'), 'old\n');
    write(join(folder, '.openknowledge', 'config.yml'), 'new\n');

    expect(moveRetiredBrainConfigFolder(folder, { registryHomes: [home] }).move).toEqual({
      kind: 'both-exist',
    });
    expect(readFileSync(join(folder, '.open-knowledge', 'config.yml'), 'utf8')).toBe('old\n');
    expect(readFileSync(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toBe('new\n');
  });
});

describe('a server of this version', () => {
  test('refuses a folder that a server of the earlier version still holds in the old registry', () => {
    const folder = join(home, 'notes');
    mkdirSync(folder, { recursive: true });
    holdRetiredRegistry(folder);

    expect(() =>
      acquireServerAuthority({
        scope: { kind: 'tree', path: folder, excluded: [] },
        projectDir: folder,
        serverInstanceId: randomUUID(),
        registryPath: join(home, '.openknowledge', 'local', 'server-authority.sqlite'),
      }),
    ).toThrow(ServerAuthorityCollisionError);
  });
});

const RETIRE_SECRET = '0123456789abcdef'.repeat(4);

describe('retireRetiredHomeServers', () => {
  test('asks the server holding a retired home to stop, and the move then goes ahead', async () => {
    const folder = join(home, 'notes');
    cloudStateOfToday(folder);
    const lockDir = join(folder, '.open-knowledge', 'local');
    write(join(lockDir, 'retire.secret'), `${RETIRE_SECRET}\n`);
    const claim = holdRetiredRegistry(folder);
    let lock: ReturnType<typeof acquireProcessLock> | undefined;
    const asked: string[] = [];
    const server = createServer((request, response) => {
      asked.push(
        `${request.method} ${request.url} ${request.headers['openknowledge-retire-secret'] ?? ''}`,
      );
      writeFileSync(join(lockDir, 'shutdown-receipt.json'), JSON.stringify({ clean: true }));
      lock?.release();
      claim.release();
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"accepted":true}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const { port } = server.address() as AddressInfo;
      lock = acquireProcessLock({
        lockName: 'server',
        lockDir,
        metadata: { port, worktreeRoot: folder },
      });
      const held = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });
      expect(held.holders).toEqual([{ kind: 'server', pid: process.pid, folder }]);

      await retireRetiredHomeServers(held.holders, home);

      expect(asked).toHaveLength(1);
      expect(asked).toEqual([`POST /v1/local/server/retire ${RETIRE_SECRET}`]);
      const moved = moveRetiredHomes({ home, product: cloud, registryHomes: [home] });
      expect(retiredHomesBlockStart(moved)).toBe(false);
      expect(existsSync(join(folder, '.openknowledge', 'config.yml'))).toBe(true);
    } finally {
      lock?.release();
      await new Promise((done) => server.close(done));
    }
  });
});
