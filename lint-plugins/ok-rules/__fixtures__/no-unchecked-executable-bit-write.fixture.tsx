// FIXTURE: drives `lint-plugins/ok-rules/tests/no-unchecked-executable-bit-write.uncached.test.mjs`.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rule.
//
// Fifty-three positive cases (the rule MUST fire) and fifty-three negative cases (it must NOT fire):
// column reads, WHERE-only mentions, writes that leave it alone, extended names, a rebuild copy,
// plain objects, sibling writers, the identity check, an identity typed rather than cast, each cast,
// guard, interface, merged or shadowed type and type-argument form over the unbranded identity, a
// never cast under another key, brand look-alikes, a writer destructured under its own name, keys and
// type queries named like a writer, presence checks that read a writer, and the bitless reservation.
type BoundFolderIdentity = { readonly bindingId: string };
type BoundFolderEvidence = { readonly purpose: string };
type FolderSyncIdentity = { readonly bindingId: string };
declare const db: {
  update(table: unknown): { set(row: Record<string, unknown>): unknown };
  insert(table: unknown): {
    values(row: Record<string, unknown>): {
      onConflictDoUpdate(config: { target: unknown; set: Record<string, unknown> }): unknown;
    };
  };
  select(projection: Record<string, unknown>): { from(table: unknown): unknown };
};
declare const schema: { docs: unknown; assets: unknown };
declare const assets: { executable: boolean };
declare const folders: unknown;
declare const registry: {
  setExecutable(request: unknown): unknown;
  setExecutableHint(request: unknown): unknown;
};
declare const docRegistry: { setExecutable?: (request: unknown) => unknown };
declare const records: { reserveUpload(request: unknown): unknown };
declare const uploads: { create(input: unknown): unknown };
declare const name: string;
declare const id: string;
declare const ctx: unknown;
declare const conn: unknown;
declare const row: unknown;
declare const x: unknown;
declare const request: { executable?: boolean };
declare const boundFolderIdentityOf: (...args: unknown[]) => Promise<BoundFolderIdentity>;
declare const identity: BoundFolderIdentity;
declare function sqlSetDocExecutable(...args: unknown[]): void;
declare function sqlCreateAsset(...args: unknown[]): void;
declare function sqlReplaceAssetContent(...args: unknown[]): boolean;
declare function sqlCreateDoc(...args: unknown[]): void;
declare function sqlInsertUpload(...args: unknown[]): void;
declare function sqlReadUpload(...args: unknown[]): unknown;
declare function boundFolderIdentityForTest(...args: unknown[]): BoundFolderIdentity;
declare function boundFolderIdentityForTestRun(...args: unknown[]): unknown;

function positives() {
  // P1: a literal update of a stored file's bit.
  const p1 = 'UPDATE assets SET executable = 1 WHERE name = ?';
  // P2: a template update of a document's bit after another column, in a quoted table.
  const p2 = `UPDATE "docs" SET updated_at = $2, executable = $1 WHERE doc_id = $3`;
  // P3: an insert naming the column.
  const p3 = 'INSERT INTO assets (asset_id, name, executable) VALUES (?, ?, ?)';
  // P4: a schema-qualified upsert of the upload record, in a template literal.
  const p4 = `INSERT OR REPLACE INTO main.uploads (upload_id, executable) VALUES (${x}, 1)`;
  // P5: lower case with a quoted column and no spaces.
  const p5 = 'update assets set "executable"=1';
  // P6: a drizzle update.
  const p6 = db.update(assets).set({ executable: true });
  // P7: a drizzle insert through the schema namespace.
  const p7 = db.insert(schema.docs).values({ docId: id, executable: true });
  // P8: the document mode writer.
  const p8 = registry.setExecutable({ name, executable: true });
  // P9: the document mode writer, called optionally.
  const p9 = docRegistry.setExecutable?.({ name, executable: true });
  return [p1, p2, p3, p4, p5, p6, p7, p8, p9];
}

function positiveStatements() {
  // P10: the document bit statement.
  sqlSetDocExecutable(ctx, conn, id, true);
  // P11: the stored-file insert statement.
  sqlCreateAsset(ctx, conn, row);
  // P12: the stored-file content statement.
  sqlReplaceAssetContent(ctx, conn, row);
  // N53: the upload reservation, which takes no bit.
  records.reserveUpload({ name });
  // P14: a bound folder identity minted by a cast.
  uploads.create({ request, boundFolder: x as BoundFolderIdentity });
  // P15: the bound folder evidence minted through unknown.
  const p15 = x as unknown as BoundFolderEvidence;
  return p15;
}

