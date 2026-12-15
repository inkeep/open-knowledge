import type { LineMatcherCompileRequest, LineMatcherFactory } from 'just-bash/browser';
import { describe, expect, test } from 'vitest';
import { createBrainBash, RefusingBaseFileSystem, runBrainCommand } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';
import { execSettled } from './refusals.ts';

const FILES = {
  'notes.md': 'alpha one\nbeta chosen\ngamma one\ndelta chosen one\n',
};

function selectingFactory(selected: (line: string) => boolean): {
  readonly factory: LineMatcherFactory;
  readonly requests: LineMatcherCompileRequest[];
} {
  const requests: LineMatcherCompileRequest[] = [];
  return {
    requests,
    factory: {
      compile(request) {
        requests.push(request);
        return {
          matchLines(content, lineCount) {
            const lines = content.split('\n').slice(0, lineCount);
            return {
              matches: Uint8Array.from(lines, (line) => (selected(line) ? 1 : 0)),
              scannedLines: lineCount,
            };
          },
        };
      },
    },
  };
}

async function shell(factory?: LineMatcherFactory) {
  const store = memoryStore(FILES);
  return createBrainBash(
    new RefusingBaseFileSystem(store.refusals),
    new CrdtFileSystem(store),
    factory === undefined ? {} : { lineMatcherFactory: factory },
  );
}

const COMMANDS = [
  ['grep', 'grep one notes.md'],
  ['egrep', 'egrep "o[n]e" notes.md'],
  ['fgrep', 'fgrep one notes.md'],
  ['rg', 'rg -N one notes.md'],
] as const;

describe('a line matcher factory given to the brain shell', () => {
  test.each(COMMANDS)('decides the lines %s prints through its wrapper', async (_name, command) => {
    const { factory, requests } = selectingFactory((line) => line.includes('chosen'));
    const result = await execSettled(await shell(factory), command);
    expect(result).toMatchObject({
      stdout: 'beta chosen\ndelta chosen one\n',
      exitCode: 0,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.flags).toContain('g');
  });

  test.each(COMMANDS)('leaves %s to its own regex without a factory', async (_name, command) => {
    const result = await execSettled(await shell(), command);
    expect(result).toMatchObject({
      stdout: 'alpha one\ngamma one\ndelta chosen one\n',
      exitCode: 0,
    });
  });

  test('reaches the shell a brain command runs in', async () => {
    const { factory, requests } = selectingFactory((line) => line.startsWith('gamma'));
    const result = await runBrainCommand({
      store: memoryStore(FILES),
      command: 'grep -c one notes.md',
      lineMatcherFactory: factory,
    });
    expect(result).toMatchObject({ stdout: '1\n', exitCode: 0 });
    expect(requests.map(({ source }) => source)).toEqual(['one']);
  });
});
