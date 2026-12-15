import { parentPort } from 'node:worker_threads';
import { type ImportedFolderQuestion, observeImportedFolder } from './imported-folder-check.ts';

const port = parentPort;
if (port === null) throw new Error('The imported folder check runs only as a worker thread.');
port.on('message', (question: ImportedFolderQuestion) => {
  port.postMessage(observeImportedFolder(question));
});
