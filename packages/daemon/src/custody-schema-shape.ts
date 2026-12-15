import type { DatabaseSync } from 'node:sqlite';

export type SchemaFacts = ReadonlySet<string>;

const TOKEN =
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|[A-Za-z_][\w$]*|\d+(?:\.\d+)?|<>|[!<>=]=|\|\||\S/g;

function tokensOf(sql: string): readonly string[] {
  return sql.match(TOKEN) ?? [];
}

function spelling(token: string): string {
  if (token.startsWith("'")) return token;
  return (/^["`]/.test(token) ? token.slice(1, -1) : token).toLowerCase();
}

function expressionIn(table: string, tokens: readonly string[]): string {
  const words = tokens.map(spelling);
  return words
    .filter(
      (word, index) =>
        !(word === table && words[index + 1] === '.') &&
        !(word === '.' && words[index - 1] === table),
    )
    .join(' ');
}

function closingParen(tokens: readonly string[], open: number): number {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    if (tokens[index] === '(') depth += 1;
    if (tokens[index] === ')') depth -= 1;
    if (depth === 0) return index;
  }
  return tokens.length;
}

function clausesOf(table: string, sql: string): readonly string[] {
  const tokens = tokensOf(sql);
  const keywords = tokens.map((token) => token.toUpperCase());
  const clauses: string[] = [];
  for (const [index, keyword] of keywords.entries()) {
    if (keyword === 'AUTOINCREMENT') clauses.push('AUTOINCREMENT');
    if (keyword === 'COLLATE') clauses.push(`COLLATE ${keywords[index + 1]}`);
    if (keyword === 'CHECK' && tokens[index + 1] === '(')
      clauses.push(
        `CHECK (${expressionIn(table, tokens.slice(index + 2, closingParen(tokens, index + 1)))})`,
      );
  }
  return clauses;
}

function defaultValue(value: unknown): string {
  const text = String(value);
  if (/^false$/i.test(text)) return '0';
  if (/^true$/i.test(text)) return '1';
  return text;
}

function columnFacts(db: DatabaseSync, table: string, rowid: boolean): readonly string[] {
  const columns = db.prepare('SELECT * FROM pragma_table_xinfo(?) ORDER BY pk').all(table);
  const key = columns.filter((column) => column.pk !== 0);
  const aliasesRowid =
    rowid && key.length === 1 && String(key[0]?.type).toUpperCase() === 'INTEGER';
  return [
    ...(key.length === 0 ? [] : [`PRIMARY KEY (${key.map(({ name }) => name).join(', ')})`]),
    ...columns.map(({ name, type, notnull, dflt_value, pk, hidden }) =>
      [
        `column ${name} ${String(type).toUpperCase()}`,
        ...(notnull === 1 && !(aliasesRowid && pk !== 0) ? ['NOT NULL'] : []),
        ...(dflt_value === null ? [] : [`DEFAULT ${defaultValue(dflt_value)}`]),
        ...(hidden === 0 ? [] : ['GENERATED']),
      ].join(' '),
    ),
  ];
}

function indexFacts(db: DatabaseSync, table: string): readonly string[] {
  return db
    .prepare(
      `SELECT i.name, i."unique" AS is_unique, i.partial, s.sql FROM pragma_index_list(?) i
       JOIN sqlite_schema s ON s.type = 'index' AND s.name = i.name`,
    )
    .all(table)
    .map(({ name, is_unique, partial, sql }) => {
      const columns = db
        .prepare(
          'SELECT name, "desc", coll FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno',
        )
        .all(String(name))
        .map((column) => `${column.name} ${column.coll} ${column.desc === 1 ? 'DESC' : 'ASC'}`)
        .join(', ');
      if (is_unique === 1 && partial === 0) return `UNIQUE (${columns})`;
      const tokens = tokensOf(String(sql));
      const where = tokens.findIndex((token) => token.toUpperCase() === 'WHERE');
      return [
        `${is_unique === 1 ? 'unique ' : ''}index ${name} (${columns})`,
        ...(where === -1 ? [] : [`WHERE ${expressionIn(table, tokens.slice(where + 1))}`]),
      ].join(' ');
    });
}

function referenceFacts(db: DatabaseSync, table: string): readonly string[] {
  return db
    .prepare('SELECT "table", "from", "to" FROM pragma_foreign_key_list(?)')
    .all(table)
    .map((key) => `FOREIGN KEY (${key.from}) REFERENCES ${key.table} (${key.to})`);
}

export function schemaFacts(db: DatabaseSync): SchemaFacts {
  const facts = new Set<string>();
  const objects = db
    .prepare(
      `SELECT s.type, s.name, s.sql, l.wr, l.strict FROM sqlite_schema s
       LEFT JOIN pragma_table_list l ON l.schema = 'main' AND l.name = s.name
       WHERE s.type <> 'index' AND s.name NOT GLOB 'sqlite_*'`,
    )
    .all();
  for (const object of objects) {
    const name = String(object.name);
    facts.add(`${object.type} ${name}`);
    if (object.type !== 'table') continue;
    const tableFacts = [
      ...columnFacts(db, name, object.wr === 0),
      ...indexFacts(db, name),
      ...referenceFacts(db, name),
      ...clausesOf(name, String(object.sql)),
      ...(object.wr === 0 ? [] : ['WITHOUT ROWID']),
      ...(object.strict === 0 ? [] : ['STRICT']),
    ];
    for (const fact of tableFacts) facts.add(`table ${name}: ${fact}`);
  }
  return facts;
}

export function schemaDifferences(expected: SchemaFacts, actual: SchemaFacts): readonly string[] {
  return [
    ...[...expected].filter((fact) => !actual.has(fact)).map((fact) => `missing ${fact}`),
    ...[...actual].filter((fact) => !expected.has(fact)).map((fact) => `unexpected ${fact}`),
  ];
}
