import { useLingui } from '@lingui/react/macro';
import { UsersIcon } from 'lucide-react';
import type { ShellBrain } from './shell-lists';

export function BrainSharedIcon({ audience }: { audience: ShellBrain['audience'] }) {
  const { t } = useLingui();
  if (audience !== 'team') return null;
  return <UsersIcon role="img" aria-label={t`Shared`} />;
}
