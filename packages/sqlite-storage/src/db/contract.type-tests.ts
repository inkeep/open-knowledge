import type { BrainTransaction } from './contract.ts';
import type { NodeBrainDb } from './open.ts';

declare const tx: BrainTransaction;
declare const db: NodeBrainDb;

tx.nested(() => 1);

// @ts-expect-error -- an async body would release the savepoint before its awaited writes ran.
tx.nested(async () => 1);

void db.transaction(() => 1);

// @ts-expect-error Transaction callbacks must complete synchronously.
void db.transaction(async () => 1);

void db.exclusive((conn) => db.beginImmediate(conn));

// @ts-expect-error db is not a lane hold; beginImmediate must refuse it
void db.beginImmediate(db);
