import { CLOUD_BASE_URL } from '@inkeep/openknowledge-core/constants/product';
import { CopyValue } from '@/components/copy/CopyValue';

export function SettingsUrlValue({
  path,
  copyLabel,
  origin = CLOUD_BASE_URL,
}: {
  readonly path: string;
  readonly copyLabel: string;
  readonly origin?: string;
}) {
  const name = path.replace(/^\//, '');
  const { host, protocol } = new URL(origin);
  return (
    <CopyValue text={`${origin}/${name}`} label={copyLabel} size="icon-sm">
      <span dir="rtl" className="block truncate">
        <span dir="ltr" className="sr-only" translate="no">
          {`${protocol}//`}
        </span>
        <bdi dir="ltr" title={`${host}/${name}`} translate="no">
          <span className="text-muted-foreground">{host}/</span>
          <span>{name}</span>
        </bdi>
      </span>
    </CopyValue>
  );
}
