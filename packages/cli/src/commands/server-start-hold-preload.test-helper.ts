import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const holdDirectory = process.env.OK_TEST_SERVER_START_HOLD_DIR;

if (holdDirectory !== undefined && process.argv[2] === 'start') {
  const parent = process.ppid;
  writeFileSync(join(holdDirectory, 'held'), '');
  await new Promise<never>(() => {
    setInterval(() => {
      if (process.ppid !== parent || !existsSync(holdDirectory)) process.exit(1);
    }, 50);
  });
}
