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
