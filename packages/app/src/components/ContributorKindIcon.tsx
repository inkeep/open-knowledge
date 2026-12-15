import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import {
  GENERIC_AGENT_NAME,
  iconFromClientName,
  SERVICE_ACTOR_NAME,
  SYSTEM_WRITER_DISPLAY_NAMES,
} from '@inkeep/openknowledge-core/utils/identity';
import { ArrowDownToLine, HardDrive, Sparkles, User } from 'lucide-react';
import { NamedAgentIcon } from '@/components/icons/AgentIcon';

export type ContributorKind = 'person' | 'agent' | 'file-system' | 'upstream' | 'generated';

export function contributorKindOf({
  createdBy,
  actor,
}: WriterCredit): Exclude<ContributorKind, 'generated'> {
  if (createdBy !== null) return actor === null ? 'person' : 'agent';
  switch (actor?.name) {
    case SYSTEM_WRITER_DISPLAY_NAMES.fileSystem:
      return 'file-system';
    case SERVICE_ACTOR_NAME:
      return 'upstream';
    case GENERIC_AGENT_NAME:
      return 'agent';
    default:
      return iconFromClientName(actor?.name) === 'bot' ? 'person' : 'agent';
  }
}

const ICON_CLASS = 'size-3.5 shrink-0 text-muted-foreground';

export function ContributorKindIcon({
  kind,
  agentName,
}: {
  kind: ContributorKind;
  agentName?: string;
}) {
  switch (kind) {
    case 'agent':
      return <NamedAgentIcon agentName={agentName} className={ICON_CLASS} aria-hidden="true" />;
    case 'generated':
      return <Sparkles className={ICON_CLASS} aria-hidden="true" />;
    case 'file-system':
      return <HardDrive className={ICON_CLASS} aria-hidden="true" />;
    case 'upstream':
      return <ArrowDownToLine className={ICON_CLASS} aria-hidden="true" />;
    case 'person':
      return <User className={ICON_CLASS} aria-hidden="true" />;
  }
}
