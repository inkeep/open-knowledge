import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as filesystem from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AmbiguousIgnoreDirectoryError,
  IgnorePolicyUnavailableError,
  NonRegularIgnoreFileError,
} from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import { SafetyRefusedError } from './binding-safety/safety-model.ts';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import { locateDocTarget, resolveDocTarget } from './doc-target.ts';
import { changeAfterBirth } from './file-birth.test-helper.ts';
import { fileIdOf } from './file-id.ts';
import { createFolderFailureReporter } from './folder-diagnostics.ts';
import { createDaemonLogger } from './logger.ts';
import { observeSettled, type SettledInventoryDeps } from './settled-inventory.ts';
import { type BaselineEntity, buildSettledPlan } from './settled-plan.ts';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const CASE_INSENSITIVE_TMP = probeCaseInsensitiveTmp();

function fixture(outcome: 'refused' | 'absent' | 'unknown') {
  const folder = mkdtempSync(join(tmpdir(), 'ok-settled-read-policy-'));
  const outside = mkdtempSync(join(tmpdir(), 'ok-settled-outside-'));
  folders.push(folder, outside);
  const outsideFile = join(outside, 'kept.md');
  writeFileSync(outsideFile, '# Outside\n');
  writeFileSync(join(folder, 'guarded.md'), '# Original\n');
  writeFileSync(join(folder, 'healthy.md'), '# Healthy edit\n');
  const baseline: BaselineEntity[] = ['guarded', 'healthy'].map((name) => ({
    lane: 'document',
    key: `doc:${name}`,
    itemId: `doc:${name}`,
    relPath: `${name}.md`,
    digest: digest('# Original\n'),
    inode: null,
  }));
  const admitted: string[] = [];
  const failure = new Error('unexpected observer dependency failure');
  let changedAfterAdmission = false;
  const deps: SettledInventoryDeps = {
    boundFolder: folder,
    assertAdmitted: () => {},
    baseline: (inScope) => ({
      entities: baseline.filter((entry) => inScope(entry.relPath)),
      excluded: [],
    }),
    lane: () => 'document',
    walk: async () => ({
      document: ['guarded.md', 'healthy.md'],
      asset: [],
      outOfScope: 0,
      unlisted: [],
    }),
    readDocument: async (relPath) => {
      if (relPath !== 'guarded.md' || !changedAfterAdmission) {
        expect(await locateDocTarget(folder, relPath)).toMatchObject({ kind: 'found' });
        admitted.push(relPath);
      }
      if (relPath === 'guarded.md' && !changedAfterAdmission) {
        changedAfterAdmission = true;
        if (outcome === 'unknown') throw failure;
        unlinkSync(join(folder, relPath));
        if (outcome === 'refused') symlinkSync(outsideFile, join(folder, relPath));
      }
      return resolveDocTarget(folder, relPath);
    },
  };
  return { deps, admitted, outsideFile, failure };
}

function planOf(observation: Awaited<ReturnType<typeof observeSettled>>) {
  return buildSettledPlan({
    ...observation,
    cloud: { item: () => ({ kind: 'present', version: 'rev-1' }), occupant: () => null },
  });
}

test('a document refused after successful admission stays present with its baseline and a healthy sibling still plans', async () => {
  const { deps, admitted, outsideFile } = fixture('refused');
  const observation = await observeSettled(deps, { kind: 'rescan' });
  expect(admitted).toEqual(['guarded.md', 'healthy.md']);
  expect(observation.baseline.map((entry) => entry.relPath)).toEqual(['guarded.md', 'healthy.md']);
  expect(observation.local).toContainEqual(
    expect.objectContaining({
      kind: 'present',
      relPath: 'guarded.md',
      digest: expect.stringMatching(/^unreadable:/),
    }),
  );
  expect(observation.local).toContainEqual(
    expect.objectContaining({
      kind: 'present',
      relPath: 'healthy.md',
      digest: digest('# Healthy edit\n'),
    }),
  );
  expect(observation.stats.unreadable).toBe(1);
  const plan = planOf(observation);
  expect(plan.operations.some((op) => op.itemId === 'doc:guarded' && op.kind === 'delete')).toBe(
    false,
  );
  expect(plan.operations).toContainEqual(
    expect.objectContaining({ kind: 'update', itemId: 'doc:healthy' }),
  );
  expect(readFileSync(outsideFile, 'utf8')).toBe('# Outside\n');
});