function positiveUpserts() {
  // P16: an upsert that sets the bit only in its conflict update.
  const p16 = 'INSERT INTO docs (doc_id) VALUES (?) ON CONFLICT DO UPDATE SET executable = 1';
  // P17: an update through a table alias.
  const p17 = 'UPDATE docs AS d SET d.executable = 1 WHERE d.doc_id = ?';
  // P18: an update through a table alias without AS.
  const p18 = 'UPDATE assets a SET executable = 1';
  // P19: a drizzle upsert whose conflict update sets the bit.
  const p19 = db
    .insert(schema.docs)
    .values({ docId: id })
    .onConflictDoUpdate({ target: id, set: { executable: true } });
  // P20: a quoted upsert of the upload record in a template literal.
  const p20 = `INSERT INTO "uploads" (upload_id) VALUES (${x}) ON CONFLICT DO UPDATE SET "executable" = 1`;
  return [p16, p17, p18, p19, p20];
}

function negatives() {
  // N1: a read of the column.
  const n1 = 'SELECT executable, scan_verdict FROM assets WHERE name = ?';
  // N2: the column only in the WHERE clause of an update.
  const n2 = "UPDATE assets SET scan_verdict = 'flagged' WHERE executable = 1";
  // N3: the same in a template literal.
  const n3 = `UPDATE docs SET updated_at = ${x} WHERE executable = ${x}`;
  // N4: an insert that leaves the column alone.
  const n4 = 'INSERT INTO assets (asset_id, name) VALUES (?, ?)';
  // N5: a table whose name is not one the bit lives in.
  const n5 = 'UPDATE folders SET executable = 1';
  // N6: a table whose name extends a guarded one.
  const n6 = 'UPDATE assets_index SET executable = 1';
  // N7: a column whose name extends the guarded one.
  const n7 = 'UPDATE assets SET executable_hint = 1';
  // N8: a migration's table rebuild copy.
  const n8 =
    'INSERT INTO `__new_assets`("asset_id", "executable") SELECT "asset_id", "executable" FROM `assets`';
  // N9: the migration that adds the column.
  const n9 = 'ALTER TABLE assets ADD executable integer DEFAULT false NOT NULL';
  // N10: a read of the upload record's column.
  const n10 = 'SELECT * FROM uploads WHERE executable IS NOT NULL';
  // N11: a drizzle update of a table the bit does not live in.
  const n11 = db.update(folders).set({ executable: true });
  // N12: a drizzle update that leaves the bit alone.
  const n12 = db.update(assets).set({ scanVerdict: 'flagged' });
  // N13: a drizzle read of the column.
  const n13 = db.select({ executable: assets.executable }).from(assets);
  // N14: a plain object carrying the bit, as a listing entry does.
  const n14 = { name, executable: true };
  // N15: a sibling registry method, and the writer read without a call.
  const n15 = [registry.setExecutableHint({ name }), docRegistry.setExecutable === undefined];
  // N16: a sibling statement.
  const n16 = sqlCreateDoc(ctx, conn, row);
  // N17: the identity check itself.
  const n17 = boundFolderIdentityOf(x, x, x);
  return [n1, n2, n3, n4, n5, n6, n7, n8, n9, n10, n11, n12, n13, n14, n15, n16, n17];
}

function upsertNegatives() {
  // N18: an upsert whose conflict update sets a column that extends the guarded one.
  const n18 =
    'INSERT INTO docs (doc_id) VALUES (?) ON CONFLICT(doc_id) DO UPDATE SET executable_hint = excluded.executable_hint';
  // N19: an upsert that does nothing on conflict and leaves the column alone.
  const n19 = 'INSERT INTO docs (doc_id, name) VALUES (?, ?) ON CONFLICT DO NOTHING';
  // N20: an aliased update that names the column only in its WHERE clause.
  const n20 = 'UPDATE docs AS d SET name = ? WHERE d.executable = 1';
  // N21: a drizzle upsert whose conflict update leaves the bit alone.
  const n21 = db
    .insert(schema.docs)
    .values({ docId: id })
    .onConflictDoUpdate({ target: id, set: { name } });
  // N22: an upsert of a table the bit does not live in.
  const n22 = 'INSERT INTO folders (folder_id) VALUES (?) ON CONFLICT DO UPDATE SET executable = 1';
  // N23: a cast to the unbranded folder sync identity.
  const n23 = x as FolderSyncIdentity;
  // N24: a bound folder identity typed and checked rather than cast.
  const typed: BoundFolderIdentity = identity;
  const n24 = typed satisfies BoundFolderIdentity;
  return [n18, n19, n20, n21, n22, n23, n24];
}

function positiveIdentitySources() {
  // P21: the test-only identity helper called outside a test file.
  const p21 = boundFolderIdentityForTest();
  // P22: the upload record insert, which writes the bit through its shared column list.
  sqlInsertUpload(conn, id, row);
  return p21;
}

// P23: the test-only identity helper imported under another name.
import { boundFolderIdentityForTest as mintForTest } from '@inkeep/openknowledge-server/testing';

