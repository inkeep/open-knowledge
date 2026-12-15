import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';
import { SearchProjection, searchAdmitted, searchAdmittedDocuments } from './search-projection.ts';
import { admittedPathSql, buildSearchQuery, catalogPaths } from './search-query.ts';

let db: NodeBrainDb;
beforeEach(() => {
  db = openNodeSqliteDb(':memory:');
});
afterEach(() => {
  db.close();
});

test.each([
  ['Markdown', 'handbook.md', 'notes/handbook.md'],
  ['MDX', 'handbook.mdx', 'notes/handbook.mdx'],
  ['text document', 'handbook.txt', 'notes/handbook.txt'],
])('search returns the filename for %s hits', async (_format, name, filename) => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query("INSERT INTO folders(folder_id,brain_id,name) VALUES('notes','p','notes')");
  await db.query(
    "INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES('d','p','notes',?,'e')",
    [name],
  );

  const answer = await new SearchProjection(db, 'p').buildSearchResponse({
    query: 'handbook',
    intent: 'omnibar',
    ranking: undefined,
    scopes: ['document'],
    limit: 3,
  });

  expect(answer.items).toEqual([
    expect.objectContaining({ id: 'd', kind: 'document', path: filename }),
  ]);
});

test('each match carries the ID of the document, folder or asset it names', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query(
    "INSERT INTO folders(folder_id,brain_id,name) VALUES('fld_handbook00000000000000000','p','handbook')",
  );
  await db.query(
    "INSERT INTO docs(doc_id,brain_id,name,current_epoch) VALUES('doc_handbook00000000000000000','p','handbook-notes.md','e')",
  );
  await db.query(
    `INSERT INTO assets (asset_id, brain_id, name, name_fold, ext, sha256, byte_length, content_type, uploaded_by)
     VALUES ('ast_handbook00000000000000000', 'p', 'handbook.png', 'handbook.png', 'png', ?, 3, 'image/png', 'u')`,
    ['a'.repeat(64)],
  );
  const projection = new SearchProjection(db, 'p');
  const search = (scopes: ('document' | 'folder' | 'content' | 'asset')[]) =>
    projection.buildSearchResponse({
      query: 'handbook',
      intent: 'omnibar',
      ranking: undefined,
      scopes,
      limit: 10,
    });

  const everything = await search(['document', 'folder', 'asset']);
  expect(
    everything.items
      .map(({ id, kind, path }) => ({ id, kind, path }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  ).toEqual([
    { id: 'fld_handbook00000000000000000', kind: 'folder', path: 'handbook' },
    { id: 'doc_handbook00000000000000000', kind: 'document', path: 'handbook-notes.md' },
    { id: 'ast_handbook00000000000000000', kind: 'asset', path: 'handbook.png' },
  ]);
  expect((await search(['asset'])).items.map(({ kind }) => kind)).toEqual(['asset']);
  expect((await search(['folder'])).items.map(({ kind }) => kind)).toEqual(['folder']);
  expect((await search(['document'])).items.map(({ kind }) => kind)).toEqual(['document']);
});

test('search preserves matching for Markdown filenames and breaks equal scores by the returned path', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query("INSERT INTO folders(folder_id,brain_id,name) VALUES('notes','p','notes')");
  await db.query(`INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES
    ('a','p','notes','handbook.md','e'),('b','p','notes','handbook-draft.md','e')`);
  const projection = new SearchProjection(db, 'p');
  const search = (query: string) =>
    projection.buildSearchResponse({
      query,
      intent: 'omnibar',
      ranking: undefined,
      scopes: ['document'],
      limit: 3,
    });

  const { items } = await search('notes/');
  expect(items.map(({ path }) => path)).toEqual(['notes/handbook-draft.md', 'notes/handbook.md']);
  expect((await search('notes AND md')).items).toEqual([]);
});

test('equal scores at the same path come back as asset, folder, then document', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query(
    "INSERT INTO folders(folder_id,brain_id,name) VALUES('fld_handbook00000000000000000','p','handbook')",
  );
  await db.query(
    "INSERT INTO docs(doc_id,brain_id,name,current_epoch) VALUES('doc_handbook00000000000000000','p','handbook.md','e')",
  );
  await db.query(
    `INSERT INTO assets (asset_id, brain_id, name, name_fold, ext, sha256, byte_length, content_type, uploaded_by)
     VALUES ('ast_handbook00000000000000000', 'p', 'handbook', 'handbook', '', ?, 3, 'application/octet-stream', 'u')`,
    ['a'.repeat(64)],
  );

  const { items } = await new SearchProjection(db, 'p').buildSearchResponse({
    query: 'handbook',
    intent: 'omnibar',
    ranking: undefined,
    scopes: ['document', 'folder', 'asset'],
    limit: 10,
  });

  expect(items.map(({ kind, path }) => [kind, path])).toEqual([
    ['asset', 'handbook'],
    ['folder', 'handbook'],
    ['document', 'handbook.md'],
  ]);
});

