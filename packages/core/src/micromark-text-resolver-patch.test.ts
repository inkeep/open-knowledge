import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';

interface Token {
  type: string;
  start: number;
  end: number;
}

type ResolverEvent = [kind: 'enter' | 'exit', token: Token, context: undefined];

interface TextResolverModule {
  resolver: {
    resolveAll: (events: ResolverEvent[], context: undefined) => ResolverEvent[];
  };
}

function packageRootOf(path: string): string {
  const dir = dirname(path);
  if (existsSync(join(dir, 'package.json'))) return dir;
  if (dirname(dir) === dir) throw new Error(`No package.json above ${path}`);
  return packageRootOf(dir);
}

const MICROMARK_DIR = packageRootOf(createRequire(import.meta.url).resolve('micromark'));

const BUILDS = ['lib/initialize/text.js', 'dev/lib/initialize/text.js'] as const;

async function loadResolver(build: (typeof BUILDS)[number]) {
  const resolverModule = (await import(
    pathToFileURL(join(MICROMARK_DIR, build)).href
  )) as TextResolverModule;
  return resolverModule.resolver.resolveAll;
}

function eventsOf(types: readonly string[]): ResolverEvent[] {
  return types.flatMap((type, index): ResolverEvent[] => {
    const token = { type, start: index, end: index + 1 };
    return [
      ['enter', token, undefined],
      ['exit', token, undefined],
    ];
  });
}

describe.each(BUILDS)('the patched micromark text resolver in %s', (build) => {
  test('merges each run of adjacent data tokens into its first token and keeps every other event in order', async () => {
    const resolveAll = await loadResolver(build);

    const resolved = resolveAll(
      eventsOf(['data', 'data', 'lineEnding', 'data', 'lineEnding', 'data', 'data', 'data']),
      undefined,
    );

    expect(resolved.map(([kind, token]) => [kind, token.type, token.start, token.end])).toEqual([
      ['enter', 'data', 0, 2],
      ['exit', 'data', 0, 2],
      ['enter', 'lineEnding', 2, 3],
      ['exit', 'lineEnding', 2, 3],
      ['enter', 'data', 3, 4],
      ['exit', 'data', 3, 4],
      ['enter', 'lineEnding', 4, 5],
      ['exit', 'lineEnding', 4, 5],
      ['enter', 'data', 5, 8],
      ['exit', 'data', 5, 8],
    ]);
  });

  test('writes each event at most once however many runs of data tokens one paragraph holds', async () => {
    const resolveAll = await loadResolver(build);
    const runs = 1_000;
    const events = eventsOf(
      Array.from({ length: runs }, () => ['data', 'data', 'data', 'lineEnding']).flat(),
    );
    const inputLength = events.length;
    let elementWrites = 0;
    const counted = new Proxy(events, {
      set(target, key, value, receiver) {
        if (key !== 'length') elementWrites += 1;
        return Reflect.set(target, key, value, receiver);
      },
      deleteProperty(target, key) {
        elementWrites += 1;
        return Reflect.deleteProperty(target, key);
      },
    });

    const resolved = resolveAll(counted, undefined);

    expect(resolved).toHaveLength(runs * 4);
    expect(elementWrites).toBeLessThanOrEqual(inputLength);
  });
});