// N25: the test-only identity helper re-exported, which mints nothing.
export { boundFolderIdentityForTest } from '@inkeep/openknowledge-server/testing';

function identitySourceNegatives() {
  // N26: a sibling upload record statement that writes no record.
  const n26 = sqlReadUpload(conn, id);
  // N27: a helper whose name extends the test-only one.
  const n27 = boundFolderIdentityForTestRun();
  return [n26, n27, mintForTest];
}

import type { BoundFolderIdentity as RenamedIdentity } from './folder-sync';

type MintedIdentity = BoundFolderIdentity;
type MintedEvidence = MintedIdentity;
type UnbrandedAlias = FolderSyncIdentity;

async function positiveAliasedMints() {
  // P24: a cast to a local alias of the bound folder identity.
  const p24 = x as MintedIdentity;
  // P25: a cast to an alias of that alias.
  const p25 = x as MintedEvidence;
  // P26: a cast to the identity imported under another name.
  const p26 = x as RenamedIdentity;
  // P27: a cast to a union that admits the identity.
  const p27 = x as BoundFolderIdentity | undefined;
  // P28: the test-only identity helper destructured from a dynamic import.
  const { boundFolderIdentityForTest: p28 } = await import('./testing');
  const testing = await import('./testing');
  // P29: the test-only identity helper read off a dynamic import's namespace.
  const p29 = testing.boundFolderIdentityForTest;
  return [p24, p25, p26, p27, p28, p29];
}

// P30: the test-only identity helper re-exported under another name.
export { boundFolderIdentityForTest as mintIdentity } from './testing';

async function aliasedMintNegatives() {
  // N28: a cast to an alias of the unbranded folder sync identity.
  const n28 = x as UnbrandedAlias;
  // N29: a value typed with an alias of the identity rather than cast to it.
  const n29: MintedIdentity = identity;
  // N30: the identity check destructured from a dynamic import.
  const { boundFolderIdentityOf: n30 } = await import('./folder-sync');
  const testing = await import('./testing');
  // N31: a sibling read off the testing namespace whose name extends the helper.
  const n31 = testing.boundFolderIdentityForTestRun;
  // N32: a cast to a union that does not admit the identity.
  const n32 = x as FolderSyncIdentity | undefined;
  return [n28, n29, n30, n31, n32];
}

interface MintedInterface extends BoundFolderIdentity {}
interface UnbrandedInterface extends FolderSyncIdentity {}
declare function cast<T>(value: unknown): T;

function positiveTypeLevelMints() {
  // P31: a cast to an interface that extends the identity.
  const p31 = {} as MintedInterface;
  // P32: a cast through an import type that names the identity.
  const p32 = x as import('./folder-sync').BoundFolderIdentity;
  // P33: a cast to an object type whose member is the identity.
  const p33 = x as { held: BoundFolderIdentity };
  // P34: a cast to an object type whose method returns the identity.
  const p34 = x as { mint(): BoundFolderIdentity };
  // P35: a generic call whose type argument names the identity.
  const p35 = cast<BoundFolderIdentity>(x);
  return [p31, p32, p33, p34, p35];
}

// P36: a type guard whose predicate names the identity.
function p36(value: unknown): value is BoundFolderIdentity {
  return value !== null;
}

// P37: an assertion function whose predicate names the identity.
function p37(value: unknown): asserts value is BoundFolderEvidence {
  if (value === null) throw new Error('missing');
}

function typeLevelMintNegatives() {
  // N33: a cast to an interface that extends the unbranded identity.
  const n33 = {} as UnbrandedInterface;
  // N34: a cast through an import type that names the unbranded identity.
  const n34 = x as import('./folder-sync').FolderSyncIdentity;
  // N35: a cast to an object type whose member key, not its type, is named like the identity.
  const n35 = x as { BoundFolderIdentity: string };
  // N36: a cast to an object type whose method returns the unbranded identity.
  const n36 = x as { mint(): FolderSyncIdentity };
  // N37: a generic call whose type argument names the unbranded identity.
  const n37 = cast<FolderSyncIdentity>(x);
  return [n33, n34, n35, n36, n37];
}

// N38: a type guard whose predicate names the unbranded identity.
function n38(value: unknown): value is FolderSyncIdentity {
  return value !== null;
}

// N39: an assertion function whose predicate names the unbranded identity.
function n39(value: unknown): asserts value is FolderSyncIdentity {
  if (value === null) throw new Error('missing');
}

interface HeldInterface {
  held: BoundFolderIdentity;
}
interface UnbrandedHeldInterface {
  held: FolderSyncIdentity;
}
export interface MergedIdentity extends BoundFolderIdentity {}
export interface MergedIdentity {
  note: string;
}
export interface MergedPlain {
  first: string;
}
export interface MergedPlain {
  second: string;
}
type ShadowedIdentity = BoundFolderIdentity;
type ShadowedPlain = FolderSyncIdentity;
declare function tag<T>(strings: TemplateStringsArray): T;
declare class Holder<T> {
  constructor(value: unknown);
}