async function admitted(paths: readonly string[]): Promise<string[]> {
  const values = paths.map(() => '(?)').join(',');
  const result = await db.query<{ path: string }>(
    `WITH candidates(path) AS (VALUES ${values}) SELECT path FROM candidates WHERE ${admittedPathSql} ORDER BY path`,
    [...paths],
  );
  return result.rows.map((row) => row.path);
}

test('skill files stay out of search in root dot folders and the retired dir', async () => {
  expect(
    await admitted([
      'notes/daily.md',
      '.ok/skills/research/SKILL.md',
      '.ok/skills/research/references/sources.md',
      '.claude/skills/research/SKILL.md',
    ]),
  ).toEqual(['notes/daily.md']);
});

test('templates under the config dir are searchable and every retired dir row stays hidden', async () => {
  expect(
    await admitted([
      '.openknowledge/templates/daily',
      'people/.openknowledge/templates/person',
      '.ok/templates/daily',
      'people/.ok/templates/person',
      '.OK/config',
      'people/.ok-archive/notes',
    ]),
  ).toEqual([
    '.openknowledge/templates/daily',
    'people/.ok-archive/notes',
    'people/.openknowledge/templates/person',
  ]);
});

test('a document path resolved from its own ancestors, or for many documents at once, matches the whole-tree catalog', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','P'),('q','Q')");
  const folder = (id: string, brain: string, parent: string | null, name: string) =>
    db.query('INSERT INTO folders(folder_id,brain_id,parent_folder_id,name) VALUES(?,?,?,?)', [
      id,
      brain,
      parent,
      name,
    ]);
  await folder('notes', 'p', null, 'notes');
  await folder('deep', 'p', 'notes', 'deep');
  await folder('gone', 'p', 'notes', 'gone');
  await db.query("UPDATE folders SET deleted_at=1 WHERE folder_id='gone'");
  await folder('under-gone', 'p', 'gone', 'kept');
  await folder('foreign', 'q', null, 'foreign');
  await folder('loop-a', 'p', null, 'loop-a');
  await folder('loop-b', 'p', 'loop-a', 'loop-b');
  await db.query("UPDATE folders SET parent_folder_id='loop-b' WHERE folder_id='loop-a'");
  await folder('config', 'p', null, '.ok');
  const docs: Array<[string, string | null, string]> = [
    ['root', null, 'Readme.md'],
    ['nested', 'deep', 'Plan.md'],
    ['mdx', 'deep', 'Page.mdx'],
    ['text', 'deep', 'app.ts'],
    ['buried', 'under-gone', 'Lost.md'],
    ['crossed', 'foreign', 'Moved.md'],
    ['cycled', 'loop-b', 'Spin.md'],
    ['config', 'config', 'config.md'],
  ];
  for (const [id, parent, name] of docs)
    await db.query(
      'INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES(?,?,?,?,?)',
      [id, 'p', parent, name, 'e'],
    );
  const resolved: Record<string, boolean> = {};
  for (const [id] of docs) {
    const catalog = await db.query<{ path: string }>(
      `${catalogPaths} SELECT path FROM document_paths WHERE doc_id=? AND current_epoch=? AND ${admittedPathSql}`,
      [id, 'e'],
    );
    resolved[id] = await db.transaction((tx) => searchAdmitted(tx, id, 'e'));
    expect(resolved[id]).toBe(catalog.rows.length === 1);
  }
  expect(resolved).toEqual({
    root: true,
    nested: true,
    mdx: true,
    text: true,
    buried: false,
    crossed: false,
    cycled: false,
    config: false,
  });
  const batched = await db.transaction((tx) =>
    searchAdmittedDocuments(
      tx,
      docs.map(([id]) => ({ docId: id, epoch: 'e' })),
    ),
  );
  expect([...batched].sort()).toEqual(
    Object.keys(resolved)
      .filter((id) => resolved[id])
      .sort(),
  );
  expect(
    await db.transaction((tx) => searchAdmittedDocuments(tx, [{ docId: 'root', epoch: 'stale' }])),
  ).toEqual(new Set());
});

