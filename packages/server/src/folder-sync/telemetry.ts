import {
  earlierSpelledFolderSyncOperationKind,
  type FolderSyncOperationKind,
  type FolderSyncOperationRefusalReason,
} from '@inkeep/openknowledge-core/public-api';
import type { Counter } from '@opentelemetry/api';
import { getMeter, onTelemetryShutdown } from '../telemetry-api.ts';

let refusals: Counter | null = null;

onTelemetryShutdown(() => {
  refusals = null;
});

export function countFolderSyncRefusal(
  reason: FolderSyncOperationRefusalReason,
  operation: FolderSyncOperationKind,
): void {
  refusals ||= getMeter().createCounter('ok.folder_sync.operation_refusals_total', {
    description:
      'Folder sync operations refused at commit without changing content because a condition no longer held. Bounded labels: reason (the refusal reason) and operation (the operation kind).',
  });
  refusals.add(1, { reason, operation: earlierSpelledFolderSyncOperationKind(operation) });
}
