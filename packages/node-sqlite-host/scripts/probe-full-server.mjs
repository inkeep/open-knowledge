import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENKNOWLEDGE_BRAIN_MARKER, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { startLocalFolderHost } from '../src/local-folder.ts';

const SETTLE_BUDGET_MS = 5000;

const scratch = await mkdtemp(join(tmpdir(), 'ok-local-full-runtime-'));
const folder = join(scratch, 'content');
const home = join(scratch, 'home');
process.env.HOME = home;
process.env.USERPROFILE = home;
let host;
try {
  await mkdir(home, { recursive: true });
  await mkdir(join(folder, OPENKNOWLEDGE_DIR), { recursive: true });
  await writeFile(join(folder, OPENKNOWLEDGE_BRAIN_MARKER), '');
  await writeFile(join(folder, 'note.md'), '# Imported\r\n');
  const options = {
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(scratch, 'state'),
    authorityRegistryPath: join(scratch, 'authority', 'registry.sqlite'),
    skillsHome: home,
    agentThreads: { globalDir: join(home, '.openknowledge') },
    ...(process.argv[2] === undefined ? {} : { nativeBindingRoot: process.argv[2] }),
    host: '127.0.0.1',
    port: 0,
    idleShutdownMs: null,
  };
  host = await startLocalFolderHost(options);
  const brainId = host.localBrain.project.projectId;
  const connection = await host.runtime.hocuspocus.openDirectConnection('note');
  try {
    assert.equal(connection.document.getText('source').toString(), '# Imported\r\n');
    await writeFile(join(folder, 'note.md'), '# External\r\n');
    await host.localBrain.files.reconcile();
    assert.equal(connection.document.getText('source').toString(), '# External\r\n');
    const lookup = await fetch(
      `${host.url}/v1/brains/${brainId}/documents/lookup?${new URLSearchParams({ path: 'note.md' })}`,
      { headers: { origin: host.url, 'openknowledge-connection-type': 'browser' } },
    );
    assert.equal(lookup.status, 200, await lookup.clone().text());
    const { id } = await lookup.json();
    const response = await fetch(
      `${host.url}/v1/brains/${brainId}/documents/${encodeURIComponent(id)}/content/write`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: host.url,
          'openknowledge-connection-type': 'browser',
        },
        body: JSON.stringify({ content: '# App edit\r\n', mode: 'replace' }),
      },
    );
    assert.equal(response.status, 200, await response.text());
    assert.equal(await host.settleProjection(SETTLE_BUDGET_MS), true);
    assert.equal(await readFile(join(folder, 'note.md'), 'utf8'), '# App edit\r\n');
  } finally {
    await connection.disconnect();
  }
  await host.close();
  host = await startLocalFolderHost(options);
  assert.equal(host.localBrain.project.projectId, brainId);
  const reopened = await host.runtime.hocuspocus.openDirectConnection('note');
  try {
    assert.equal(reopened.document.getText('source').toString(), '# App edit\r\n');
  } finally {
    await reopened.disconnect();
  }
  process.stdout.write(
    `${JSON.stringify({ runtime: process.versions.electron ?? process.versions.node, imported: true, externalEdit: true, appEdit: true, reopened: true })}\n`,
  );
} finally {
  await host?.close();
  await rm(scratch, { recursive: true, force: true });
}
