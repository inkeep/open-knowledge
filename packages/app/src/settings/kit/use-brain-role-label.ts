import type { OpenEnum } from '@inkeep/openknowledge-core/public-api';
import {
  type BrainRole,
  knownBrainRole,
} from '@inkeep/openknowledge-core/public-api/brain-permissions';
import { useLingui } from '@lingui/react/macro';

export interface BrainRoleLabel {
  (role: BrainRole): string;
  (role: OpenEnum<BrainRole>): string | null;
}

export function useBrainRoleLabel(): BrainRoleLabel {
  const { t } = useLingui();
  function label(role: BrainRole): string;
  function label(role: OpenEnum<BrainRole>): string | null;
  function label(role: OpenEnum<BrainRole>): string | null {
    const known = knownBrainRole(role);
    if (known === undefined) return null;
    switch (known) {
      case 'owner':
        return t({ message: 'Owner', context: 'access role' });
      case 'editor':
        return t({ message: 'Editor', context: 'access role' });
      case 'viewer':
        return t({ message: 'Viewer', context: 'access role' });
    }
  }
  return label;
}
