export interface WriterAttribution {
  readonly principalId: string | null;
  readonly actorClientId: string | null;
  readonly actorConnectionType: string | null;
  readonly actorSessionId: string | null;
  readonly actorSessionName: string | null;
}

export interface WriterAttributionRow {
  readonly principal_id: string | null;
  readonly actor_client_id: string | null;
  readonly actor_connection_type: string | null;
  readonly actor_session_id: string | null;
  readonly actor_session_name: string | null;
}

export const WRITER_ATTRIBUTION_FIELDS = [
  'principalId',
  'actorClientId',
  'actorConnectionType',
  'actorSessionId',
  'actorSessionName',
] as const satisfies readonly (keyof WriterAttribution)[];

export const WRITER_ATTRIBUTION_COLUMNS = [
  'principal_id',
  'actor_client_id',
  'actor_connection_type',
  'actor_session_id',
  'actor_session_name',
] as const satisfies readonly (keyof WriterAttributionRow)[];

export const WRITER_ATTRIBUTION_SQL_COLUMNS = WRITER_ATTRIBUTION_COLUMNS.join(', ');

export const UNATTRIBUTED: WriterAttribution = Object.freeze({
  principalId: null,
  actorClientId: null,
  actorConnectionType: null,
  actorSessionId: null,
  actorSessionName: null,
});

export function writerAttributionOf(row: WriterAttributionRow): WriterAttribution {
  return {
    principalId: row.principal_id,
    actorClientId: row.actor_client_id,
    actorConnectionType: row.actor_connection_type,
    actorSessionId: row.actor_session_id,
    actorSessionName: row.actor_session_name,
  };
}

export function writerAttributionRow(attribution: WriterAttribution): WriterAttributionRow {
  return {
    principal_id: attribution.principalId,
    actor_client_id: attribution.actorClientId,
    actor_connection_type: attribution.actorConnectionType,
    actor_session_id: attribution.actorSessionId,
    actor_session_name: attribution.actorSessionName,
  };
}

export function sameWriterAttribution(a: WriterAttribution, b: WriterAttribution): boolean {
  return WRITER_ATTRIBUTION_FIELDS.every((field) => a[field] === b[field]);
}
