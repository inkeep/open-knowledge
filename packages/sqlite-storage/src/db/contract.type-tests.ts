import type { BrainTransaction } from './contract.ts';

declare const tx: BrainTransaction;

tx.nested(() => 1);

// @ts-expect-error -- an async body would release the savepoint before its awaited writes ran.
tx.nested(async () => 1);
