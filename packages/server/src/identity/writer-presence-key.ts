import { createHash } from 'node:crypto';
import { writeGroupKey } from '@inkeep/openknowledge-core/utils/identity';
import { toBroadcasterKey } from '../agent-id.ts';
import type { WriterActor } from './resolve-actor.ts';

const WRITER_PRESENCE_PREFIX = 'writer-';

export function isWriterPresenceKey(key: string): boolean {
  return toBroadcasterKey(key).startsWith(toBroadcasterKey(WRITER_PRESENCE_PREFIX));
}

export function writerPresenceKey(writer: WriterActor): string {
  const group = writeGroupKey({
    principalId: writer.principalId,
    actorClientId: writer.clientId,
    actorConnectionType: writer.connectionType,
    actorSessionId: writer.sessionId,
    actorSessionName: writer.sessionName,
  });
  const digest = createHash('sha256').update(group).digest('base64url');
  return toBroadcasterKey(`${WRITER_PRESENCE_PREFIX}${digest}`);
}
