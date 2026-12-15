import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { judgeBrainFile } from '@inkeep/openknowledge-local-brain/brain-file-admission';
import { setupBrainFileAdmissionHost } from '../../utility/brain-file-admission-host.ts';

const NEVER_ANSWERS = 'never-answers.md';
const EXITS_FIRST = 'exits-first.md';
const STALLS_IN_A_PROBE = 'stalls-in-a-probe.md';
const CANNOT_DECIDE = 'cannot-decide.md';

const STALLED_PROBE = `
const socket = require('node:net').connect(Number(process.argv[1]), '127.0.0.1');
socket.resume();
socket.on('close', () => process.exit(0));
socket.on('error', () => process.exit(0));
`;

function runStalledProbe(brainFolder: string): void {
  const port = readFileSync(join(brainFolder, 'stalled-probe-port'), 'utf8').trim();
  const { NODE_OPTIONS: _inherited, ...env } = process.env;
  spawnSync(process.execPath, ['-e', STALLED_PROBE, port], { env, stdio: 'ignore' });
}

function unreadableIgnoreRules(): TypeError {
  return Object.assign(new TypeError('the ignore rules could not be read'), { code: 'EACCES' });
}

process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));

setupBrainFileAdmissionHost(
  {
    on: (_event, handler) => process.on('message', (data: unknown) => handler({ data })),
    postMessage: (value) => process.send?.(value),
  },
  (brainFolder, file) => {
    if (file.endsWith(NEVER_ANSWERS)) return new Promise(() => {});
    if (file.endsWith(EXITS_FIRST)) process.exit(3);
    if (file.endsWith(STALLS_IN_A_PROBE)) {
      runStalledProbe(brainFolder);
      return Promise.resolve({ kind: 'not-ignored' });
    }
    if (file.endsWith(CANNOT_DECIDE))
      return Promise.resolve({ kind: 'undecided', cause: unreadableIgnoreRules() });
    return judgeBrainFile(brainFolder, file);
  },
);
