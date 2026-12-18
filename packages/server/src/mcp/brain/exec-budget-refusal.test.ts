import { expect, test } from 'vitest';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import { registeredExec } from './exec-tool.test-helper.ts';

async function refusalMessage(store: ReturnType<typeof memoryStore>, command: string) {
  const { structuredContent } = await registeredExec(store).handler({ command });
  expect(structuredContent).toMatchObject({ error: { code: 'exec-budget-exceeded' } });
  return (structuredContent as { error: { message: string } }).error.message;
}

test('a refused loop names the operation limit and leaves out the move rules', async () => {
  const message = await refusalMessage(
    memoryStore({ 'a.md': 'alpha\n' }),
    'while true; do true; done',
  );
  expect(message).toContain('shell operations');
  expect(message).not.toContain('spellings');
  expect(message).not.toContain('20 seconds');
});

test('a refused move gives the move rules', async () => {
  const assets = Object.fromEntries(
    Array.from({ length: 11 }, (_, index) => [`img/i${index}.png`, { byteLength: 3 }]),
  );
  const message = await refusalMessage(
    memoryStore({ 'a.md': '![First](img/i0.png)\n' }, [], { assets }),
    'mkdir media && mv img/*.png media/',
  );
  expect(message).toContain('spellings');
  expect(message).not.toContain('shell operations');
});

test('a move stopped by the read budget names that budget and not the link check', async () => {
  const message = await refusalMessage(
    memoryStore({ 'a.md': 'x'.repeat(64 * 1024 * 1024 + 1), 'b.md': 'old\n' }),
    'mv a.md b.md',
  );
  expect(message).toContain('64 MiB read in one call');
  expect(message).not.toContain('link-check');
});

test.each([
  'html-to-markdown',
  'html-to-markdown < source.html',
  'cat source.html | html-to-markdown',
  'html-to-markdown 2>/dev/null',
  'html-to-markdown > captured.md; true',
])('an HTML limit prevents the entire write with %s', async (command) => {
  const html = '<p>'.repeat(16_382);
  const store = memoryStore({ 'note.md': 'original\n', 'source.html': html });
  const exec = registeredExec(
    store,
    undefined,
    undefined,
    {},
    {
      persistence: {
        replayStoredState: store.replayStoredState,
        commitStagedWrites: async ({ writes }) => {
          for (const write of writes) store.commit(write.documentName, write.update);
          return { kind: 'committed', committed: [], unsettled: [] };
        },
      },
    },
  );
  const prefix = 'echo staged >> note.md';
  const result = await exec.handler({
    command: `${prefix}; ${command}`,
    ...(command.includes('source.html') ? {} : { stdin: html }),
  });
  expect(result.structuredContent).toMatchObject({
    exitCode: 1,
    stdout: '',
    wrote: [],
    unchanged: [],
    advisories: [],
    enrichedPaths: [],
    error: {
      code: 'exec-budget-exceeded',
      retryable: false,
      message: expect.stringMatching(
        /HTML nodes\. Split the HTML into sections.*Nothing was applied/,
      ),
    },
  });
  expect(store.headText('note.md')).toBe('original\n');
  await exec.handler({ command: prefix });
  expect(store.headText('note.md')).toBe('original\nstaged\n');
});

test('HTML over the input length fails the command and keeps earlier writes', async () => {
  const store = memoryStore({ 'note.md': 'original\n', 'source.html': 'a'.repeat(5_242_881) });
  const exec = registeredExec(
    store,
    undefined,
    undefined,
    {},
    {
      persistence: {
        replayStoredState: store.replayStoredState,
        commitStagedWrites: async ({ writes }) => {
          for (const write of writes) store.commit(write.documentName, write.update);
          return { kind: 'committed', committed: [], unsettled: [] };
        },
      },
    },
  );
  const result = await exec.handler({
    command: 'echo staged >> note.md; html-to-markdown < source.html',
  });
  expect(result.structuredContent).toMatchObject({ exitCode: 1, stdout: '' });
  expect(result.structuredContent).not.toHaveProperty('error');
  expect(store.headText('note.md')).toBe('original\nstaged\n');
});
