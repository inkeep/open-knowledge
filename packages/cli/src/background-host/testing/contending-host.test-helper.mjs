import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [home, hold, releasePath, deadline] = process.argv.slice(2);
const record = join(home, '.openknowledge-cloud', 'run', 'gateway.lock');
const waiting = new Int32Array(new SharedArrayBuffer(4));
const waitForRelease = () => {
  while (!fs.existsSync(releasePath)) {
    const left = Number(deadline) - Date.now();
    if (left <= 0) process.exit(1);
    Atomics.wait(waiting, 0, 0, Math.min(20, left));
  }
};
process.once('disconnect', () => process.exit(0));
if (hold === 'before-replacing') {
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (path) => {
    if (path === record) {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
      process.send('replacing');
      waitForRelease();
    }
    unlink(path);
  };
  syncBuiltinESMExports();
}
if (hold === 'at-exit')
  process.once('exit', () => {
    fs.writeFileSync(`${releasePath}.exiting`, '');
    waitForRelease();
  });

const { runBackgroundHost } = await import('../host/run-host.ts');
const host = await runBackgroundHost({
  kind: 'cli',
  trigger: 'user',
  channel: 'cloud',
  port: 0,
  home,
  bundlePath: null,
  cliEntry: fileURLToPath(new URL('../../../dist/cli.mjs', import.meta.url)),
  exitProcess: true,
});
if (typeof host === 'string') process.send(host, () => process.disconnect());
else {
  process.on('message', (message) => {
    if (message === 'stop') void host.stop('stop');
  });
  process.send('running');
}
