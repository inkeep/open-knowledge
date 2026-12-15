import type { Principal } from '@inkeep/openknowledge-core';
import type { BrainDb } from '../db/contract.ts';

export async function ensureLocalPrincipal(db: BrainDb, principal: Principal): Promise<void> {
  await db.transaction((tx) => {
    tx.query(
      `INSERT INTO principals (principal_id, display_name, display_email, source)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(principal_id) DO UPDATE SET
         display_name = excluded.display_name,
         display_email = excluded.display_email,
         source = excluded.source`,
      [
        principal.id,
        principal.displayName || null,
        principal.displayEmail || null,
        principal.source,
      ],
    );
  });
}
