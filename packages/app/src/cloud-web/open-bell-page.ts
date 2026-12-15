import { t } from '@lingui/core/macro';
import { openShellPage } from './brain-switch';
import type { createCloudWebRouter } from './router';
import type { ShellWorkspace } from './shell-lists';
import type { ShellBellPage } from './shell-notifications';

export function openBellPage(
  router: ReturnType<typeof createCloudWebRouter>,
  workspace: ShellWorkspace,
  destination: ShellBellPage,
): Promise<void> {
  return openShellPage(router, {
    name: destination.page === 'home' ? workspace.name : t`Members`,
    arrivalPath: destination.href,
    focus: destination.page === 'home' ? 'stay' : 'heading',
    navigate: () => router.navigate({ href: destination.href }),
  });
}
