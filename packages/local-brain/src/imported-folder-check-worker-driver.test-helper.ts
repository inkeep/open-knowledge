import { once } from 'node:events';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { LOCATOR_VERSION_CEILING } from '@inkeep/openknowledge-core/server';
import type { ImportedFolderObservation, ImportedFolderQuestion } from './imported-folder-check.ts';

const [entry, scratch] = process.argv.slice(2);
if (!entry || !scratch) throw new Error('Expected a worker entry URL and a scratch folder');
const brainId = 'brn_01m8370sf1fp88ywzvjyhrn2e5';
const question: ImportedFolderQuestion = {
  projectId: brainId,
  binding: {
    bindingId: 'binding',
    projectId: brainId,
    generation: '1',
    state: 'active',
    rootPath: join(scratch, 'missing'),
  },
  stateRoot: scratch,
  ceiling: LOCATOR_VERSION_CEILING,
};
const worker = new Worker(new URL(entry));
worker.postMessage(question);
const [observed] = (await Promise.race([
  once(worker, 'message'),
  once(worker, 'exit').then(([code]) => {
    throw new Error(`The worker exited with code ${code} before it answered`);
  }),
])) as [ImportedFolderObservation];
await worker.terminate();
process.stdout.write(JSON.stringify(observed));
