import type { UnreadableSettings } from '@inkeep/openknowledge-core/settings';
import { Trans } from '@lingui/react/macro';
import { TriangleAlert } from 'lucide-react';
import type { SettingPer } from '@/settings/root/setting-names';
import { SettingsSearchOmitted } from '@/settings/search/settings-search';

type UnreadablePlace = UnreadableSettings & { readonly per: SettingPer };

export function UnreadableSettingsNotice({
  unreadable,
}: {
  readonly unreadable: readonly UnreadablePlace[];
}) {
  return (
    <SettingsSearchOmitted>
      {unreadable.map((problem) => (
        <FileNotice key={problem.per} unreadable={problem} />
      ))}
    </SettingsSearchOmitted>
  );
}

function FileNotice({ unreadable }: { readonly unreadable: UnreadablePlace }) {
  const file = (
    <bdi dir="ltr" translate="no" className="font-medium">
      {unreadable.file}
    </bdi>
  );
  const { line, column } = unreadable;
  return (
    <div className="mb-12 flex items-start gap-2 rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-sm text-warning">
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-col gap-0.5 wrap-anywhere">
        <p className="font-medium">
          {unreadable.per === 'brain' ? (
            <Trans>This brain's settings file can't be read</Trans>
          ) : (
            <Trans>This device's settings file can't be read</Trans>
          )}
        </p>
        <p>
          {line === null || column === null ? (
            <Trans>The defaults are in effect. Fix or delete {file}.</Trans>
          ) : (
            <Trans>
              The defaults are in effect. Fix line {line}, column {column} of {file}, or delete the
              file.
            </Trans>
          )}
        </p>
      </div>
    </div>
  );
}
