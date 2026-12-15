import { useLingui } from '@lingui/react/macro';
import { BrainIcon } from '@/components/icons/BrainIcon';
import type { ShellBrain } from './shell-lists';

export function BrainAudienceIcon({
  audience,
  decorative = false,
}: {
  audience: ShellBrain['audience'];
  decorative?: boolean;
}) {
  const { t } = useLingui();
  const label =
    decorative || audience === null ? null : audience === 'restricted' ? t`Private` : t`Team`;
  const a11y =
    label === null ? { 'aria-hidden': true as const } : { 'aria-label': label, role: 'img' };
  return <BrainIcon {...a11y} />;
}
