import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { schemaDifferences, schemaFacts } from './custody-schema-shape.ts';

const DECLARED = `
  CREATE TABLE "holds" (
    "id" INTEGER PRIMARY KEY AUTOINCREMENT,
    "page" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'page',
    "paused" INTEGER NOT NULL DEFAULT false,
    "since" INTEGER,
    UNIQUE ("page", "kind"),
    CONSTRAINT "holds_kind" CHECK ("holds"."kind" IN ('page', 'File')),
    CONSTRAINT "holds_since" CHECK (("holds"."since" IS NULL) = ("holds"."paused" = 0))
  );
  CREATE TABLE "pages" ("brain" TEXT NOT NULL, "page" TEXT NOT NULL, PRIMARY KEY ("brain", "page"));
  CREATE INDEX "holds_page" ON "holds" ("page", "since");
  CREATE UNIQUE INDEX "holds_current" ON "holds" ("page") WHERE "holds"."paused" = 1;
`;

function differencesAfter(sql: string): readonly string[] {
  const expected = new DatabaseSync(':memory:');
  const actual = new DatabaseSync(':memory:');
  try {
    expected.exec(DECLARED);
    actual.exec(sql);
    return schemaDifferences(schemaFacts(expected), schemaFacts(actual));
  } finally {
    expected.close();
    actual.close();
  }
}

function declaredBut(replace: string, by: string): string {
  expect(DECLARED).toContain(replace);
  return DECLARED.replace(replace, by);
}

test('the same schema written another way has no differences', () => {
  expect(
    differencesAfter(`
      create table pages (page text not null, brain text not null, primary key (brain, page));
      create table \`holds\` (
        since integer constraint h1 check ((since is null) = (paused = 0)),
        paused integer default 0 not null,
        kind text default 'page' not null check (kind   in ('page','File')),
        page text not null,
        id integer primary key autoincrement not null
      );
      create unique index "any_name" on holds (page, kind);
      create unique index holds_current on holds (page) where paused = 1;
      create index holds_page on holds (page, since);
    `),
  ).toEqual([]);
});

test.each([
  [
    'a missing table',
    declaredBut('CREATE TABLE "pages"', 'CREATE TEMP TABLE "pages"'),
    'missing table pages',
  ],
  ['an extra table', `${DECLARED} CREATE TABLE extra (id INTEGER);`, 'unexpected table extra'],
  [
    'a trigger',
    `${DECLARED} CREATE TRIGGER t AFTER INSERT ON pages BEGIN SELECT 1; END;`,
    'unexpected trigger t',
  ],
  ['a view', `${DECLARED} CREATE VIEW v AS SELECT 1;`, 'unexpected view v'],
  [
    'a missing column',
    declaredBut(
      '"brain" TEXT NOT NULL, "page" TEXT NOT NULL, PRIMARY KEY ("brain", "page")',
      '"page" TEXT NOT NULL, PRIMARY KEY ("page")',
    ),
    'missing table pages: column brain TEXT NOT NULL',
  ],
  [
    'a missing index',
    `${DECLARED} DROP INDEX holds_page;`,
    'missing table holds: index holds_page (page BINARY ASC, since BINARY ASC)',
  ],
  [
    'an extra column',
    `${DECLARED} ALTER TABLE pages ADD COLUMN x TEXT;`,
    'unexpected table pages: column x TEXT',
  ],
  [
    'a column type',
    declaredBut('"since" INTEGER', '"since" REAL'),
    'unexpected table holds: column since REAL',
  ],
  [
    'a nullable column',
    declaredBut('"page" TEXT NOT NULL,\n', '"page" TEXT,\n'),
    'unexpected table holds: column page TEXT',
  ],
  [
    'a default',
    declaredBut('DEFAULT false', 'DEFAULT 1'),
    'unexpected table holds: column paused INTEGER NOT NULL DEFAULT 1',
  ],
  [
    'a default in another letter case',
    declaredBut("DEFAULT 'page'", "DEFAULT 'Page'"),
    "unexpected table holds: column kind TEXT NOT NULL DEFAULT 'Page'",
  ],
  [
    'the primary key order',
    declaredBut('PRIMARY KEY ("brain", "page")', 'PRIMARY KEY ("page", "brain")'),
    'missing table pages: PRIMARY KEY (brain, page)',
  ],
  ['a reused row number', declaredBut(' AUTOINCREMENT', ''), 'missing table holds: AUTOINCREMENT'],
  [
    'a missing CHECK',
    declaredBut(
      `,\n    CONSTRAINT "holds_since" CHECK (("holds"."since" IS NULL) = ("holds"."paused" = 0))`,
      '',
    ),
    'missing table holds: CHECK (( since is null ) = ( paused = 0 ))',
  ],
  [
    'a CHECK value in another letter case',
    declaredBut("'File'", "'file'"),
    "unexpected table holds: CHECK (kind in ( 'page' , 'file' ))",
  ],
  [
    'a missing uniqueness rule',
    declaredBut('    UNIQUE ("page", "kind"),\n', ''),
    'missing table holds: UNIQUE (page BINARY ASC, kind BINARY ASC)',
  ],
  [
    'an index on other columns',
    declaredBut('("page", "since")', '("since", "page")'),
    'unexpected table holds: index holds_page (since BINARY ASC, page BINARY ASC)',
  ],
  [
    'an index direction',
    declaredBut('("page", "since")', '("page", "since" DESC)'),
    'unexpected table holds: index holds_page (page BINARY ASC, since BINARY DESC)',
  ],
  [
    'an index that became unique',
    declaredBut('CREATE INDEX', 'CREATE UNIQUE INDEX'),
    'unexpected table holds: UNIQUE (page BINARY ASC, since BINARY ASC)',
  ],
  [
    'the rows a partial index covers',
    declaredBut('"holds"."paused" = 1', '"holds"."paused" = 0'),
    'unexpected table holds: unique index holds_current (page BINARY ASC) WHERE paused = 0',
  ],
  [
    'a collation',
    declaredBut('"brain" TEXT NOT NULL', '"brain" TEXT COLLATE NOCASE NOT NULL'),
    'unexpected table pages: COLLATE NOCASE',
  ],
  [
    'a foreign key',
    declaredBut('"since" INTEGER', '"since" INTEGER REFERENCES pages (page)'),
    'unexpected table holds: FOREIGN KEY (since) REFERENCES pages (page)',
  ],
  [
    'a strict table',
    declaredBut('PRIMARY KEY ("brain", "page"))', 'PRIMARY KEY ("brain", "page")) STRICT'),
    'unexpected table pages: STRICT',
  ],
  [
    'a table without row numbers',
    declaredBut('PRIMARY KEY ("brain", "page"))', 'PRIMARY KEY ("brain", "page")) WITHOUT ROWID'),
    'unexpected table pages: WITHOUT ROWID',
  ],
])('%s is a difference', (_, sql, difference) => {
  expect(differencesAfter(sql)).toContain(difference);
});
