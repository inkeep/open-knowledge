import { Trans } from '@lingui/react/macro';
import { Skeleton } from '@/components/ui/skeleton';
import { SettingsActionGroup, SettingsActionRowSkeleton } from '@/settings/kit/settings-action-row';
import { SettingsMeterRowSkeleton } from '@/settings/kit/settings-meter-row';
import { SettingsTableSkeleton } from '@/settings/kit/settings-table';
import { SettingsSearchLoading } from '@/settings/search/settings-search';
import { SPACE_SEGMENTS } from './brain-storage-view';

export function BrainGeneralPlaceholder({ local = false }: { readonly local?: boolean } = {}) {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-12">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-5 w-32" />
          <SettingsActionGroup>
            {(local ? ['name', 'description'] : ['name', 'description', 'url', 'mcp']).map(
              (row) => (
                <SettingsActionRowSkeleton key={row} />
              ),
            )}
          </SettingsActionGroup>
        </div>
      </div>
    </SettingsSearchLoading>
  );
}

export function BrainPeoplePlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-12">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SettingsActionGroup>
          <SettingsActionRowSkeleton value="short" />
        </SettingsActionGroup>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-5 w-32" />
          <SettingsTableSkeleton avatars />
        </div>
      </div>
    </SettingsSearchLoading>
  );
}

export function BrainSharedFilesPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-4">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <Skeleton className="h-5 w-32" />
        <SettingsTableSkeleton avatars />
      </div>
    </SettingsSearchLoading>
  );
}

export function BrainPublishedPagesPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SettingsTableSkeleton />
      </div>
    </SettingsSearchLoading>
  );
}

export function BrainTrashPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-4">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <div className="flex flex-col gap-1.5">
          <Skeleton className="h-5 w-32" />
          <Skeleton className="h-4 w-80" />
        </div>
        <SettingsTableSkeleton />
      </div>
    </SettingsSearchLoading>
  );
}

export function BrainPreferencesPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-12">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        {['content-rules', 'attachments'].map((section) => (
          <div key={section} className="flex flex-col gap-4">
            <Skeleton className="h-5 w-32" />
            <SettingsActionGroup>
              <div className="flex min-h-14 items-center justify-between gap-4 px-4 py-3">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-8 w-48" />
              </div>
            </SettingsActionGroup>
          </div>
        ))}
      </div>
    </SettingsSearchLoading>
  );
}

export function BrainCapacitySkeleton() {
  return (
    <SettingsActionGroup>
      <SettingsMeterRowSkeleton />
      {SPACE_SEGMENTS.map((segment) => (
        <SettingsActionRowSkeleton key={segment.key} value="short" />
      ))}
    </SettingsActionGroup>
  );
}

export function WorkspaceCapacitySkeleton() {
  return (
    <SettingsActionGroup>
      <SettingsMeterRowSkeleton />
      <SettingsMeterRowSkeleton />
    </SettingsActionGroup>
  );
}

export function BrainStoragePlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-12">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-5 w-32" />
          <BrainCapacitySkeleton />
        </div>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-5 w-32" />
          <WorkspaceCapacitySkeleton />
        </div>
      </div>
    </SettingsSearchLoading>
  );
}

export function BrainFolderSyncPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-4">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SettingsActionGroup>
          <SettingsActionRowSkeleton />
        </SettingsActionGroup>
      </div>
    </SettingsSearchLoading>
  );
}