test('confirmed absence after successful admission remains a deletion and does not hide a healthy sibling', async () => {
  const { deps, admitted } = fixture('absent');
  const observation = await observeSettled(deps, { kind: 'rescan' });
  expect(admitted).toEqual(['guarded.md', 'healthy.md']);
  expect(observation.local).toContainEqual({
    kind: 'absent',
    lane: 'document',
    relPath: 'guarded.md',
  });
  const plan = planOf(observation);
  expect(plan.operations).toContainEqual(
    expect.objectContaining({ kind: 'delete', itemId: 'doc:guarded' }),
  );
  expect(plan.operations).toContainEqual(
    expect.objectContaining({ kind: 'update', itemId: 'doc:healthy' }),
  );
});

test('an unknown reader exception still aborts observation rather than becoming a per-file refusal', async () => {
  const { deps, failure } = fixture('unknown');
  await expect(observeSettled(deps, { kind: 'rescan' })).rejects.toBe(failure);
});

test.each(['leaf', 'parent'] as const)(
  'a refused asset %s preserves its baseline without inferring deletion and healthy assets still hash',
  async (mode) => {
    const folder = mkdtempSync(join(tmpdir(), 'ok-inventory-assets-'));
    const outside = mkdtempSync(join(tmpdir(), 'ok-inventory-secret-'));
    folders.push(folder, outside);
    writeFileSync(join(outside, 'guarded.png'), 'outside secret');
    const guarded = mode === 'leaf' ? 'guarded.png' : 'alias/guarded.png';
    if (mode === 'parent') symlinkSync(outside, join(folder, 'alias'));
    else symlinkSync(join(outside, 'guarded.png'), join(folder, guarded));
    writeFileSync(join(folder, 'healthy.png'), 'healthy bytes');
    const baseline: BaselineEntity[] = [
      {
        lane: 'asset',
        key: 'asset:guarded',
        itemId: 'asset:guarded',
        relPath: guarded,
        digest: digest('original'),
        inode: null,
      },
    ];
    const observation = await observeSettled(
      {
        boundFolder: folder,
        assertAdmitted: () => {},
        baseline: () => ({ entities: baseline, excluded: [] }),
        lane: () => 'asset',
        walk: async () => ({
          document: [],
          asset: [guarded, 'healthy.png'],
          outOfScope: 0,
          unlisted: [],
        }),
        readDocument: async () => {
          throw new Error('not a document');
        },
      },
      { kind: 'rescan' },
    );
    expect(observation.local).toContainEqual(
      expect.objectContaining({
        kind: 'present',
        lane: 'asset',
        relPath: guarded,
        digest: expect.stringMatching(/^unreadable/),
      }),
    );
    expect(observation.local).toContainEqual(
      expect.objectContaining({
        kind: 'present',
        lane: 'asset',
        relPath: 'healthy.png',
        digest: digest('healthy bytes'),
      }),
    );
    expect(
      planOf(observation).operations.some(
        (op) => op.itemId === 'asset:guarded' && op.kind === 'delete',
      ),
    ).toBe(false);
    expect(observation.stats.unreadable).toBe(1);
  },
);

