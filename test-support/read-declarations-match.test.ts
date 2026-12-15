import { afterEach, describe, expect, test, vi } from 'vitest';
import { declares, matchingPaths, withDerivedReads } from './read-declarations-match';

let preparationRun = 0;

afterEach(() => vi.restoreAllMocks());

describe('read declaration matching', () => {
  test('derived coverage prepares literal membership once for all queried paths', () => {
    const derived = Array.from({ length: 32 }, (_, index) => `pkg/source-${index}.ts`);
    const coverage = withDerivedReads(
      { include: ['pkg/**/*.json'], exclude: ['pkg/source-0.ts'] },
      derived,
    );
    let memberReads = 0;
    const include = new Proxy(coverage.include, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) memberReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const observed = { ...coverage, include };
    expect(declares(observed, 'pkg/source-1.ts')).toBe(true);
    expect(memberReads).toBeGreaterThan(0);
    const preparedReads = memberReads;
    expect(derived.map((path) => declares(observed, path))).toEqual([
      false,
      ...derived.slice(1).map(() => true),
    ]);
    expect(declares(observed, 'pkg/settings.json')).toBe(true);
    expect(declares(observed, 'pkg/missing.ts')).toBe(false);
    expect(memberReads).toBe(preparedReads);
  });

  test('a repeated glob does not repeat brace preparation for each path', () => {
    preparationRun += 1;
    const prefix = `preparation-${preparationRun}`;
    const glob = `${prefix}/{first,second}/**/*.{ts,json}`;
    const indexOf = String.prototype.indexOf;
    let preparations = 0;
    vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (
      this: string,
      search,
      position,
    ) {
      if (String(this) === glob && search === '{') preparations += 1;
      return indexOf.call(this, search, position);
    });
    expect(declares({ include: [glob] }, `${prefix}/first/start.ts`)).toBe(true);
    expect(preparations).toBeGreaterThan(0);
    const prepared = preparations;
    expect(
      [
        `${prefix}/second/nested/input.json`,
        `${prefix}/third/input.ts`,
        `${prefix}/first/input.md`,
      ].map((path) => declares({ include: [glob] }, path)),
    ).toEqual([true, false, false]);
    expect(preparations).toBe(prepared);
  });

  test('current include and exclude contents decide each lookup', () => {
    const include = ['first.ts'];
    const exclude: string[] = [];
    const declaration = { include, exclude };
    expect(declares(declaration, 'first.ts')).toBe(true);
    include[0] = 'second.ts';
    expect(declares(declaration, 'first.ts')).toBe(false);
    expect(declares(declaration, 'second.ts')).toBe(true);
    exclude.push('second.ts');
    expect(declares(declaration, 'second.ts')).toBe(false);
    exclude.length = 0;
    expect(declares(declaration, 'second.ts')).toBe(true);
    const nextCoverage = withDerivedReads(declaration, ['third.ts']);
    const previousCoverage = withDerivedReads(declaration, ['fourth.ts']);
    expect(declares(nextCoverage, 'third.ts')).toBe(true);
    expect(declares(previousCoverage, 'third.ts')).toBe(false);
  });

  test('a root glob finds the listed paths it matches, walking the listing only for a wildcard', () => {
    class ScannedListing extends Set<string> {
      scans = 0;
      override [Symbol.iterator](): SetIterator<string> {
        this.scans += 1;
        return super[Symbol.iterator]();
      }
    }
    const listed = new ScannedListing(['pkg/a.ts', 'pkg/b.json', 'pkg/sub/c.ts', 'other/a.ts']);
    const found = (glob: string) => [...matchingPaths(glob, listed)].sort();

    expect(found('pkg/a.ts')).toEqual(['pkg/a.ts']);
    expect(found('pkg/missing.ts')).toEqual([]);
    expect(found('pkg/{a.ts,b.json,gone.md}')).toEqual(['pkg/a.ts', 'pkg/b.json']);
    expect(listed.scans).toBe(0);

    expect(found('pkg/**/*.ts')).toEqual(['pkg/a.ts', 'pkg/sub/c.ts']);
    expect(found('pkg/*.{ts,json}')).toEqual(['pkg/a.ts', 'pkg/b.json']);
    expect(found('pkg/{sub/*.ts,b.json}')).toEqual(['pkg/b.json', 'pkg/sub/c.ts']);
    expect(listed.scans).toBe(3);
    expect(() => matchingPaths('pkg/{nested{a,b}}', listed)).toThrow(
      'has a nested or unterminated brace alternation',
    );
  });

  test('an invalid alternation fails only when matching reaches it', () => {
    const coverage = withDerivedReads({ include: ['pkg/**/*.ts', 'invalid/{nested{a,b}}'] }, []);
    expect(declares(coverage, 'pkg/code.ts')).toBe(true);
    expect(() => declares(coverage, 'pkg/data.json')).toThrow(
      'has a nested or unterminated brace alternation',
    );
    expect(
      declares({ include: ['pkg/**/*.ts'], exclude: ['invalid/{open'] }, 'pkg/data.json'),
    ).toBe(false);
  });
});
