import { Bash, InMemoryFs } from 'just-bash/browser';
import { expect, test } from 'vitest';
import { execSettled, RefusalLog } from './refusals.ts';

const RLO = String.fromCodePoint(0x202e);
const SHOWN_RLO = `${String.fromCharCode(92)}u202e`;

test('a refused path with a bidi override shows escaped in the shell error, and is recorded exactly', () => {
  const log = new RefusalLog();

  const error = log.refuse('secret-path', 'open', `/project/.ssh/id${RLO}x`);

  expect(error.message).toBe(`EACCES: secret-path, open '/project/.ssh/id${SHOWN_RLO}x'`);
  expect(log.entries().map((entry) => entry.path)).toEqual([`/project/.ssh/id${RLO}x`]);
});

class FaultingWrites extends InMemoryFs {
  override async writeFile(...args: Parameters<InMemoryFs['writeFile']>): Promise<void> {
    const [path, content] = args;
    if (path.endsWith('/out.txt') && content.length > 0) throw new Error('host write fault');
    return super.writeFile(...args);
  }
}

test('a host fault without a filesystem code still rejects exec after an earlier limit', async () => {
  const bash = new Bash({ fs: new FaultingWrites(), executionLimits: { maxAwkIterations: 10 } });

  await expect(
    execSettled(bash, "awk 'BEGIN { for (i=0;i<11;i++) x++ }' || true; echo x > out.txt"),
  ).rejects.toThrow('host write fault');
});