function guardedAssetObservation(assertAdmitted: (path: string) => void) {
  const folder = mkdtempSync(join(tmpdir(), 'ok-inventory-admission-'));
  folders.push(folder);
  writeFileSync(join(folder, 'guarded.png'), 'kept private bytes');
  writeFileSync(join(folder, 'healthy.png'), 'healthy bytes');
  return observeSettled(
    {
      boundFolder: folder,
      assertAdmitted,
      baseline: () => ({
        entities: [
          {
            lane: 'asset',
            key: 'asset:guarded',
            itemId: 'asset:guarded',
            relPath: 'guarded.png',
            digest: digest('baseline bytes'),
            inode: null,
          },
        ],
        excluded: [],
      }),
      lane: () => 'asset',
      walk: async () => ({
        document: [],
        asset: ['guarded.png', 'healthy.png'],
        outOfScope: 0,
        unlisted: [],
      }),
      readDocument: async () => {
        throw new Error('unexpected document read');
      },
    },
    { kind: 'rescan' },
  );
}

test.each(['EACCES', 'EIO'])(
  'asset admission %s at the open boundary preserves presence and healthy siblings',
  async (code) => {
    const failure = Object.assign(new Error('asset spelling unavailable'), { code });
    const observation = await guardedAssetObservation((path) => {
      if (path === 'guarded.png') throw failure;
    });
    expect(observation.local).toContainEqual({
      kind: 'present',
      lane: 'asset',
      relPath: 'guarded.png',
      inode: expect.stringMatching(/^-?\d+$/),
      digest: expect.stringMatching(/^unreadable:/),
    });
    expect(observation.local).toContainEqual(
      expect.objectContaining({
        kind: 'present',
        relPath: 'healthy.png',
        digest: digest('healthy bytes'),
      }),
    );
    expect(observation.stats.unreadable).toBe(1);
    expect(
      planOf(observation).operations.some(
        (op) => op.kind === 'delete' && op.itemId === 'asset:guarded',
      ),
    ).toBe(false);
  },
);

test.each([1, 2])(
  'permit revocation at asset admission check %i aborts classification',
  async (at) => {
    const failure = new SafetyRefusedError({
      reason: 'revoked',
      effect: 'asset-upload-start',
      generation: 2,
      phase: 'held',
      holds: ['branch-mismatch'],
    });
    let checked = 0;
    await expect(
      guardedAssetObservation(() => {
        if (++checked === at) throw failure;
      }),
    ).rejects.toBe(failure);
  },
);

test.each([new NonRegularIgnoreFileError(), new AmbiguousIgnoreDirectoryError()])(
  'a $name at asset open keeps the asset present and healthy siblings classifiable',
  async (failure) => {
    const observation = await guardedAssetObservation((path) => {
      if (path === 'guarded.png') throw failure;
    });
    expect(observation.local).toContainEqual(
      expect.objectContaining({
        kind: 'present',
        relPath: 'guarded.png',
        digest: expect.stringMatching(/^unreadable:/),
      }),
    );
    expect(observation.local).toContainEqual(
      expect.objectContaining({
        kind: 'present',
        relPath: 'healthy.png',
        digest: digest('healthy bytes'),
      }),
    );
    expect(
      planOf(observation).operations.some(
        (op) => op.kind === 'delete' && op.itemId === 'asset:guarded',
      ),
    ).toBe(false);
  },
);

test('an unmodeled asset admission failure still aborts classification', async () => {
  const failure = new Error('unmodeled admission fault');
  await expect(
    guardedAssetObservation(() => {
      throw failure;
    }),
  ).rejects.toBe(failure);
});

