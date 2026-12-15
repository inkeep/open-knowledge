import { createHash } from 'node:crypto';
import {
  BROWSER_SESSION_CLIENT_ID,
  CLI_CLIENT_ID,
  DESKTOP_CLIENT_ID,
} from '@inkeep/openknowledge-core/cloud-constants';
import type { BrainTransaction } from './contract.ts';

export const WRITER_ATTRIBUTION_RESCUE_MIGRATION_MILLIS = 1796972107386;

export type AgentConnectionType = 'cloud_mcp' | 'local_mcp';

const UNIDENTIFIED_CLIENT = 'unidentified-client';

const UNSTORED_CLIENTS: ReadonlySet<string> = new Set([
  UNIDENTIFIED_CLIENT,
  BROWSER_SESSION_CLIENT_ID,
]);

function runOf(session: string): string {
  return `CASE WHEN ${session} LIKE 'restore-%' AND instr(substr(${session}, 9), ':') > 0
    THEN substr(${session}, 9 + instr(substr(${session}, 9), ':')) ELSE ${session} END`;
}

const DOC_LIVE = `doc_updates.seq > COALESCE((SELECT s.archived_through FROM doc_log_state s
    WHERE s.doc_id = doc_updates.doc_id AND s.epoch = doc_updates.epoch), 0)
  AND NOT EXISTS (SELECT 1 FROM doc_seal_attempts a WHERE a.doc_id = doc_updates.doc_id
    AND a.epoch = doc_updates.epoch AND doc_updates.seq BETWEEN a.from_seq AND a.through_seq)`;

function mcpRun(session: string): string {
  return `EXISTS (SELECT 1 FROM runs r WHERE r.run_id = ${session} AND r.door = 'mcp')`;
}

interface AgentRows {
  readonly table: string;
  readonly prefix: string;
  readonly agent: string;
  readonly run: string;
  readonly legacyPerson: string | null;
}

const AGENT_ROWS: readonly AgentRows[] = [
  {
    table: 'doc_updates',
    prefix: '',
    agent: `((actor IS NOT NULL AND actor <> principal) OR (actor IS NULL AND principal LIKE 'agent-%')) AND ${DOC_LIVE}`,
    run: runOf('doc_updates.session'),
    legacyPerson: 'actor IS NOT NULL AND principal_id = principal',
  },
  ...['asset_versions', 'catalog_events'].map((table) => ({
    table,
    prefix: '',
    agent: `(actor LIKE 'agent-%' OR (NULLIF(on_behalf_of, '') IS NOT NULL AND actor <> on_behalf_of))`,
    run: `${table}.session`,
    legacyPerson: `principal_id = NULLIF(on_behalf_of, '') AND actor <> on_behalf_of`,
  })),
  {
    table: 'doc_log_state',
    prefix: 'truncated_',
    agent: `truncated_actor LIKE 'agent-%'`,
    run: runOf('doc_log_state.truncated_session'),
    legacyPerson: null,
  },
];

export function finishAgentRows(type: AgentConnectionType) {
  return (conn: BrainTransaction): void => {
    for (const { table, prefix: p, agent, run, legacyPerson } of AGENT_ROWS) {
      conn.query(
        `UPDATE ${table} SET ${p}actor_connection_type = $1
          WHERE ${p}actor_connection_type IS NULL AND ${p}actor_session_id IS NULL
            AND ${p}principal_id IS NOT NULL AND ${p}principal_id <> 'openknowledge-service'
            AND ${agent} AND ${mcpRun(run)}`,
        [type],
      );
      if (legacyPerson === null) continue;
      conn.query(
        `UPDATE ${table} SET principal_id = NULL, actor_client_id = NULL
          WHERE principal_id IS NOT NULL AND actor_connection_type IS NULL
            AND actor_session_id IS NULL AND actor_session_name IS NULL
            AND ${agent} AND ${legacyPerson}`,
      );
    }
  };
}

function legacyAgentCommentAuthorId(ownerId: string, clientId: string): string {
  return `agent-${createHash('sha256').update(`${ownerId}\0${clientId}`).digest('hex').slice(0, 32)}`;
}

interface AgentCommentOwner {
  readonly principalId: string;
  readonly clientId: string | null;
}

function matchedOwners(
  conn: BrainTransaction,
  authors: ReadonlySet<string>,
): ReadonlyMap<string, AgentCommentOwner> {
  const owners = conn
    .query<{ id: string }>(
      `SELECT principal_id AS id FROM principals
        WHERE source IS NOT 'mcp-agent' AND principal_id NOT LIKE 'agent-%'
       UNION SELECT principal AS id FROM runs WHERE principal NOT LIKE 'agent-%'`,
    )
    .rows.map((row) => row.id);
  const clients = new Set([
    CLI_CLIENT_ID,
    DESKTOP_CLIENT_ID,
    BROWSER_SESSION_CLIENT_ID,
    UNIDENTIFIED_CLIENT,
    ...conn
      .query<{ id: string }>('SELECT DISTINCT client_id AS id FROM agent_runs')
      .rows.map((row) => row.id),
  ]);
  const matched = new Map<string, AgentCommentOwner>();
  for (const principalId of owners) {
    for (const clientId of clients) {
      const author = legacyAgentCommentAuthorId(principalId, clientId);
      if (!authors.has(author)) continue;
      matched.set(author, {
        principalId,
        clientId: UNSTORED_CLIENTS.has(clientId) ? null : clientId,
      });
    }
  }
  return matched;
}

export function creditLegacyAgentComments(conn: BrainTransaction): void {
  const authors = new Set(
    conn
      .query<{ author: string }>(
        `SELECT created_by AS author FROM comment_messages
          WHERE principal_id IS NULL AND created_by LIKE 'agent-%'
         UNION SELECT created_by AS author FROM comment_threads
          WHERE principal_id IS NULL AND created_by LIKE 'agent-%'`,
      )
      .rows.map((row) => row.author),
  );
  if (authors.size > 0) {
    for (const [author, owner] of matchedOwners(conn, authors)) {
      for (const table of ['comment_threads', 'comment_messages']) {
        conn.query(
          `UPDATE ${table} SET principal_id = $1, actor_client_id = $2
            WHERE created_by = $3 AND principal_id IS NULL AND actor_client_id IS NULL
              AND actor_connection_type IS NULL AND actor_session_id IS NULL
              AND actor_session_name IS NULL`,
          [owner.principalId, owner.clientId, author],
        );
      }
    }
  }
  conn.query(
    `UPDATE comment_threads SET actor_client_id = (SELECT m.actor_client_id FROM comment_messages m
         WHERE m.thread_id = comment_threads.thread_id ORDER BY m.created_at, m.rowid LIMIT 1)
     WHERE actor_client_id IS NULL AND actor_connection_type IS NULL
       AND actor_session_id IS NULL AND actor_session_name IS NULL
       AND EXISTS (SELECT 1 FROM comment_messages m
         WHERE m.message_id = (SELECT o.message_id FROM comment_messages o
           WHERE o.thread_id = comment_threads.thread_id ORDER BY o.created_at, o.rowid LIMIT 1)
           AND m.created_by LIKE 'agent-%' AND m.principal_id = comment_threads.principal_id)`,
  );
}