test('search statements keep one text across brains and typo expansions', async () => {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','P'),('q','Q')");
  await db.query(
    "INSERT INTO docs(doc_id,brain_id,name,current_epoch) VALUES('d','p','telemetry.md','e')",
  );
  await db.query(
    "INSERT INTO search_documents(doc_id,epoch,seq,title) VALUES('d','e',1,'telemetry')",
  );
  const built = (query: string, brain: string) =>
    db.transaction((tx) =>
      buildSearchQuery(
        tx,
        {
          query,
          intent: 'full_text',
          ranking: undefined,
          scopes: undefined,
          limit: 20,
        },
        brain,
      ),
    );
  const typo = await built('telemety', 'p');
  expect(JSON.parse(String(typo.bindings[0]))).toContainEqual([[1, ['telemety', 'telemetry']]]);
  for (const other of [await built('roadmaps', 'p'), await built('telemety', 'q')]) {
    expect(other.sql).toBe(typo.sql);
  }
});

async function seedFileNames(): Promise<void> {
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains(brain_id,name) VALUES('p','Notes')");
  await db.query("INSERT INTO folders(folder_id,brain_id,name) VALUES('notes','p','notes')");
  const docs: Array<[string, string, string | null]> = [
    ['setup', 'setup.mdx', 'Setup guide'],
    ['plain', 'plain.md', null],
    ['beta', 'beta.md.md', null],
    ['config', 'config.yaml', 'ignored title'],
    ['readme', 'README', null],
    ['opencode', 'opencode.json', null],
    ['opencode-page', 'opencode.json.md', null],
    ['opencode-notes', 'opencode-notes.md', null],
  ];
  for (const [id, name, title] of docs) {
    await db.query(
      "INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES(?,'p','notes',?,'e')",
      [id, name],
    );
    await db.query("INSERT INTO search_documents(doc_id,epoch,seq,title) VALUES(?,'e',1,?)", [
      id,
      title ?? '',
    ]);
  }
}

test('search reports each file name with its own path and title', async () => {
  await seedFileNames();
  const projection = new SearchProjection(db, 'p');
  const found = async (query: string) =>
    (
      await projection.buildSearchResponse({
        query,
        intent: 'omnibar',
        ranking: undefined,
        scopes: ['document'],
        limit: 10,
      })
    ).items.map(({ id, path, title }) => ({ id, path, title }));

  expect(await found('setup')).toEqual([
    { id: 'setup', path: 'notes/setup.mdx', title: 'Setup guide' },
  ]);
  expect(await found('plain')).toEqual([{ id: 'plain', path: 'notes/plain.md', title: 'plain' }]);
  expect(await found('beta')).toEqual([{ id: 'beta', path: 'notes/beta.md.md', title: 'beta.md' }]);
  expect(await found('beta.md')).toEqual([
    { id: 'beta', path: 'notes/beta.md.md', title: 'beta.md' },
  ]);
  expect(await found('config')).toEqual([
    { id: 'config', path: 'notes/config.yaml', title: 'config.yaml' },
  ]);
  expect(await found('README')).toEqual([{ id: 'readme', path: 'notes/README', title: 'README' }]);
  expect((await found('notes AND md')).map(({ id }) => id).sort()).toEqual(['beta', 'setup']);
  expect((await found('notes AND mdx')).map(({ id }) => id)).toEqual(['setup']);
});

test('a hidden config name ranks below a visible match, as a text document or a page', async () => {
  await seedFileNames();
  const projection = new SearchProjection(db, 'p');
  const answer = await projection.buildSearchResponse({
    query: 'opencode',
    intent: 'omnibar',
    ranking: 'relevance',
    scopes: ['document'],
    limit: 10,
  });
  expect(answer.items.map(({ id }) => id)).toEqual(['opencode-notes', 'opencode', 'opencode-page']);
});

test('a page name adds no md or mdx typo term, while a text document name adds its extension', async () => {
  await seedFileNames();
  const expansions = async (query: string) => {
    const built = await db.transaction((tx) =>
      buildSearchQuery(
        tx,
        { query, intent: 'full_text', ranking: undefined, scopes: undefined, limit: 20 },
        'p',
      ),
    );
    return JSON.parse(String(built.bindings[0]));
  };
  expect(await expansions('mdxs')).toContainEqual([[1, ['mdxs']]]);
  expect(await expansions('yamls')).toContainEqual([[1, ['yamls', 'yaml']]]);
  expect(await expansions('setups')).toContainEqual([[1, ['setups', 'setup']]]);
});