test('an unavailable policy keeps new lane-unknown paths outstanding and preserves known presence without blocking healthy siblings', async () => {
  const { deps } = fixture('refused');
  writeFileSync(join(deps.boundFolder, 'new.md'), '# New unpublished bytes\n');
  const failure = new IgnorePolicyUnavailableError('policy unavailable');
  const observation = await observeSettled(
    {
      ...deps,
      lane: (path) => {
        if (path !== 'healthy.md') throw failure;
        return 'document';
      },
      readDocument: (path) => resolveDocTarget(deps.boundFolder, path),
    },
    {
      kind: 'hints',
      hints: ['new.md', 'guarded.md', 'healthy.md'].map((relPath) => ({ scope: 'path', relPath })),
    },
  );
  expect(observation.unavailable).toEqual(['new.md', 'guarded.md']);
  expect(observation.stats.unreadable).toBe(2);
  expect(observation.local).toContainEqual(
    expect.objectContaining({
      kind: 'present',
      relPath: 'guarded.md',
      digest: expect.stringMatching(/^unreadable/),
    }),
  );
  expect(observation.baseline.map((entry) => entry.relPath)).toContain('guarded.md');
  expect(planOf(observation).operations).toContainEqual(
    expect.objectContaining({ kind: 'update', itemId: 'doc:healthy' }),
  );
  expect(planOf(observation).operations.some((op) => op.kind === 'delete')).toBe(false);
});

test.each([
  new Error('unknown lane classifier failure'),
  new SafetyRefusedError({
    reason: 'held',
    effect: 'remote-document-send',
    generation: 1,
    phase: 'held',
    holds: ['branch-mismatch'],
  }),
])(
  'an unexpected or safety lane failure remains global and preserves its identity: %s',
  async (failure) => {
    const { deps } = fixture('refused');
    await expect(
      observeSettled(
        {
          ...deps,
          lane: () => {
            throw failure;
          },
        },
        { kind: 'hints', hints: [{ scope: 'path', relPath: 'guarded.md' }] },
      ),
    ).rejects.toBe(failure);
  },
);

test.each(['EACCES', 'EPERM', 'EIO'])(
  'document read %s has the same present-unreadable isolation as asset reads',
  async (code) => {
    const { deps } = fixture('refused');
    const warnings: object[] = [];
    const diagnostic = createFolderFailureReporter({
      ...createDaemonLogger('observation-diagnostic-test', { level: 'silent' }),
      warn: (entry) => warnings.push(entry),
    });
    const failure = Object.assign(new Error('document unreadable'), { code });
    const observation = await observeSettled(
      {
        ...deps,
        onUnavailable: (error) => {
          diagnostic('entry', error);
          diagnostic('entry', error);
        },
        readDocument: async (path) => {
          return resolveDocTarget(deps.boundFolder, path, {
            realpath: filesystem.realpath,
            lstat: (name) => filesystem.lstat(name, { bigint: true }),
            readlink: filesystem.readlink,
            open: (name, flags) => {
              if (name.endsWith('/guarded.md')) return Promise.reject(failure);
              return filesystem.open(name, flags);
            },
          });
        },
      },
      {
        kind: 'hints',
        hints: ['guarded.md', 'healthy.md'].map((relPath) => ({ scope: 'path', relPath })),
      },
    );
    expect(warnings).toEqual([{ event: 'folder.entry-unavailable', cause: code }]);
    expect(observation.stats.unreadable).toBe(1);
    expect(observation.local).toContainEqual(
      expect.objectContaining({
        kind: 'present',
        relPath: 'guarded.md',
        digest: expect.stringMatching(/^unreadable/),
      }),
    );
    expect(planOf(observation).operations.some((op) => op.kind === 'delete')).toBe(false);
    expect(planOf(observation).operations).toContainEqual(
      expect.objectContaining({ kind: 'update', itemId: 'doc:healthy' }),
    );
  },
);

