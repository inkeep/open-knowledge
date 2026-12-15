import { existsSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const saveDir = process.env.OK_TEST_FOLDER_EDIT_SAVE_DIR;
if (saveDir === undefined) throw new Error('OK_TEST_FOLDER_EDIT_SAVE_DIR is not set');
const saved = join(saveDir, 'saved');
const crashed = join(saveDir, 'crashed');
let stopping = false;

process.on('disconnect', () => process.exit(0));
process.on('message', (message) => {
  if (message?.type === 'init') {
    writeFileSync(join(saveDir, `ready-${process.pid}`), '');
    process.send({ type: 'ready' });
    return;
  }
  if (message?.type !== 'shutdown' || stopping) return;
  stopping = true;
  const unsaved = existsSync(join(saveDir, 'unsaved'));
  const stop = () => {
    if (unsaved) process.send({ type: 'shutdown-settled' });
    process.send({ type: 'stopped' }, () => process.exit(0));
  };
  const watcher = watch(saveDir, () => {
    if (existsSync(crashed)) process.exit(1);
    if (!existsSync(saved)) return;
    watcher.close();
    stop();
  });
  if (unsaved) process.send({ type: 'shutdown-pending' });
  if (existsSync(saved)) {
    watcher.close();
    stop();
  }
});
