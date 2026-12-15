import type { Actor, User } from '@inkeep/openknowledge-core/public-api/schemas';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { GENERIC_AGENT_NAME } from '@inkeep/openknowledge-core/utils/identity';
import { msg, t } from '@lingui/core/macro';
import { renderEntityName } from '@/components/entity-name';
import { namedMessage, type ProseMessage } from './named-message';

export type WriterCreditSurface = 'history' | 'mention';

export interface WriterCreditNames {
  readonly createdBy: Pick<User, 'name'> | null;
  readonly actor: Actor | null;
}

export function writerCreditLabel(
  { createdBy, actor }: WriterCreditNames,
  surface: WriterCreditSurface,
): ProseMessage {
  if (createdBy === null) {
    if (actor === null) return t`Unknown`;
    if (actor.name === GENERIC_AGENT_NAME) return t`An agent`;
    return entityName(actor.name);
  }
  const { name } = createdBy;
  if (name === '') return actor === null ? t`Someone` : t`Someone's agent`;
  if (actor === null) return entityName(name);
  if (surface === 'mention' || actor.name === GENERIC_AGENT_NAME)
    return namedMessage(msg({ message: "{name}'s agent" }), { name });
  return namedMessage(msg({ message: '{name} via {client}' }), { name, client: actor.name });
}

function entityName(name: string): ProseMessage {
  return { text: escapeNameForDisplay(name), rich: renderEntityName(name) };
}