function caseVariantHint(held: 'unbound' | 'entity' | 'excluded') {
  const folder = mkdtempSync(join(tmpdir(), 'ok-inventory-case-'));
  folders.push(folder);
  const body = 'port: 8080\n';
  writeFileSync(join(folder, 'config.yaml'), body);
  const entityAt = (relPath: string): BaselineEntity => ({
    lane: 'document',
    key: 'doc:config',
    itemId: 'doc:config',
    relPath,
    digest: digest(body),
    inode: fileIdOf(lstatSync(join(folder, 'config.yaml'), { bigint: true })),
  });
  const entities =
    held === 'unbound'
      ? [entityAt('config.yaml')]
      : held === 'entity'
        ? [entityAt('Config.yaml')]
        : [];
  const excluded = held === 'excluded' ? ['Config.yaml'] : [];
  const deps: SettledInventoryDeps = {
    boundFolder: folder,
    assertAdmitted: () => {},
    baseline: (inScope) => ({
      entities: entities.filter((entity) => inScope(entity.relPath)),
      excluded: excluded.filter((relPath) => inScope(relPath)),
    }),
    lane: () => 'document',
    walk: async () => ({ document: [], asset: [], outOfScope: 0, unlisted: [] }),
    readDocument: (relPath) => resolveDocTarget(folder, relPath),
  };
  const observe = () =>
    observeSettled(deps, { kind: 'hints', hints: [{ scope: 'path', relPath: 'Config.yaml' }] });
  return { folder, body, observe };
}

test.runIf(CASE_INSENSITIVE_TMP)(
  'a hint at an unbound older letter case of a bound file observes no file of its own and plans no create',
  async () => {
    const { folder, observe } = caseVariantHint('unbound');
    expect(existsSync(join(folder, 'Config.yaml'))).toBe(true);
    const observation = await observe();
    expect(readdirSync(folder)).toEqual(['config.yaml']);
    expect(observation.baseline).toEqual([]);
    expect
      .soft(observation.local)
      .not.toContainEqual(expect.objectContaining({ kind: 'present', relPath: 'Config.yaml' }));
    expect.soft(planOf(observation).operations.map((op) => op.kind)).not.toContain('create');
  },
);

test.runIf(CASE_INSENSITIVE_TMP).each([
  { held: 'entity', as: 'a baseline entity' },
  { held: 'excluded', as: 'an excluded mapping path' },
] as const)(
  'a hint at Config.yaml held as $as stays present with its digest while the disk spells it config.yaml',
  async ({ held }) => {
    const { folder, body, observe } = caseVariantHint(held);
    const observation = await observe();
    expect(readdirSync(folder)).toEqual(['config.yaml']);
    expect(observation.local).toContainEqual(
      expect.objectContaining({
        kind: 'present',
        lane: 'document',
        relPath: 'Config.yaml',
        digest: digest(body),
      }),
    );
    expect(planOf(observation).operations).toEqual([]);
  },
);

test("an unmapped document on a deleted document's reused inode carries its own birth, so settling plans a delete and a create", async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ok-settled-birth-'));
  folders.push(folder);
  writeFileSync(join(folder, 'unrelated.md'), '# Unrelated\n');
  await changeAfterBirth(join(folder, 'unrelated.md'));
  const file = statSync(join(folder, 'unrelated.md'), { bigint: true });
  const baseline: BaselineEntity[] = [
    {
      lane: 'document',
      key: 'doc:note',
      itemId: 'doc:note',
      relPath: 'note.md',
      digest: digest('# Note\n'),
      inode: fileIdOf(file),
      fileBirth: String(file.birthtimeNs - 1n),
    },
  ];
  const deps: SettledInventoryDeps = {
    boundFolder: folder,
    assertAdmitted: () => {},
    baseline: (inScope) => ({
      entities: baseline.filter((entry) => inScope(entry.relPath)),
      excluded: [],
    }),
    lane: () => 'document',
    walk: async () => ({ document: ['unrelated.md'], asset: [], outOfScope: 0, unlisted: [] }),
    readDocument: (relPath) => resolveDocTarget(folder, relPath),
  };

  const observation = await observeSettled(deps, { kind: 'rescan' });

  expect(observation.local).toContainEqual(
    expect.objectContaining({ relPath: 'unrelated.md', fileBirth: String(file.birthtimeNs) }),
  );
  expect(planOf(observation).operations.map((op) => op.kind)).toEqual(['delete', 'create']);
});
