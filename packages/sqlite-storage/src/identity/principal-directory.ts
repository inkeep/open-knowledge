import type { BrainDb } from '../db/open.ts';

export interface PrincipalDisplay {
  readonly principalId: string;
  readonly displayName: string | null;
  readonly displayEmail: string | null;
  readonly source: string;
}

export class SqlitePrincipalDirectory {
  private readonly db: BrainDb;

  constructor(db: BrainDb) {
    this.db = db;
  }

  async display(principalId: string): Promise<PrincipalDisplay | null> {
    const { rows } = await this.db.query<{
      principal_id: string;
      display_name: string | null;
      display_email: string | null;
      source: string;
    }>(
      'SELECT principal_id, display_name, display_email, source FROM principals WHERE principal_id = $1',
      [principalId],
    );
    const row = rows[0];
    if (row === undefined) return null;
    return {
      principalId: row.principal_id,
      displayName: row.display_name,
      displayEmail: row.display_email,
      source: row.source,
    };
  }
}