function positiveResidualMints() {
  // P38: a cast to an interface whose member is the identity.
  const p38 = x as HeldInterface;
  // P39: a cast to an interface a later merged declaration leaves unbranded.
  const p39 = x as MergedIdentity;
  // P40: a cast to an alias of the identity that an inner alias shadows.
  const p40 = x as ShadowedIdentity;
  // P41: a constructor call whose type argument names the identity.
  const p41 = new Holder<BoundFolderIdentity>(x);
  // P42: a tagged template whose type argument names the identity.
  const p42 = tag<BoundFolderIdentity>`minted`;
  // P43: an instantiation expression whose type argument names the identity.
  const p43 = cast<BoundFolderIdentity>;
  // P44: a value cast to never where a writer takes the identity.
  const p44 = { boundFolder: x as never };
  // P45: a value cast to any where a writer takes the identity.
  // biome-ignore lint/suspicious/noExplicitAny: an any cast is the minting form this case pins
  const p45 = { boundFolder: x as any };
  return [p38, p39, p40, p41, p42, p43, p44, p45];
}

function shadowingAliases() {
  type ShadowedIdentity = FolderSyncIdentity;
  type ShadowedPlain = FolderSyncIdentity;
  // P46: by design, a cast to an inner alias sharing a branded alias's name is reported too.
  const p46 = identity as ShadowedIdentity;
  return [held as ShadowedPlain, p46];
}

function residualMintNegatives() {
  // N40: a cast to an interface whose member is the unbranded identity.
  const n40 = x as UnbrandedHeldInterface;
  // N41: a cast to a merged interface no declaration of which names the identity.
  const n41 = x as MergedPlain;
  // N42: a cast to an alias of the unbranded identity that an inner alias shadows.
  const n42 = x as ShadowedPlain;
  // N43: a constructor call whose type argument names the unbranded identity.
  const n43 = new Holder<FolderSyncIdentity>(x);
  // N44: a tagged template whose type argument names the unbranded identity.
  const n44 = tag<FolderSyncIdentity>`plain`;
  // N45: an instantiation expression whose type argument names the unbranded identity.
  const n45 = cast<FolderSyncIdentity>;
  // N46: a value cast to never under a key no writer takes the identity by.
  const n46 = { binding: x as never };
  // N47: a value cast to the unbranded identity where a writer takes the identity.
  const n47 = { boundFolder: x as FolderSyncIdentity };
  return [n40, n41, n42, n43, n44, n45, n46, n47];
}

// P52: a statement writer imported under another name.
import { sqlCreateAsset as createAssetRow } from './statements';

function positiveWriterAliases() {
  // P47: a writer called through a computed member.
  // biome-ignore lint/complexity/useLiteralKeys: the computed spelling is the form this case pins
  registry['setExecutable']({ name, executable: true });
  // P48: a writer held through an assigned member.
  const p48 = registry.setExecutable;
  // P49: a writer renamed in a destructure.
  const { setExecutable: p49 } = registry;
  // P50: a statement writer held as a value.
  const p50 = sqlCreateAsset;
  // P51: a statement writer bound for a later call.
  const p51 = sqlSetDocExecutable.bind(null, ctx);
  return [p48, p49, p50, p51, createAssetRow];
}

function writerAliasNegatives() {
  // N48: a writer destructured under its own name.
  const { setExecutable } = registry;
  // P53: that writer called by its own name.
  setExecutable({ name, executable: true });
  // N49: an object key named like a writer.
  const n49 = { setExecutable: true, sqlCreateAsset: false };
  // N50: a type query that names a writer.
  const n50: typeof registry.setExecutable | undefined = undefined;
  // N52: a type query that names a statement writer.
  const n52: typeof sqlCreateAsset | undefined = undefined;
  // N51: presence checks that read a writer without holding it.
  const n51 = [typeof docRegistry.setExecutable, !docRegistry.setExecutable];
  // P54: a writer held through a fallback, which a presence check is not.
  const p54 = docRegistry.setExecutable ?? x;
  return [n49, n50, n51, n52, p54];
}

export {
  aliasedMintNegatives,
  identitySourceNegatives,
  n38,
  n39,
  negatives,
  p36,
  p37,
  positiveAliasedMints,
  positiveIdentitySources,
  positiveResidualMints,
  positiveStatements,
  positives,
  positiveTypeLevelMints,
  positiveUpserts,
  positiveWriterAliases,
  residualMintNegatives,
  shadowingAliases,
  typeLevelMintNegatives,
  upsertNegatives,
  writerAliasNegatives,
};
