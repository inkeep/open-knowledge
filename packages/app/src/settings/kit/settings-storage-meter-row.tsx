import { Trans, useLingui } from '@lingui/react/macro';
import { Badge } from '@/components/ui/base-badge';
import { formatLocalizedDecimalByteSize } from '@/lib/byte-size';
import type { StorageAmount } from '@/lib/workspace-storage-notice';
import { SettingsMeterRow } from './settings-meter-row';

export type { StorageAmount };

export function SettingsStorageMeterRow({
  label,
  description,
  amount,
}: {
  readonly label: string;
  readonly description: string;
  readonly amount: StorageAmount | undefined;
}) {
  const { t } = useLingui();
  if (amount === undefined) return null;
  const used = formatLocalizedDecimalByteSize(amount.usedBytes);
  if (amount.limitBytes === null)
    return (
      <SettingsMeterRow
        label={label}
        description={description}
        value={t`${used} used`}
        valueText={t`${used} used, no limit`}
      />
    );
  const limit = formatLocalizedDecimalByteSize(amount.limitBytes);
  const over = amount.usedBytes > amount.limitBytes;
  const overage = formatLocalizedDecimalByteSize(amount.usedBytes - amount.limitBytes);
  return (
    <SettingsMeterRow
      label={label}
      description={description}
      meter={{
        value: Math.min(amount.usedBytes, amount.limitBytes),
        max: Math.max(amount.limitBytes, 1),
      }}
      exceeded={over}
      valueText={over ? t`${used} of ${limit}, ${overage} over the plan` : t`${used} of ${limit}`}
      value={
        <>
          {t`${used} of ${limit}`}
          {over ? (
            <Badge variant="destructive">
              <Trans>{overage} over</Trans>
            </Badge>
          ) : null}
        </>
      }
    />
  );
}
