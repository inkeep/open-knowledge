import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { z } from 'zod';

const [mode, path] = z
  .tuple([z.enum(['host', 'held-host', 'checkpoint']), z.string().min(1)])
  .parse(process.argv.slice(2));

if (mode === 'held-host') {
  const copyFileSync = fs.copyFileSync;
  fs.copyFileSync = (source, destination, flags) => {
    if (source === path) {
      fs.writeSync(1, 'copy-paused\n');
      assert.equal(fs.readFileSync(0, 'utf8'), 'resume\n');
    }
    copyFileSync(source, destination, flags);
  };
  syncBuiltinESMExports();
}

const { createStartupLog, openHostLog } = await import('./host-log.ts');
if (mode === 'checkpoint') {
  createStartupLog({ path, source: 'cli-launch' }).checkpoint('launcher-enter');
} else {
  const log = openHostLog(path);
  try {
    log.logger.info({ source: 'host', phase: 'host-log-open' });
  } finally {
    log.close();
  }
}
fs.writeSync(1, 'complete\n');
