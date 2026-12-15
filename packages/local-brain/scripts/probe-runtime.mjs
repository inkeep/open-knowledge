import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalBrainRuntime } from '../src/runtime.ts';

const fixture = await mkdtemp(join(tmpdir(), 'ok-local-runtime-probe-'));
const folder = join(fixture, 'content');
const { mkdir } = await import('node:fs/promises');
await mkdir(folder);
const errors = [];
const options = {
  folder,
  projectDir: folder,
  stateRoot: join(fixture, 'state'),
  nativeBindingRoot: process.argv[2],
  resident: async () => undefined,
  invalidateResident: async () => undefined,
  onError: (error) => {
    errors.push(String(error));
  },
};
let runtime;
try {
  await writeFile(join(folder, 'note.md'), '\uFEFF# initial\r\n');
  runtime = await openLocalBrainRuntime(options);
  const brainId = runtime.project.projectId;
  const docId = runtime.storage.docRegistry.idForName('note');
  await runtime.close();
  await writeFile(join(folder, 'note.md'), '\uFEFF# offline\r\n');
  runtime = await openLocalBrainRuntime(options);
  if (
    runtime.project.projectId !== brainId ||
    runtime.storage.docRegistry.idForName('note') !== docId
  ) {
    throw new Error('Reopening changed project or document identity');
  }
  const revisions = (await runtime.project.db.query('SELECT seq FROM doc_updates ORDER BY seq'))
    .rows;
  if (JSON.stringify(revisions) !== '[{"seq":1},{"seq":2}]')
    throw new Error('Offline intake did not append exactly one revision');
  if ((await readFile(join(folder, 'note.md'), 'utf8')) !== '\uFEFF# offline\r\n')
    throw new Error('Projection changed file bytes');
  if (errors.length > 0) throw new Error(errors.join('\n'));
  process.stdout.write(
    `${JSON.stringify({ runtime: process.versions.electron ? 'electron' : 'node', abi: process.versions.modules, projectId: brainId, revisions: revisions.length, success: true })}\n`,
  );
} finally {
  await runtime?.close();
  await rm(fixture, { recursive: true, force: true });
}
