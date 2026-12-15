import type { BrainTransaction } from './contract.ts';

export const BRAIN_CONFIG_DROP_MIGRATION_MILLIS = 1794585612926;

export function migrateBrainLinkSettings(conn: BrainTransaction): void {
  conn.query(
    `INSERT INTO brain_settings (brain_id, name, value)
     SELECT brain_id, 'validation.links', overrides -> '$.validation.links'
     FROM brain_config WHERE overrides -> '$.validation.links' IS NOT NULL
     ON CONFLICT(brain_id, name) DO NOTHING`,
  );
}
