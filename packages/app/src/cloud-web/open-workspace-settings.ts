import { t } from '@lingui/core/macro';
import { openPageThrough, openShellPage } from './brain-switch';
import type { createCloudWebRouter } from './router';
import { workspaceSettingsPath } from './shell-paths';

export function openWorkspaceSettings(
  router: ReturnType<typeof createCloudWebRouter>,
  target: { readonly workspace: string; readonly section: string },
): Promise<void> {
  const params = { workspace: target.workspace, _splat: target.section };
  return openShellPage(router, {
    name: t`Settings`,
    arrivalPath: workspaceSettingsPath(target.workspace, target.section),
    focus: 'heading',
    navigate: () => router.navigate({ to: '/$workspace/~/settings/$', params }),
  });
}

export function openWorkspaceSettingsById(
  router: ReturnType<typeof createCloudWebRouter>,
  target: { readonly workspaceId: string; readonly section: string },
): Promise<void> {
  const params = { workspaceId: target.workspaceId, section: target.section };
  return openPageThrough(router, {
    name: t`Settings`,
    href: router.buildLocation({ to: '/~/workspaces/$workspaceId/settings/$section', params }).href,
  });
}
