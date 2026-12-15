import {
  blockedOnlyBy,
  can,
  readBrainCapabilities,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import { t } from '@lingui/core/macro';
import { getBrowserBrainPrincipalReply } from '@/lib/brain-capabilities';
import { REASON_COPY } from '@/lib/reason-copy';
import { toast, toastId } from '@/lib/toast';

export function showEditAccessRefusal(): void {
  const principal = getBrowserBrainPrincipalReply();
  if (principal === null) return;
  const capabilities = readBrainCapabilities(principal.capabilities);
  if (can(capabilities, 'edit')) return;
  toast.show({
    title: t(
      blockedOnlyBy(whyNot(capabilities, 'edit'), 'workspace_read_only')
        ? REASON_COPY.workspace_read_only()
        : REASON_COPY.insufficient_role('can_edit'),
    ),
    tone: 'error',
    id: toastId('edit-access-refused'),
  });
}
