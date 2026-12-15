import { Trans } from '@lingui/react/macro';
import { Badge } from '@/components/ui/base-badge';

export function PluginBetaBadge() {
  return (
    <Badge variant="gray">
      <Trans>Beta</Trans>
    </Badge>
  );
}
