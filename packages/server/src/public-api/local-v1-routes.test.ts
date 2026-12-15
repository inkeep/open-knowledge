import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { BRAIN_PUBLIC_API_FAMILIES } from '@inkeep/openknowledge-core/public-api/brain-routes';
import { describe, expect, test } from 'vitest';
import {
  LOCAL_V1_NOT_SERVED,
  LOCAL_V1_REFUSED,
  localV1RefusedProcedures,
  localV1Routes,
  localV1ServedProcedures,
} from './local-v1-routes.ts';

type ContractRouter = Parameters<typeof listPublicApiProcedures>[0];

const LOCAL_FAMILIES: ReadonlySet<string> = new Set(BRAIN_PUBLIC_API_FAMILIES);
const LOCAL_ME_FAMILIES: ReadonlySet<string> = new Set(['settings', 'brains']);
const LOCAL_BRAIN_PROCEDURES: ReadonlySet<string> = new Set(['get', 'update']);
function dotted(path: readonly string[]): string {
  return path.join('.');
}

function inLocalScope(path: readonly string[]): boolean {
  const [root, family] = path;
  return (
    (root === 'brains' && family !== undefined && LOCAL_FAMILIES.has(family)) ||
    (root === 'brains' && path.length === 2 && LOCAL_BRAIN_PROCEDURES.has(family ?? '')) ||
    (root === 'me' && family !== undefined && LOCAL_ME_FAMILIES.has(family))
  );
}

function covers(prefix: string, procedure: string): boolean {
  return procedure === prefix || procedure.startsWith(`${prefix}.`);
}

function classificationFaults(contract: ContractRouter): string[] {
  const owners = new Map<string, string[]>();
  for (const { path } of listPublicApiProcedures(contract)) {
    if (inLocalScope(path)) owners.set(dotted(path), []);
  }
  for (const [slice, { contract: sliceContract }] of Object.entries(localV1Routes)) {
    for (const { path } of listPublicApiProcedures(sliceContract)) {
      const procedure = dotted(path);
      const claimed = owners.get(procedure);
      if (claimed === undefined) owners.set(procedure, [`outside the local scope (${slice})`]);
      else claimed.push(slice);
    }
  }
  for (const prefix of Object.keys(LOCAL_V1_NOT_SERVED)) {
    const covered = [...owners.keys()].filter((procedure) => covers(prefix, procedure));
    if (covered.length === 0) owners.set(prefix, ['a LOCAL_V1_NOT_SERVED entry naming nothing']);
    for (const procedure of covered) owners.get(procedure)?.push(`LOCAL_V1_NOT_SERVED`);
  }
  return [...owners]
    .filter(([, claimed]) => claimed.length !== 1)
    .map(([procedure, claimed]) =>
      claimed.length === 0
        ? `${procedure}: unclassified; add it to localV1Routes or LOCAL_V1_NOT_SERVED`
        : `${procedure}: ${claimed.join(', ')}`,
    )
    .sort();
}

const REFUSED_WRITES = [
  'brains.assets.delete',
  'brains.assets.duplicate',
  'brains.assets.move',
  'brains.documents.content.findReplace',
  'brains.documents.content.frontmatter.patch',
  'brains.documents.content.write',
  'brains.documents.create',
  'brains.documents.delete',
  'brains.documents.duplicate',
  'brains.documents.move',
  'brains.documents.undo',
  'brains.documents.versions.restore',
  'brains.files.import',
  'brains.folders.create',
  'brains.folders.delete',
  'brains.folders.duplicate',
  'brains.folders.move',
  'brains.symlinks.delete',
];

describe('localV1Routes classification', () => {
  test('every local brain server serves the brain read and rename', () => {
    const always = localV1ServedProcedures(new Set());
    expect(always.has('brains.get')).toBe(true);
    expect(always.has('brains.update')).toBe(true);
  });

  test('classifies every brain-family procedure and the me families a local server serves exactly once', () => {
    expect(classificationFaults(publicApiContract)).toEqual([]);
  });

  test('names as refused the content writes, each of which a slice serves', () => {
    const always = localV1ServedProcedures(new Set());
    expect([...localV1RefusedProcedures()].sort()).toEqual(REFUSED_WRITES);
    expect(REFUSED_WRITES.filter((procedure) => !always.has(procedure as never))).toEqual([]);
    expect(Object.keys(LOCAL_V1_REFUSED).sort()).toEqual(REFUSED_WRITES);
  });

  test('reports a contract procedure no slice or not-served entry claims', () => {
    const planted = {
      ...publicApiContract,
      brains: {
        ...publicApiContract.brains,
        documents: {
          ...publicApiContract.brains.documents,
          planted: publicApiContract.brains.documents.get,
        },
      },
    };
    expect(classificationFaults(planted)).toEqual([
      'brains.documents.planted: unclassified; add it to localV1Routes or LOCAL_V1_NOT_SERVED',
    ]);
  });

  test('reports a me.brains procedure no slice or not-served entry claims', () => {
    const planted = {
      ...publicApiContract,
      me: {
        ...publicApiContract.me,
        brains: {
          ...publicApiContract.me.brains,
          planted: publicApiContract.me.brains.markOpened,
        },
      },
    };
    expect(classificationFaults(planted)).toEqual([
      'me.brains.planted: unclassified; add it to localV1Routes or LOCAL_V1_NOT_SERVED',
    ]);
  });
});
