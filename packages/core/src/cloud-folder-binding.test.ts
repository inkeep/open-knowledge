import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  cloudBrainBoundFolders,
  findCloudFolderBinding,
  lookupCloudFolderBinding,
  otherInstallSyncing,
  type UnreadableOtherInstall,
} from './cloud-folder-binding.ts';
import { DESKTOP_PRODUCTS } from './constants/product.ts';

const roots: string[] = [];
const brainId = '11111111-1111-4111-8111-111111111111';
const storedByEarlierBuild = `https://cloud.example.com/projects/${brainId}`;
const brain = { projectUrl: `https://cloud.example.com/brains/${brainId}`, projectId: brainId };

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-cloud-binding-'));
  roots.push(root);
  return root;
}

function registry(bindings: unknown): string {
  const stateRoot = folder();
  mkdirSync(join(stateRoot, 'background'));
  writeFileSync(
    join(stateRoot, 'background', 'folder-bindings.json'),
    JSON.stringify({ version: 1, bindings }),
  );
  return stateRoot;
}

function bound(path: string, url = storedByEarlierBuild) {
  return { projectUrl: url, folder: path, principalId: null };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('cloud folder binding lookup', () => {
  test('a bound folder answers for itself and every directory below it, under its /brains/ address', () => {
    const dir = folder();
    mkdirSync(join(dir, 'notes', 'deep'), { recursive: true });
    const stateRoot = registry([bound(dir)]);
    const expected = { ...brain, folder: realpathSync(dir) };
    expect(findCloudFolderBinding(dir, stateRoot)).toEqual(expected);
    expect(findCloudFolderBinding(join(dir, 'notes', 'deep'), stateRoot)).toEqual(expected);
  });

  test('an unbound folder, a sibling sharing a name prefix and a parent are not bound', () => {
    const parent = folder();
    mkdirSync(join(parent, 'notes'));
    mkdirSync(join(parent, 'notes-archive'));
    const stateRoot = registry([bound(join(parent, 'notes'))]);
    expect(findCloudFolderBinding(folder(), stateRoot)).toBeUndefined();
    expect(findCloudFolderBinding(join(parent, 'notes-archive'), stateRoot)).toBeUndefined();
    expect(findCloudFolderBinding(parent, stateRoot)).toBeUndefined();
  });

  test('the deepest bound folder wins whatever order the registry lists them in', () => {
    const outer = folder();
    const inner = join(outer, 'team', 'inner');
    mkdirSync(join(inner, 'docs'), { recursive: true });
    const innerUrl = 'https://cloud.example.com/projects/inner-id';
    for (const bindings of [
      [bound(outer), bound(inner, innerUrl)],
      [bound(inner, innerUrl), bound(outer)],
    ]) {
      const stateRoot = registry(bindings);
      expect(findCloudFolderBinding(join(inner, 'docs'), stateRoot)?.projectId).toBe('inner-id');
      expect(findCloudFolderBinding(join(outer, 'team'), stateRoot)?.projectId).toBe(brainId);
    }
  });

  test('a path spelled in a different case matches only where the volume says it is the same folder', () => {
    const parent = folder();
    const dir = join(parent, 'Notes');
    mkdirSync(join(dir, 'Deep'), { recursive: true });
    const stateRoot = registry([bound(dir)]);
    const respelled = join(parent, 'NOTES', 'deep');
    if (existsSync(respelled)) {
      expect(findCloudFolderBinding(respelled, stateRoot)).toMatchObject(brain);
    } else {
      expect(findCloudFolderBinding(respelled, stateRoot)).toBeUndefined();
    }
    expect(findCloudFolderBinding(dir, registry([bound(join(parent, 'NOTES'))]))).toEqual(
      existsSync(join(parent, 'NOTES'))
        ? { ...brain, folder: realpathSync.native(dir) }
        : undefined,
    );
  });

  test('a cwd reached through a symlink, and a binding recorded through one, resolve to the real folder', () => {
    const dir = folder();
    mkdirSync(join(dir, 'notes'));
    const link = join(folder(), 'link');
    symlinkSync(dir, link);
    expect(findCloudFolderBinding(join(link, 'notes'), registry([bound(dir)]))).toMatchObject(
      brain,
    );
    expect(findCloudFolderBinding(join(dir, 'notes'), registry([bound(link)]))).toMatchObject(
      brain,
    );
  });

  test('a copied folder holding an old per-folder record is not bound, and the record is ignored', () => {
    const original = folder();
    const copy = folder();
    for (const dir of [original, copy]) {
      mkdirSync(join(dir, '.openknowledge', 'local'), { recursive: true });
      writeFileSync(
        join(dir, '.openknowledge', 'local', 'cloud.json'),
        JSON.stringify({ version: 1, ...brain, folder: realpathSync(original) }),
      );
    }
    const stateRoot = registry([bound(original)]);
    expect(findCloudFolderBinding(original, stateRoot)).toMatchObject(brain);
    expect(findCloudFolderBinding(copy, stateRoot)).toBeUndefined();
  });

  test('a registry entry whose folder is gone or malformed is skipped, and an unreadable registry reads as unbound', () => {
    const dir = folder();
    const stateRoot = registry([bound(join(dir, 'deleted')), { folder: dir }, null, bound(dir)]);
    expect(findCloudFolderBinding(dir, stateRoot)).toMatchObject(brain);
    expect(findCloudFolderBinding(dir, folder())).toBeUndefined();
    const broken = folder();
    mkdirSync(join(broken, 'background'));
    writeFileSync(join(broken, 'background', 'folder-bindings.json'), '{');
    expect(findCloudFolderBinding(dir, broken)).toBeUndefined();
  });

  test('the lookup tells a list that exists and cannot be read from a missing list, and still skips an entry that is not a binding', () => {
    const dir = folder();
    expect(lookupCloudFolderBinding(dir, folder())).toEqual({ kind: 'unbound' });
    expect(lookupCloudFolderBinding(dir, registry([{ folder: dir }, bound(dir)]))).toEqual({
      kind: 'bound',
      binding: { ...brain, folder: realpathSync.native(dir) },
    });
    const broken = folder();
    mkdirSync(join(broken, 'background'));
    const list = join(broken, 'background', 'folder-bindings.json');
    for (const content of ['{', '[]', 'null']) {
      writeFileSync(list, content);
      expect(lookupCloudFolderBinding(dir, broken)).toEqual({
        kind: 'unreadable',
        registryPath: list,
        detail: expect.any(String),
      });
    }
    rmSync(list);
    mkdirSync(list);
    expect(lookupCloudFolderBinding(dir, broken)).toEqual({
      kind: 'unreadable',
      registryPath: list,
      detail: expect.any(String),
    });
    expect(findCloudFolderBinding(dir, broken)).toBeUndefined();
  });

  test('a relative registry folder is not read against the current directory', () => {
    expect(findCloudFolderBinding(process.cwd(), registry([bound('.')]))).toBeUndefined();
  });

  test('a start directory that no longer exists is not bound', () => {
    const dir = folder();
    expect(findCloudFolderBinding(join(dir, 'gone'), registry([bound(dir)]))).toBeUndefined();
  });
});

describe('bound folders of one project', () => {
  test('every binding of the project counts whichever project URL form it was recorded under, and only on the same origin', () => {
    const current = folder();
    const earlier = folder();
    const stateRoot = registry([
      bound(current, `https://cloud.example.com/brains/${brainId}`),
      bound(earlier, `https://cloud.example.com/projects/${brainId}`),
      bound(folder(), `https://elsewhere.example.com/projects/${brainId}`),
      bound(folder(), 'https://cloud.example.com/projects/22222222-2222-4222-8222-222222222222'),
      bound(folder(), 'not a project url'),
    ]);
    expect(
      cloudBrainBoundFolders(
        `https://cloud.example.com/projects/${brainId.toUpperCase()}`,
        stateRoot,
      ),
    ).toEqual({ kind: 'read', folders: [current, earlier] });
  });

  test('a request that is not a project URL, or a missing registry, finds no bound folder', () => {
    const stateRoot = registry([bound(folder())]);
    expect(cloudBrainBoundFolders('https://cloud.example.com/mcp', stateRoot)).toEqual({
      kind: 'read',
      folders: [],
    });
    expect(cloudBrainBoundFolders(brain.projectUrl, folder())).toEqual({
      kind: 'read',
      folders: [],
    });
  });

  test('a registry that exists and cannot be read is told apart from one with no binding for the project', () => {
    const broken = folder();
    mkdirSync(join(broken, 'background'));
    const list = join(broken, 'background', 'folder-bindings.json');
    for (const content of ['{', '[]', 'null']) {
      writeFileSync(list, content);
      expect(cloudBrainBoundFolders(brain.projectUrl, broken)).toEqual({
        kind: 'unreadable',
        registryPath: list,
        detail: expect.any(String),
      });
    }
    rmSync(list);
    mkdirSync(list);
    expect(cloudBrainBoundFolders(brain.projectUrl, broken)).toEqual({
      kind: 'unreadable',
      registryPath: list,
      detail: expect.any(String),
    });
  });
});

describe('with no state folder given, the lookup reads the running app’s own list', () => {
  function homeWithLists(): { home: string; beta: string; cloud: string } {
    const home = folder();
    const beta = folder();
    const cloud = folder();
    for (const [homeDir, dir] of [
      ['.openknowledge-beta', beta],
      ['.openknowledge-cloud', cloud],
    ] as const) {
      mkdirSync(join(home, homeDir, 'background'), { recursive: true });
      writeFileSync(
        join(home, homeDir, 'background', 'folder-bindings.json'),
        JSON.stringify({ version: 1, bindings: [bound(dir)] }),
      );
    }
    return { home, beta, cloud };
  }
  test('Beta finds the folder its own background process synced, not one in the Cloud app’s list', () => {
    const { home, beta, cloud } = homeWithLists();
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    expect(findCloudFolderBinding(beta)).toEqual({ ...brain, folder: realpathSync(beta) });
    expect(findCloudFolderBinding(cloud)).toBeUndefined();
  });

  test('the Cloud app still reads the list it already has', () => {
    const { home, beta, cloud } = homeWithLists();
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    expect(findCloudFolderBinding(cloud)).toEqual({ ...brain, folder: realpathSync(cloud) });
    expect(findCloudFolderBinding(beta)).toBeUndefined();
  });
});

describe('folders other installs on this computer sync', () => {
  function installRegistry(home: string, homeDirName: string, contents: string) {
    mkdirSync(join(home, homeDirName, 'background'), { recursive: true });
    writeFileSync(join(home, homeDirName, 'background', 'folder-bindings.json'), contents);
  }

  const stableRoot = (home: string) => join(home, DESKTOP_PRODUCTS.stable.userHomeDirName);
  const cloudRoot = (home: string) => join(home, DESKTOP_PRODUCTS.cloud.userHomeDirName);

  test("a folder another install syncs, one inside it and one around it are found under that install's name with the brain it syncs to, and this install's own folders are not", () => {
    const home = folder();
    const outer = realpathSync(folder());
    const cloudFolder = join(outer, 'Synced');
    const ownFolder = realpathSync(folder());
    mkdirSync(join(cloudFolder, 'inner'), { recursive: true });
    installRegistry(
      home,
      DESKTOP_PRODUCTS.cloud.userHomeDirName,
      JSON.stringify({
        version: 1,
        bindings: [bound(cloudFolder, 'https://cloud.example.com/brains/cloud-notes')],
      }),
    );
    installRegistry(
      home,
      DESKTOP_PRODUCTS.stable.userHomeDirName,
      JSON.stringify({
        version: 1,
        bindings: [bound(ownFolder, 'https://cloud.example.com/brains/terminal-notes')],
      }),
    );
    const cloud = {
      channel: 'cloud',
      productLabel: 'OpenKnowledge Cloud',
      folder: cloudFolder,
      projectUrl: 'https://cloud.example.com/brains/cloud-notes',
    };
    expect(otherInstallSyncing(cloudFolder, stableRoot(home), home)).toEqual({
      ...cloud,
      relation: 'same',
    });
    expect(otherInstallSyncing(join(cloudFolder, 'inner'), stableRoot(home), home)).toEqual({
      ...cloud,
      relation: 'inside',
    });
    expect(otherInstallSyncing(outer, stableRoot(home), home)).toEqual({
      ...cloud,
      relation: 'around',
    });
    expect(otherInstallSyncing(ownFolder, stableRoot(home), home)).toBeUndefined();
    expect(otherInstallSyncing(ownFolder, cloudRoot(home), home)).toEqual({
      channel: 'stable',
      productLabel: 'OpenKnowledge (Stable)',
      folder: ownFolder,
      projectUrl: 'https://cloud.example.com/brains/terminal-notes',
      relation: 'same',
    });
  });

  test('a folder typed in another letter case than the one another install syncs is found where the disk ignores case', (context) => {
    const home = folder();
    const synced = join(realpathSync(folder()), 'Notes');
    mkdirSync(join(synced, 'Inner'), { recursive: true });
    const typed = join(dirname(synced), 'notes');
    if (!existsSync(typed)) context.skip();
    installRegistry(
      home,
      DESKTOP_PRODUCTS.cloud.userHomeDirName,
      JSON.stringify({ version: 1, bindings: [bound(synced)] }),
    );
    expect(otherInstallSyncing(typed, stableRoot(home), home)).toEqual({
      channel: 'cloud',
      productLabel: 'OpenKnowledge Cloud',
      folder: synced,
      projectUrl: brain.projectUrl,
      relation: 'same',
    });
    expect(otherInstallSyncing(join(typed, 'Inner'), stableRoot(home), home)).toMatchObject({
      relation: 'inside',
    });
  });

  test('a folder another install recorded in another letter case than the disk uses is found by its on-disk spelling where the disk ignores case', (context) => {
    const home = folder();
    const onDisk = join(realpathSync(folder()), 'Notes');
    mkdirSync(onDisk);
    const recorded = join(dirname(onDisk), 'notes');
    if (!existsSync(recorded)) context.skip();
    installRegistry(
      home,
      DESKTOP_PRODUCTS.cloud.userHomeDirName,
      JSON.stringify({ version: 1, bindings: [bound(recorded)] }),
    );
    expect(otherInstallSyncing(onDisk, stableRoot(home), home)).toEqual({
      channel: 'cloud',
      productLabel: 'OpenKnowledge Cloud',
      folder: onDisk,
      projectUrl: brain.projectUrl,
      relation: 'same',
    });
  });

  test('a folder another install recorded through a symlink is found by its real path on any disk', () => {
    const home = folder();
    const real = realpathSync(folder());
    const link = join(folder(), 'link');
    symlinkSync(real, link);
    installRegistry(
      home,
      DESKTOP_PRODUCTS.cloud.userHomeDirName,
      JSON.stringify({ version: 1, bindings: [bound(link)] }),
    );
    expect(otherInstallSyncing(real, stableRoot(home), home)).toEqual({
      channel: 'cloud',
      productLabel: 'OpenKnowledge Cloud',
      folder: real,
      projectUrl: brain.projectUrl,
      relation: 'same',
    });
  });

  test.each(['{', '{}', '{"bindings":[{}]}'])(
    'an unreadable reservation never releases a folder to OSS (%s)',
    (contents) => {
      const home = folder();
      const own = join(home, '.openknowledge-oss');
      const target = folder();
      installRegistry(home, DESKTOP_PRODUCTS.stable.userHomeDirName, contents);
      const check = () =>
        otherInstallSyncing(target, own, home, undefined, { failClosedOnUnreadable: true });
      expect(check).toThrow(/Stable/);
      installRegistry(home, DESKTOP_PRODUCTS.stable.userHomeDirName, '{"bindings":[]}');
      expect(check()).toBeUndefined();
    },
  );

  test('Stable reports an unreadable OSS registry without blocking an unrelated folder', () => {
    const home = folder();
    installRegistry(home, DESKTOP_PRODUCTS.oss.userHomeDirName, '{');
    const problems: UnreadableOtherInstall[] = [];
    expect(
      otherInstallSyncing(folder(), stableRoot(home), home, (problem) => problems.push(problem)),
    ).toBeUndefined();
    expect(problems).toMatchObject([
      {
        productLabel: 'OpenKnowledge-OSS',
        registryPath: join(home, '.openknowledge-oss', 'background', 'folder-bindings.json'),
      },
    ]);
  });

  test('an unreadable row does not hide a known reservation in the same registry', () => {
    const home = folder();
    const synced = realpathSync(folder());
    installRegistry(
      home,
      DESKTOP_PRODUCTS.oss.userHomeDirName,
      JSON.stringify({ bindings: [{}, bound(synced)] }),
    );
    const problems: UnreadableOtherInstall[] = [];
    expect(
      otherInstallSyncing(synced, stableRoot(home), home, (problem) => problems.push(problem)),
    ).toMatchObject({
      channel: 'oss',
      relation: 'same',
      folder: synced,
    });
    expect(problems).toMatchObject([{ productLabel: 'OpenKnowledge-OSS' }]);
  });

  test('a list another install keeps that cannot be read is reported with its install and path, and the other installs are still checked', () => {
    const home = folder();
    const cloudFolder = realpathSync(folder());
    installRegistry(home, DESKTOP_PRODUCTS.beta.userHomeDirName, 'not json');
    installRegistry(
      home,
      DESKTOP_PRODUCTS.cloud.userHomeDirName,
      JSON.stringify({ version: 1, bindings: [bound(cloudFolder)] }),
    );
    const unreadable: UnreadableOtherInstall[] = [];
    expect(
      otherInstallSyncing(cloudFolder, stableRoot(home), home, (registry) => {
        unreadable.push(registry);
      }),
    ).toMatchObject({ productLabel: 'OpenKnowledge Cloud', relation: 'same' });
    expect(unreadable).toEqual([
      {
        productLabel: 'OpenKnowledge Beta',
        registryPath: join(
          home,
          DESKTOP_PRODUCTS.beta.userHomeDirName,
          'background',
          'folder-bindings.json',
        ),
        detail: expect.any(String),
      },
    ]);
  });
});
