import type { BrainTransaction } from './contract.ts';
import {
  type WRITER_ATTRIBUTION_COLUMNS,
  type WriterAttribution,
  type WriterAttributionRow,
  writerAttributionRow,
} from './writer-attribution.ts';

export type AttributedTable =
  | 'doc_updates'
  | 'asset_versions'
  | 'catalog_events'
  | 'comment_threads'
  | 'comment_messages';

export function stampedAttribution(key: string | number): WriterAttribution {
  return {
    principalId: `person-${key}`,
    actorClientId: `client-${key}`,
    actorConnectionType: 'desktop_acp_mcp',
    actorSessionId: `chat-${key}`,
    actorSessionName: `Claude Code ${key}`,
  };
}

export function stampWriterAttribution(
  tx: Pick<BrainTransaction, 'query'>,
  table: AttributedTable,
  keyColumn: string,
): void {
  tx.query(
    `UPDATE ${table} SET principal_id = 'person-' || ${keyColumn},
       actor_client_id = 'client-' || ${keyColumn},
       actor_connection_type = 'desktop_acp_mcp',
       actor_session_id = 'chat-' || ${keyColumn},
       actor_session_name = 'Claude Code ' || ${keyColumn}`,
  );
}

export function stampedColumns(key: string | number): WriterAttributionRow {
  return writerAttributionRow(stampedAttribution(key));
}

export function attributionColumnsOf(row: Readonly<Record<string, unknown>>): WriterAttributionRow {
  const text = (column: (typeof WRITER_ATTRIBUTION_COLUMNS)[number]) => {
    const value = row[column] ?? null;
    if (value !== null && typeof value !== 'string') throw new Error(`${column} is not text`);
    return value;
  };
  return {
    principal_id: text('principal_id'),
    actor_client_id: text('actor_client_id'),
    actor_connection_type: text('actor_connection_type'),
    actor_session_id: text('actor_session_id'),
    actor_session_name: text('actor_session_name'),
  };
}
