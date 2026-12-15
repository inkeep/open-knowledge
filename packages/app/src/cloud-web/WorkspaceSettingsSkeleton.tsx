import type { ReactNode } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { SettingsSectionStack } from '@/settings/kit/settings-section-layout';
import { WorkspaceBillingPlaceholder } from '@/settings/sections/WorkspaceBillingSection';
import { WorkspaceGeneralPlaceholder } from '@/settings/sections/WorkspaceGeneralSection';
import { WorkspaceMembersPlaceholder } from '@/settings/sections/WorkspaceMembersSection';
import { StoragePlaceholder } from './SettingsStorage';
import { ShellPage, ShellPageColumn } from './ShellPage';
import {
  SETTINGS_GENERAL_SECTION,
  SETTINGS_MEMBERS_SECTION,
  SETTINGS_STORAGE_SECTION,
  WORKSPACE_BILLING_SECTION,
} from './settings-sections';

const WORKSPACE_SCREEN_PLACEHOLDERS: Readonly<Record<string, () => ReactNode>> = {
  [SETTINGS_GENERAL_SECTION]: WorkspaceGeneralPlaceholder,
  [SETTINGS_MEMBERS_SECTION]: WorkspaceMembersPlaceholder,
  [SETTINGS_STORAGE_SECTION]: StoragePlaceholder,
  [WORKSPACE_BILLING_SECTION.id]: WorkspaceBillingPlaceholder,
};

export function WorkspaceSettingsSkeleton({ sectionId }: { sectionId: string }) {
  const Placeholder = WORKSPACE_SCREEN_PLACEHOLDERS[sectionId] ?? WorkspaceGeneralPlaceholder;
  return (
    <ShellPage data-slot="workspace-settings-skeleton" className="overflow-y-auto">
      <ShellPageColumn className="gap-6">
        <Skeleton className="h-8 w-48" />
        <SettingsSectionStack>
          <Placeholder />
        </SettingsSectionStack>
      </ShellPageColumn>
    </ShellPage>
  );
}
