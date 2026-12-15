import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CLI_IDENTITIES,
  MACHINE_ID_FILENAME,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core/brain-discovery';
import { afterEach, expect, test, vi } from 'vitest';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from './background-host/testing/local-folder-brain.test-helper.ts';
import { brainCliSubprocesses } from './brain/subprocess.test-helper.ts';

const { runBrainCliProcess: run } = brainCliSubprocesses();

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'ok-h-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  await mkdir(join(home, OPENKNOWLEDGE_DIR));
  await writeFile(join(home, OPENKNOWLEDGE_DIR, MACHINE_ID_FILENAME), 'us013-fixture-machine\n');
  const stateRoot = join(home, CLI_IDENTITIES.cloud.stateDirectory);
  const brain = await createLocalFolderBrain('html', { stateRoot });
  const host = await startFolderBrainHost(brain, { stateRoot });
  cleanups.push(() => host.close());
  const identity = { OK_AGENT_NAME: 'capture13', OK_CONNECTION_ID: 'html-session' };
  return {
    project: brain,
    capture: (command: string, html: string) =>
      run(
        home,
        ['exec', '-i', '--json', '--brain', 'projects/html', command],
        identity,
        home,
        Buffer.from(html),
      ),
    stored: async (name: string) => {
      const response = await fetch(
        `${host.url}/v1/brains/local/documents/content?path=${encodeURIComponent(`${name}.md`)}`,
        { headers: { 'openknowledge-connection-type': 'cli' } },
      );
      expect(response.status).toBe(200);
      return (await response.json()).content;
    },
  };
}

const html = `<p>${'a'.repeat(9001)}</p><h1>Capture é Ã© 🧭</h1><p><u>Underlined</u> and <strong>bold</strong>.</p><ul><li>one</li><li>two</li></ul>`;
const markdown = `${'a'.repeat(9001)}\n\n# Capture é Ã© 🧭\n\n<u>Underlined</u> and **bold**.\n\n- one\n- two\n`;

test('spawned CLI persists the editor dialect from explicit stdin and transformed file pipelines', async () => {
  const { capture, stored } = await fixture();
  for (const command of [
    'html-to-markdown > captured.md',
    'cat > source.html; cat source.html | tee /dev/null | sed s/Capture/Capture/ | html-to-markdown > captured.md',
    `printf '%s' '<p>Ã© é 🧭</p>' | html-to-markdown > literal.md`,
  ]) {
    const result = await capture(command, html);
    expect(result.code, result.err).toBe(0);
    expect(await stored(command.includes('literal.md') ? 'literal' : 'captured')).toBe(
      command.includes('literal.md') ? 'Ã© é 🧭\n' : markdown,
    );
  }
});

test('converter stdin participates in duplicate detection and real SQLite attribution', async () => {
  const { capture, stored, project: brain } = await fixture();
  const command = 'html-to-markdown > duplicate.md';
  const first = await capture(command, html);
  const second = await capture(command, html);
  const changed = await capture(command, '<h1>Changed Ã©</h1>');
  for (const result of [first, second, changed]) expect(result.code, result.err).toBe(0);
  expect(JSON.parse(first.out)).not.toHaveProperty('duplicateOf');
  expect(JSON.parse(second.out).duplicateOf).toMatchObject({ files: 1 });
  expect(JSON.parse(changed.out)).not.toHaveProperty('duplicateOf');
  expect(await stored('duplicate')).toBe('# Changed Ã©\n');
  const db = new DatabaseSync(brain.databasePath, { readOnly: true });
  try {
    const writes = db
      .prepare('SELECT actor_session_name, session FROM doc_updates WHERE session = ?')
      .all('mcp-html-session');
    expect(writes.length).toBe(2);
    for (const row of writes)
      expect(row).toMatchObject({ actor_session_name: 'capture13', session: 'mcp-html-session' });
  } finally {
    db.close();
  }
});

test('actual converter refusal identifies its UTF-16 limit separately from transport admission', async () => {
  const { capture } = await fixture();
  const result = await capture('html-to-markdown', `<!--${'x'.repeat(5 * 1024 * 1024 - 7)}x-->`);
  expect(result.code).toBe(1);
  expect(result.err + result.out).toContain('5242880 UTF-16-code-unit (5 Mi) converter limit');
  expect(result.err + result.out).not.toContain('request-too-large');
});
