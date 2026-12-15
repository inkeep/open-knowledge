import { createFileRoute, redirect } from '@tanstack/react-router';
import { COLOR_THEMES_OPEN_SEARCH } from '@/cloud-web/account-page-search';
import {
  isLegacyWorkspacePluginsSplat,
  isRetiredWorkspaceBrainsSplat,
} from '@/cloud-web/legacy-account-addresses';
import { WorkspaceSettingsPage } from '@/cloud-web/SettingsPages';
import {
  findSettingsSection,
  SETTINGS_GENERAL_SECTION,
  SETTINGS_STORAGE_SECTION,
  WORKSPACE_BILLING_SECTION,
} from '@/cloud-web/settings-sections';
import { billingArrivalOf, billingSearch } from '@/settings/sections/billing-view';

export const Route = createFileRoute('/$workspace/~/settings/$')({
  validateSearch: billingSearch,
  beforeLoad: ({ params, preload }) => {
    if (preload || findSettingsSection('workspace', params._splat) !== null) return;
    if (isLegacyWorkspacePluginsSplat(params._splat)) {
      throw redirect({ to: '/~/account', search: COLOR_THEMES_OPEN_SEARCH, replace: true });
    }
    throw redirect({
      to: '/$workspace/~/settings/$',
      params: {
        workspace: params.workspace,
        _splat: isRetiredWorkspaceBrainsSplat(params._splat)
          ? SETTINGS_STORAGE_SECTION
          : SETTINGS_GENERAL_SECTION,
      },
      replace: true,
    });
  },
  component: WorkspaceSettingsRoute,
});

function WorkspaceSettingsRoute() {
  const { workspace, _splat } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <WorkspaceSettingsPage
      alias={workspace}
      sectionId={_splat}
      billingArrival={_splat === WORKSPACE_BILLING_SECTION.id ? billingArrivalOf(search) : null}
      clearBillingArrival={() => void navigate({ search: {}, replace: true })}
    />
  );
}
