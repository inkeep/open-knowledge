import type { BrainTransaction } from './contract.ts';
import type { AgentConnectionType } from './writer-attribution-rescue.ts';

export const COMMENT_AUTHOR_CONVERSION_MIGRATION_MILLIS = 1797017646848;

const TABLES = ['comment_threads', 'comment_messages'] as const;

const RECORDED_PERSON = (table: string) => `${table}.principal_id IS NOT NULL
  AND ${table}.principal_id NOT LIKE 'agent-%'
  AND EXISTS (SELECT 1 FROM principals p WHERE p.principal_id = ${table}.principal_id)`;

const FIRST_STORED_MESSAGE = `(SELECT o.message_id FROM comment_messages o
  WHERE o.thread_id = comment_threads.thread_id ORDER BY o.created_at, o.rowid LIMIT 1)`;

const OPENED_BY_AGENT_FOR_PERSON = `EXISTS (SELECT 1 FROM comment_messages m
  WHERE m.thread_id = comment_threads.thread_id AND m.message_id = ${FIRST_STORED_MESSAGE} AND m.created_at = comment_threads.created_at
    AND m.created_by LIKE 'agent-%' AND m.principal_id = comment_threads.principal_id)`;

export function convertLegacyAgentComments(type: AgentConnectionType) {
  return (conn: BrainTransaction): void => {
    conn.query(
      `UPDATE comment_threads SET actor_connection_type = $1,
         actor_client_id = COALESCE(actor_client_id, (SELECT m.actor_client_id FROM comment_messages m
           WHERE m.thread_id = comment_threads.thread_id AND m.message_id = ${FIRST_STORED_MESSAGE}))
       WHERE created_by = principal_id AND ${RECORDED_PERSON('comment_threads')}
         AND actor_connection_type IS NULL AND actor_session_id IS NULL
         AND actor_session_name IS NULL AND ${OPENED_BY_AGENT_FOR_PERSON}`,
      [type],
    );
    for (const table of TABLES) {
      const recovered = `${table}.created_by LIKE 'agent-%' AND ${RECORDED_PERSON(table)}`;
      conn.query(
        `UPDATE ${table} SET actor_connection_type = $1
         WHERE ${recovered} AND actor_connection_type IS NULL`,
        [type],
      );
      conn.query(`UPDATE ${table} SET created_by = principal_id WHERE ${recovered}`);
    }
  };
}
