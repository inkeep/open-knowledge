import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BRAIN_CHECK_HELPER_COMMAND } from '../../brain-checks/helper-command.ts';
import { AnsweredSchema } from '../../brain-checks/questions.ts';

export function inventoryPreload(holdMs: number): string {
  const url = new URL(import.meta.url);
  url.searchParams.set('holdMs', String(holdMs));
  return `--import=${url.href}`;
}

function holdAfterDisconnect(record: string, holdMs: number): void {
  process.prependOnceListener('disconnect', () => {
    const db = new DatabaseSync(join(homedir(), 'inventory-hold.sqlite'), { timeout: holdMs });
    process.once('exit', () => writeFileSync(`${record}.exit`, ''));
    writeFileSync(`${record}.disconnected`, '');
    db.exec('BEGIN IMMEDIATE');
    db.close();
  });
}

const holdMs = new URL(import.meta.url).searchParams.get('holdMs');
const send = process.send;
if (holdMs !== null && process.argv[2] === 'host' && process.argv[3] === '--host-kind') {
  process.once('disconnect', () => process.exit(0));
} else if (
  holdMs !== null &&
  process.argv[2] === BRAIN_CHECK_HELPER_COMMAND &&
  send !== undefined
) {
  let answered = false;
  const observed: NonNullable<NodeJS.Process['send']> = function (this: NodeJS.Process, ...args) {
    const sent = Reflect.apply(send, this, args);
    if (!answered && AnsweredSchema.safeParse(args[0]).success) {
      answered = true;
      const record = join(homedir(), `inventory-helper-${process.ppid}-${process.pid}`);
      if (Number(holdMs) > 0) holdAfterDisconnect(record, Number(holdMs));
      writeFileSync(record, '');
    }
    return sent;
  };
  process.send = observed;
}
